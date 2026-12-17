import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { App, CollectorStatus, Finding, Mute, Series } from '@keepwatch/shared';
import type { AppPatch } from '../config';
import { bucket, DAY, HOUR, MINUTE } from '../time';
import type { Tier, TierRetention } from './ranges';

export interface MetricSample {
  hostId: string;
  metric: string;
  ts: number;
  value: number;
}

export interface CheckSample {
  id: string;
  day: string;
  state: 'u' | 'd' | 'x';
}

/** How long History keeps each metric tier and collector runs, in seconds. */
export interface HistoryRetention extends TierRetention {
  runs: number;
}

export const defaultRetention: HistoryRetention = {
  raw: 48 * HOUR,
  hourly: 90 * DAY,
  daily: 730 * DAY,
  runs: 90 * DAY,
};

/** One bucket of a series: the weighted average and the extremes of the samples in it. */
export interface Bucket {
  ts: number;
  value: number;
  min: number;
  max: number;
}

/** A check's confirmed status changed (after `down_after`), or was first known. `ts` in epoch seconds. */
export interface CheckChange {
  id: string;
  ts: number;
  up: boolean;
}

const migrations = [
  `
    CREATE TABLE metrics (
      host_id TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
      PRIMARY KEY (host_id, metric, ts)
    ) WITHOUT ROWID;
    CREATE TABLE metrics_hourly (
      host_id TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
      samples INTEGER NOT NULL, PRIMARY KEY (host_id, metric, ts)
    ) WITHOUT ROWID;
    CREATE TABLE metrics_daily (
      host_id TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
      samples INTEGER NOT NULL, PRIMARY KEY (host_id, metric, ts)
    ) WITHOUT ROWID;
    CREATE INDEX metrics_by_time ON metrics(ts);
    CREATE INDEX hourly_by_time ON metrics_hourly(ts);
    CREATE INDEX daily_by_time ON metrics_daily(ts);
    CREATE TABLE apps (id TEXT PRIMARY KEY, app TEXT, patch TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE ignored_suggestions (id TEXT PRIMARY KEY);
    CREATE TABLE collector_runs (collector_id TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL);
    CREATE TABLE findings (id TEXT PRIMARY KEY, since TEXT NOT NULL);
    CREATE TABLE check_days (
      id TEXT NOT NULL, day TEXT NOT NULL, up INTEGER NOT NULL, degraded INTEGER NOT NULL, down INTEGER NOT NULL,
      PRIMARY KEY (id, day)
    ) WITHOUT ROWID;
    CREATE INDEX check_days_by_day ON check_days(day);
  `,
  `
    CREATE TABLE sessions (
      id_hash TEXT PRIMARY KEY, created INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      expires INTEGER NOT NULL, user_agent TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX sessions_by_expiry ON sessions(expires);
  `,
  // Rollups keep each bucket's extremes so spikes survive downsampling. Older rows stay NULL and read as their average.
  `
    ALTER TABLE metrics_hourly ADD COLUMN min REAL;
    ALTER TABLE metrics_hourly ADD COLUMN max REAL;
    ALTER TABLE metrics_daily ADD COLUMN min REAL;
    ALTER TABLE metrics_daily ADD COLUMN max REAL;
    CREATE INDEX collector_runs_by_time ON collector_runs(ts);
    -- How far back raw minutes (raw_from) and hourly rows (hourly_from) still hold every sample. Pruning only moves
    -- these forward, so raising retention later cannot make an already pruned bucket look complete. Earlier releases
    -- pruned on whole hours and days, so an older database starts at the hour and day holding each tier's oldest row:
    -- that bucket is complete even when it is still filling. A tier with no rows starts after the newest bucket the
    -- coarser tier holds, which may have been rolled up from rows since pruned, or at 0 when that is empty too.
    CREATE TABLE history_state (
      id INTEGER PRIMARY KEY CHECK (id = 1), raw_from INTEGER NOT NULL, hourly_from INTEGER NOT NULL
    );
    INSERT INTO history_state VALUES (
      1,
      COALESCE(
        (SELECT MIN(ts) / ${HOUR} * ${HOUR} FROM metrics),
        (SELECT MAX(ts) + ${HOUR} FROM metrics_hourly),
        0
      ),
      COALESCE(
        (SELECT MIN(ts) / ${DAY} * ${DAY} FROM metrics_hourly),
        (SELECT MAX(ts) + ${DAY} FROM metrics_daily),
        0
      )
    );
  `,
  // Small values a collector keeps across restarts, such as the Deco collector's rejected-password marker.
  `
    CREATE TABLE collector_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  `,
  // Each check's confirmed up/down changes, so down_after and flapping survive a restart.
  `
    CREATE TABLE check_status (
      id TEXT NOT NULL, ts INTEGER NOT NULL, up INTEGER NOT NULL, PRIMARY KEY (id, ts)
    ) WITHOUT ROWID;
  `,
  // Mutes saved in Keepwatch, and the Beszel system and Proxmox guest pairs they follow across ids.
  `
    CREATE TABLE mutes (
      id TEXT PRIMARY KEY, host_id TEXT, finding_id TEXT, until TEXT, note TEXT, at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE host_aliases (system TEXT NOT NULL, guest TEXT NOT NULL, PRIMARY KEY (system, guest)) WITHOUT ROWID;
  `,
];

/** Columns this build reads and writes. Checked on open, so a database from a build with another schema fails clearly. */
const requiredColumns: Record<string, string[]> = {
  metrics_hourly: ['host_id', 'metric', 'ts', 'value', 'samples', 'min', 'max'],
  metrics_daily: ['host_id', 'metric', 'ts', 'value', 'samples', 'min', 'max'],
  history_state: ['id', 'raw_from', 'hourly_from'],
};

type MuteRow = {
  id: string;
  host_id: string | null;
  finding_id: string | null;
  until: string | null;
  note: string | null;
  at: string;
};

export class History {
  private readonly db: Database;

  constructor(
    dataDir: string,
    memory = false,
    private readonly retention: HistoryRetention = defaultRetention,
  ) {
    if (!memory) mkdirSync(dataDir, { recursive: true });
    this.db = new Database(memory ? ':memory:' : join(dataDir, 'keepwatch.db'), { strict: true });
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db
      .transaction(() => {
        const { user_version: version } = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get() ?? {
          user_version: 0,
        };
        if (version > migrations.length) throw new Error('Keepwatch database was created by a newer version');
        for (const [index, sql] of migrations.entries()) {
          if (index < version) continue;
          this.db.exec(sql);
          this.db.exec(`PRAGMA user_version = ${index + 1}`);
        }
      })
      .immediate();
    this.checkSchema();
  }

  /**
   * Fails on open, before any maintenance runs, when a table lacks a column this build needs. That happens when another
   * build (a fork or an unmerged branch) used the same schema version for different changes.
   */
  private checkSchema() {
    const column = this.db.query<{ name: string }, [string]>('SELECT name FROM pragma_table_info(?)');
    const missing = Object.entries(requiredColumns).flatMap(([table, columns]) => {
      const present = new Set(column.all(table).map(({ name }) => name));
      return columns.filter((name) => !present.has(name)).map((name) => `${table}.${name}`);
    });
    if (missing.length) {
      throw new Error(
        `Keepwatch database is missing ${missing.join(', ')}. It was probably written by a different Keepwatch build ` +
          'that shares this schema version. Restore keepwatch.db from a backup or move it aside to start fresh.',
      );
    }
  }

  close() {
    this.db.close();
  }

  createSession(hash: string, now: number, expires: number, userAgent: string, replaces?: string) {
    this.db.transaction(() => {
      this.db.query('DELETE FROM sessions WHERE expires <= ?').run(now);
      this.db.query('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(hash, now, now, expires, userAgent);
      if (replaces) this.deleteSession(replaces);
    })();
  }

  renewSession(hash: string, now: number, expires: number) {
    return (
      this.db
        .query(
          // CLI-issued sessions (user_agent 'cli:<label>') keep their fixed expiry; browser sessions slide.
          "UPDATE sessions SET last_seen = MAX(last_seen, ?), expires = CASE WHEN substr(user_agent, 1, 4) = 'cli:' THEN expires ELSE MAX(expires, ?) END WHERE id_hash = ? AND expires > ?",
        )
        .run(now, expires, hash, now).changes !== 0
    );
  }

  hasSession(hash: string, now: number) {
    return this.db.query('SELECT 1 FROM sessions WHERE id_hash = ? AND expires > ?').get(hash, now) !== null;
  }

  deleteSession(hash: string) {
    this.db.query('DELETE FROM sessions WHERE id_hash = ?').run(hash);
  }

  /** Small values a collector keeps across restarts (e.g. a rejected-credentials marker). */
  collectorState(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>('SELECT value FROM collector_state WHERE key = ?').get(key)
      ?.value;
  }

  setCollectorState(key: string, value: string | undefined) {
    if (value === undefined) this.db.query('DELETE FROM collector_state WHERE key = ?').run(key);
    else this.db.query('INSERT OR REPLACE INTO collector_state VALUES (?, ?)').run(key, value);
  }

  record(raw: MetricSample[], hourly: MetricSample[], checks: CheckSample[], changes: CheckChange[] = []) {
    const insert = this.db.query(
      'INSERT INTO metrics VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value',
    );
    const importHour = this.db.query(
      'INSERT OR IGNORE INTO metrics_hourly (host_id, metric, ts, value, samples) VALUES (?, ?, ?, ?, ?)',
    );
    const insertCheck = this.db.query(`
      INSERT INTO check_days VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET up = up + excluded.up, degraded = degraded + excluded.degraded, down = down + excluded.down
    `);
    const insertChange = this.db.query('INSERT OR REPLACE INTO check_status VALUES (?, ?, ?)');
    this.db.transaction(() => {
      for (const row of raw) {
        if (Number.isFinite(row.value)) insert.run(row.hostId, row.metric, bucket(row.ts, MINUTE), row.value);
      }
      for (const row of hourly) {
        if (Number.isFinite(row.value))
          importHour.run(row.hostId, row.metric, bucket(row.ts, HOUR), row.value, HOUR / MINUTE);
      }
      for (const { id, day, state } of checks) {
        insertCheck.run(id, day, Number(state === 'u'), Number(state === 'd'), Number(state === 'x'));
      }
      for (const { id, ts, up } of changes) insertChange.run(id, ts, Number(up));
    })();
  }

  /** Each check's last confirmed status (true: up), to carry it across a restart. */
  lastCheckStatus() {
    const rows = this.db
      .query<{ id: string; up: number }, []>(
        'SELECT id, up FROM check_status AS s WHERE ts = (SELECT MAX(ts) FROM check_status WHERE id = s.id)',
      )
      .all();
    return new Map(rows.map(({ id, up }) => [id, up === 1]));
  }

  /** Confirmed up/down changes of one check since `since` (epoch seconds). */
  checkChanges(id: string, since: number) {
    const before = this.db
      .query<{ up: number }, [string, number]>(
        'SELECT up FROM check_status WHERE id = ? AND ts < ? ORDER BY ts DESC LIMIT 1',
      )
      .get(id, since);
    const rows = this.db
      .query<{ up: number }, [string, number]>('SELECT up FROM check_status WHERE id = ? AND ts >= ? ORDER BY ts')
      .all(id, since);
    let previous = before?.up;
    let count = 0;
    for (const { up } of rows) {
      if (previous !== undefined && up !== previous) count++;
      previous = up;
    }
    return count;
  }

  /** How far back each finer tier still holds every sample (see migration 3). */
  private watermarks() {
    return (
      this.db
        .query<{ raw_from: number; hourly_from: number }, []>('SELECT raw_from, hourly_from FROM history_state')
        .get() ?? { raw_from: 0, hourly_from: 0 }
    );
  }

  /**
   * Rolls minutes into hours and hours into days, then prunes each tier, check days and collector runs, in one
   * transaction and in three steps:
   *
   * 1. Rebuild every bucket the finer tier still fully held before this pass, by the stored watermark. Older buckets
   *    are filled when missing (e.g. by an import) but never replaced, so re-imported hours cannot overwrite a finished
   *    day. The watermark, not this pass's cutoff, decides: samples recorded since the last pass are rolled up before
   *    a shorter retention prunes them.
   * 2. Move each watermark forward to this pass's cutoff. It never moves back, so raising retention later cannot make an
   *    already pruned bucket look complete.
   * 3. Prune at the cutoffs.
   */
  maintain(now: number, oldestCheckDay: string) {
    const hour = bucket(now, HOUR);
    const day = bucket(now, DAY);
    const { raw, hourly, daily, runs } = this.retention;
    // Cut on whole hours and days, so every bucket at or after a cutoff still has all of its samples.
    const rawCut = bucket(hour - raw, HOUR);
    const hourlyCut = bucket(day - hourly, DAY);
    this.db.transaction(() => {
      const before = this.watermarks();
      this.db
        .query(`
        INSERT INTO metrics_hourly (host_id, metric, ts, value, samples, min, max)
        SELECT host_id, metric, ts / ${HOUR} * ${HOUR}, AVG(value), COUNT(*), MIN(value), MAX(value) FROM metrics
        WHERE ts < $before GROUP BY host_id, metric, ts / ${HOUR}
        ON CONFLICT DO UPDATE SET value = excluded.value, samples = excluded.samples, min = excluded.min, max = excluded.max
        WHERE excluded.ts >= $complete
      `)
        .run({ before: hour, complete: before.raw_from });
      this.db
        .query(`
        INSERT INTO metrics_daily (host_id, metric, ts, value, samples, min, max)
        SELECT host_id, metric, ts / ${DAY} * ${DAY}, SUM(value * samples) / SUM(samples), SUM(samples),
          MIN(COALESCE(min, value)), MAX(COALESCE(max, value))
        FROM metrics_hourly WHERE ts < $before GROUP BY host_id, metric, ts / ${DAY}
        ON CONFLICT DO UPDATE SET value = excluded.value, samples = excluded.samples, min = excluded.min, max = excluded.max
        WHERE excluded.ts >= $complete
      `)
        .run({ before: day, complete: before.hourly_from });
      this.db
        .query(
          'INSERT INTO history_state VALUES (1, ?, ?) ON CONFLICT DO UPDATE SET raw_from = excluded.raw_from, hourly_from = excluded.hourly_from',
        )
        .run(Math.max(before.raw_from, rawCut), Math.max(before.hourly_from, hourlyCut));
      this.db.query('DELETE FROM metrics WHERE ts < ?').run(rawCut);
      this.db.query('DELETE FROM metrics_hourly WHERE ts < ?').run(hourlyCut);
      this.db.query('DELETE FROM metrics_daily WHERE ts < ?').run(bucket(day - daily, DAY));
      this.db.query('DELETE FROM check_days WHERE day < ?').run(oldestCheckDay);
      this.db.query('DELETE FROM collector_runs WHERE ts < ?').run(now - runs);
      // Flapping reads 24 h of changes. Each check keeps every row since the cutoff and its newest row before it: the
      // status the first change in the window is counted against, and the latest status for the next restart.
      this.db
        .query(`
        DELETE FROM check_status AS s WHERE ts < $cutoff
        AND ts < (SELECT MAX(ts) FROM check_status WHERE id = s.id AND ts < $cutoff)
      `)
        .run({ cutoff: hour - 48 * HOUR });
    })();
  }

  /**
   * How far back each tier covers these series, in seconds before `now`. A finer tier only covers from its watermark
   * forward: rows older than that are re-imports or late samples, not every sample, and the coarser tier holds the
   * real figure there. Coarser tiers also count the finer ones beneath them, as `buckets` reads them that way. After a
   * retention change this can differ from the configured retention until the data catches up.
   */
  reach(hostIds: string[], metric: string, now: number): TierRetention {
    const oldest = (table: string) =>
      Math.min(
        ...hostIds.map(
          (hostId) =>
            this.db
              .query<{ ts: number | null }, [string, string]>(
                `SELECT MIN(ts) AS ts FROM ${table} WHERE host_id = ? AND metric = ?`,
              )
              .get(hostId, metric)?.ts ?? Infinity,
        ),
      );
    const { raw_from, hourly_from } = this.watermarks();
    const raw = Math.max(oldest('metrics'), raw_from);
    const hourly = Math.min(raw, Math.max(oldest('metrics_hourly'), hourly_from));
    const daily = Math.min(hourly, oldest('metrics_daily'));
    const since = (ts: number) => (Number.isFinite(ts) ? Math.max(0, now - ts) : 0);
    return { raw: since(raw), hourly: since(hourly), daily: since(daily) };
  }

  /** Evenly spaced averages, oldest first, ending with the bucket that holds `now`. */
  series(hostId: string, metric: string, step: 60 | 3600 | 86400, count: number, now: number): Series {
    const tier: Tier = step === MINUTE ? 'raw' : step === HOUR ? 'hourly' : 'daily';
    const end = bucket(now, step);
    const start = end - (count - 1) * step;
    const values: Series['values'] = Array.from({ length: count }, () => null);
    for (const row of this.buckets(hostId, metric, tier, step, start, now)) values[(row.ts - start) / step] = row.value;
    return { stepSeconds: step, values };
  }

  /**
   * Buckets of `step` seconds between `start` and `end`, read from `tier`. Recent hours and days that are not rolled up
   * yet are built from the finer tier, so the newest bucket is never empty. `step` must be a whole multiple of the
   * tier's own step, and `start` a multiple of `step`.
   */
  buckets(hostId: string, metric: string, tier: Tier, step: number, start: number, end: number): Bucket[] {
    const where = 'host_id = $host AND metric = $metric AND ts BETWEEN $start AND $end';
    const raw = `SELECT ts, value, 1 AS samples, value AS min, value AS max FROM metrics WHERE ${where}`;
    const hours = `
      SELECT ts, value, samples, COALESCE(min, value) AS min, COALESCE(max, value) AS max FROM metrics_hourly
      WHERE ${where}
      UNION ALL
      SELECT ts / ${HOUR} * ${HOUR}, AVG(value), COUNT(*), MIN(value), MAX(value) FROM metrics AS raw
      WHERE ${where} AND NOT EXISTS (
        SELECT 1 FROM metrics_hourly AS hour
        WHERE hour.host_id = $host AND hour.metric = $metric AND hour.ts = raw.ts / ${HOUR} * ${HOUR}
      )
      GROUP BY raw.ts / ${HOUR}
    `;
    const days = `
      WITH hours AS (${hours})
      SELECT ts, value, samples, COALESCE(min, value) AS min, COALESCE(max, value) AS max FROM metrics_daily
      WHERE ${where}
      UNION ALL
      SELECT hours.ts / ${DAY} * ${DAY}, SUM(hours.value * hours.samples) / SUM(hours.samples), SUM(hours.samples),
        MIN(hours.min), MAX(hours.max)
      FROM hours WHERE NOT EXISTS (
        SELECT 1 FROM metrics_daily AS day
        WHERE day.host_id = $host AND day.metric = $metric AND day.ts = hours.ts / ${DAY} * ${DAY}
      )
      GROUP BY hours.ts / ${DAY}
    `;
    const source = { raw, hourly: hours, daily: days }[tier];
    return this.db
      .query<Bucket, { host: string; metric: string; start: number; end: number; step: number }>(`
        SELECT rows.ts / $step * $step AS ts, SUM(rows.value * rows.samples) / SUM(rows.samples) AS value,
          MIN(rows.min) AS min, MAX(rows.max) AS max
        FROM (${source}) AS rows GROUP BY rows.ts / $step ORDER BY 1
      `)
      .all({ host: hostId, metric, start, end, step });
  }

  checks(id: string, days: string[]) {
    const rows = this.db
      .query<{ day: string; up: number; degraded: number; down: number }, [string, string]>(`
      SELECT day, up, degraded, down FROM check_days WHERE id = ? AND day >= ?
    `)
      .all(id, days[0] ?? '');
    const byDay = new Map(rows.map((row) => [row.day, row]));
    let up = 0;
    let total = 0;
    const states = days.map((day, index) => {
      const row = byDay.get(day);
      if (!row) return '-';
      if (index >= days.length - 30) {
        up += row.up + row.degraded;
        total += row.up + row.degraded + row.down;
      }
      return row.down ? 'x' : row.degraded ? 'd' : 'u';
    });
    return { days: states.join(''), uptime30d: total ? (up / total) * 100 : undefined };
  }

  storedApps() {
    return this.db
      .query<{ id: string; app: string | null; patch: string }, []>('SELECT * FROM apps ORDER BY rowid')
      .all()
      .map((row) => ({
        id: row.id,
        app: row.app ? (JSON.parse(row.app) as App) : undefined,
        patch: JSON.parse(row.patch) as AppPatch,
      }));
  }

  saveApp(app: App) {
    this.db.query('INSERT INTO apps (id, app) VALUES (?, ?)').run(app.id, JSON.stringify(app));
  }

  savePatch(id: string, patch: AppPatch) {
    this.db
      .query(`
      INSERT INTO apps (id, patch) VALUES (?, ?)
      ON CONFLICT DO UPDATE SET patch = json_patch(apps.patch, excluded.patch)
    `)
      .run(id, JSON.stringify(patch));
  }

  ignoreSuggestion(id: string) {
    this.db.query('INSERT OR IGNORE INTO ignored_suggestions VALUES (?)').run(id);
  }

  ignoredSuggestions() {
    return new Set(
      this.db
        .query<{ id: string }, []>('SELECT id FROM ignored_suggestions')
        .all()
        .map(({ id }) => id),
    );
  }

  /** Saves a mute, replacing one with the same id. `until` is an ISO time in UTC. */
  mute(mute: Mute & { at: string }) {
    this.db
      .query('INSERT OR REPLACE INTO mutes VALUES (?, ?, ?, ?, ?, ?)')
      .run(mute.id, mute.hostId ?? null, mute.findingId ?? null, mute.until ?? null, mute.note ?? null, mute.at);
  }

  unmute(id: string) {
    return this.db.query('DELETE FROM mutes WHERE id = ?').run(id).changes !== 0;
  }

  /** Saved mutes still in force; ended ones are deleted. */
  mutes(now: Date): Mute[] {
    this.db.query('DELETE FROM mutes WHERE until IS NOT NULL AND until <= ?').run(now.toISOString());
    return this.db
      .query<MuteRow, []>('SELECT * FROM mutes ORDER BY at')
      .all()
      .map((row) => ({
        id: row.id,
        hostId: row.host_id ?? undefined,
        findingId: row.finding_id ?? undefined,
        until: row.until ?? undefined,
        note: row.note ?? undefined,
        at: row.at,
      }));
  }

  /** Beszel systems matched to Proxmox guests, as `[system, guest]`. */
  hostAliases(): [string, string][] {
    return this.db
      .query<{ system: string; guest: string }, []>('SELECT system, guest FROM host_aliases')
      .all()
      .map(({ system, guest }) => [system, guest]);
  }

  /** Saves `add` and drops `retire`, both `[system, guest]` pairs. */
  updateHostAliases(add: [string, string][], retire: [string, string][]) {
    this.db.transaction(() => {
      for (const pair of retire) this.db.query('DELETE FROM host_aliases WHERE system = ? AND guest = ?').run(...pair);
      for (const pair of add) this.db.query('INSERT OR IGNORE INTO host_aliases VALUES (?, ?)').run(...pair);
    })();
  }

  recordRun(status: CollectorStatus, ts: number) {
    this.db.query('INSERT INTO collector_runs VALUES (?, ?, ?)').run(status.id, ts, JSON.stringify(status));
  }

  dateFindings(findings: Finding[], since: string, prune: boolean): Finding[] {
    const select = this.db.query<{ id: string; since: string }, []>('SELECT id, since FROM findings');
    const insert = this.db.query('INSERT INTO findings VALUES (?, ?)');
    const remove = this.db.query('DELETE FROM findings WHERE id = ?');
    return this.db.transaction(() => {
      const current = new Map(select.all().map((row) => [row.id, row.since]));
      const result = findings.map((finding) => {
        const previous = current.get(finding.id);
        current.delete(finding.id);
        if (!previous) insert.run(finding.id, since);
        return { ...finding, since: previous ?? since };
      });
      if (prune) for (const id of current.keys()) remove.run(id);
      return result;
    })();
  }
}
