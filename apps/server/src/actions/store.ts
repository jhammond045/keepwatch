/** SQLite store for action runs, approvals and the `kw-` snapshots Keepwatch made. Owner: Builder G. */
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ActionRun, Approval } from '@keepwatch/shared';

const KEEP = 500;

const migrations = [
  `
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, host_id TEXT NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL
    );
    CREATE INDEX runs_created ON runs (created_at);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL);
    CREATE INDEX approvals_created ON approvals (created_at);
    CREATE TABLE snapshots (
      host_id TEXT NOT NULL, name TEXT NOT NULL, expires_at TEXT NOT NULL, PRIMARY KEY (host_id, name)
    ) WITHOUT ROWID;
  `,
  // A held run keeps its hosts locked: it must outlive the history limit, and recovery finds it by this column.
  `ALTER TABLE runs ADD COLUMN held TEXT;`,
];

/** Runs that still lock hosts or wait on the owner. History retention never deletes them. */
const LIVE = `status IN ('running', 'awaiting-approval') OR held IS NOT NULL`;

/** What a run left mid-flight becomes after a restart. One write, so a crash can't leave half of it. */
function recovered(run: ActionRun, now: string): ActionRun {
  if (run.status === 'awaiting-approval') {
    return { ...run, status: 'cancelled', finishedAt: now, result: 'Expired on restart' };
  }
  if (run.status === 'running') {
    // Cut off on an SSH host: a command or a daemon's job may still be going there. Hold it like a lost connection.
    return run.via === 'ssh'
      ? {
          ...run,
          status: 'failed',
          finishedAt: now,
          held: 'awaiting-release',
          result: 'Interrupted by restart: check the host',
        }
      : { ...run, status: 'failed', finishedAt: now, result: 'Interrupted by restart' };
  }
  // Its probes lived in memory: a restart doesn't make an unknown outcome known. The owner checks and releases it.
  if (run.held === 'checking') return { ...run, held: 'awaiting-release', result: 'State unknown: check the host' };
  return run;
}

export interface SnapshotRow {
  hostId: string;
  name: string;
  expiresAt: string;
}

export class ActionStore {
  private readonly db: Database;
  private closed = false;

  constructor(dataDir: string, memory = false) {
    if (!memory) mkdirSync(dataDir, { recursive: true });
    this.db = new Database(memory ? ':memory:' : join(dataDir, 'actions.db'), { strict: true });
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db
      .transaction(() => {
        const version = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
        if (version > migrations.length) throw new Error('Keepwatch actions database was created by a newer version');
        for (const [index, sql] of migrations.entries()) {
          if (index < version) continue;
          this.db.exec(sql);
          this.db.exec(`PRAGMA user_version = ${index + 1}`);
        }
      })
      .immediate();
  }

  /**
   * Runs and approvals left mid-flight by a restart can't continue: their steps lived in memory. All in one
   * transaction, each run in one write. Returns the runs still held: their hosts stay locked until the owner releases
   * them.
   */
  recover(now: string): ActionRun[] {
    if (this.closed) return [];
    this.db.transaction(() => {
      for (const run of this.liveRuns()) {
        const next = recovered(run, now);
        if (next !== run) this.saveRun(next);
      }
      for (const approval of this.pendingApprovals()) {
        this.saveApproval({ ...approval, status: 'expired' });
      }
    })();
    return this.heldRuns();
  }

  saveRun(run: ActionRun) {
    if (this.closed) return;
    this.db.transaction(() => {
      this.db
        .query('INSERT OR REPLACE INTO runs (id, created_at, host_id, status, json, held) VALUES (?, ?, ?, ?, ?, ?)')
        .run(run.id, run.createdAt, run.hostId, run.status, JSON.stringify(run), run.held ?? null);
      this.db
        .query(
          `DELETE FROM runs WHERE NOT (${LIVE}) AND id NOT IN (SELECT id FROM runs ORDER BY created_at DESC LIMIT ?)`,
        )
        .run(KEEP);
    })();
  }

  /** Every run still running, awaiting approval or held, however old. */
  liveRuns(): ActionRun[] {
    if (this.closed) return [];
    return this.db
      .query<{ json: string }, []>(`SELECT json FROM runs WHERE ${LIVE} ORDER BY created_at DESC, rowid DESC`)
      .all()
      .map((row) => JSON.parse(row.json) as ActionRun);
  }

  /** Every held run, however old: the owner must always see them. */
  heldRuns(): ActionRun[] {
    return this.liveRuns().filter((run) => run.held);
  }

  run(id: string): ActionRun | undefined {
    if (this.closed) return;
    const row = this.db.query<{ json: string }, [string]>('SELECT json FROM runs WHERE id = ?').get(id);
    return row ? (JSON.parse(row.json) as ActionRun) : undefined;
  }

  runs(limit = 50): ActionRun[] {
    if (this.closed) return [];
    return this.db
      .query<{ json: string }, [number]>('SELECT json FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit)
      .map((row) => JSON.parse(row.json) as ActionRun);
  }

  saveApproval(approval: Approval) {
    if (this.closed) return;
    this.db.transaction(() => {
      this.db
        .query('INSERT OR REPLACE INTO approvals VALUES (?, ?, ?, ?)')
        .run(approval.id, approval.requestedBy.at, approval.status, JSON.stringify(approval));
      this.db
        .query(
          `DELETE FROM approvals WHERE status != 'pending' AND id NOT IN (SELECT id FROM approvals ORDER BY created_at DESC LIMIT ?)`,
        )
        .run(KEEP);
    })();
  }

  approval(id: string): Approval | undefined {
    if (this.closed) return;
    const row = this.db.query<{ json: string }, [string]>('SELECT json FROM approvals WHERE id = ?').get(id);
    return row ? (JSON.parse(row.json) as Approval) : undefined;
  }

  /** Every approval still waiting on the owner, however old: each guards a run that is awaiting approval. */
  pendingApprovals(): Approval[] {
    if (this.closed) return [];
    return this.db
      .query<{ json: string }, []>(
        `SELECT json FROM approvals WHERE status = 'pending' ORDER BY created_at DESC, rowid DESC`,
      )
      .all()
      .map((row) => JSON.parse(row.json) as Approval);
  }

  approvals(limit = 50): Approval[] {
    if (this.closed) return [];
    return this.db
      .query<{ json: string }, [number]>('SELECT json FROM approvals ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit)
      .map((row) => JSON.parse(row.json) as Approval);
  }

  addSnapshot(row: SnapshotRow) {
    if (this.closed) return;
    this.db.query('INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?)').run(row.hostId, row.name, row.expiresAt);
  }

  /** Only for snapshots already recorded: the owner's manual snapshots are never added here. */
  setSnapshotExpiry(hostId: string, name: string, expiresAt: string) {
    if (this.closed) return;
    this.db.query('UPDATE snapshots SET expires_at = ? WHERE host_id = ? AND name = ?').run(expiresAt, hostId, name);
  }

  expiredSnapshots(now: string): SnapshotRow[] {
    if (this.closed) return [];
    return this.db
      .query<SnapshotRow, [string]>(
        'SELECT host_id AS hostId, name, expires_at AS expiresAt FROM snapshots WHERE expires_at <= ?',
      )
      .all(now);
  }

  removeSnapshot(hostId: string, name: string) {
    if (this.closed) return;
    this.db.query('DELETE FROM snapshots WHERE host_id = ? AND name = ?').run(hostId, name);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
