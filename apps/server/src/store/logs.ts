/**
 * Recent log lines from every collector, kept in SQLite next to the history database. Owner after the phase-2 skeleton:
 * Builder D (logs). Keeps at most `maxLines` lines and `maxAgeDays` days, and at most `maxAgentLinesPerHost` lines from
 * keepwatch-agent (`source` `agent/…`) per host, so one host can't push the others' lines out.
 */
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LogLevel, LogLine, LogsQuery, LogsView } from '@keepwatch/shared';

const RANK: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 };

export class LogStore {
  private readonly db: Database;

  constructor(
    dataDir: string,
    memory = false,
    private readonly maxLines = 50_000,
    private readonly maxAgeDays = 14,
    private readonly maxAgentLinesPerHost = 5_000,
  ) {
    if (!memory) mkdirSync(dataDir, { recursive: true });
    this.db = new Database(memory ? ':memory:' : join(dataDir, 'logs.db'), { strict: true });
    this.db.exec(`
      PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS logs (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, host_id TEXT NOT NULL, source TEXT NOT NULL,
        level INTEGER NOT NULL, message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS logs_by_ts ON logs(ts);
      CREATE INDEX IF NOT EXISTS logs_by_host ON logs(host_id, ts);
    `);
  }

  close() {
    this.db.close();
  }

  /** Lines need stable ids so a collector can resend a window without duplicates. `time` must be ISO 8601. */
  add(lines: LogLine[], now = Date.now()) {
    if (!lines.length) return;
    const insert = this.db.query('INSERT OR IGNORE INTO logs VALUES (?, ?, ?, ?, ?, ?)');
    const agentHosts = new Set(lines.flatMap((line) => (line.source.startsWith('agent/') ? [line.hostId] : [])));
    const trimHost = this.db.query(
      `DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE host_id = ? AND source LIKE 'agent/%'
       ORDER BY ts DESC LIMIT -1 OFFSET ?)`,
    );
    this.db.transaction(() => {
      for (const line of lines) {
        const ts = Date.parse(line.time);
        if (!Number.isFinite(ts)) continue;
        insert.run(line.id, ts, line.hostId, line.source, RANK[line.level], line.message.slice(0, 2000));
      }
      for (const hostId of agentHosts) trimHost.run(hostId, this.maxAgentLinesPerHost);
      this.prune(now);
    })();
  }

  /** Drops lines past the age and line limits. Runs on every add and in the hourly maintenance, so quiet logs age out. */
  prune(now = Date.now()) {
    this.db.transaction(() => {
      this.db.query('DELETE FROM logs WHERE ts < ?').run(now - this.maxAgeDays * 86_400_000);
      this.db
        .query('DELETE FROM logs WHERE id IN (SELECT id FROM logs ORDER BY ts DESC LIMIT -1 OFFSET ?)')
        .run(this.maxLines);
    })();
  }

  query(query: LogsQuery, now = Date.now(), windowHours = 24): LogsView {
    const limit = Math.min(Math.max(query.limit ?? 200, 1), 500);
    const where: string[] = ['level >= ?'];
    const args: (string | number)[] = [query.level ? RANK[query.level] : 0];
    if (query.host) {
      where.push('host_id = ?');
      args.push(query.host);
    }
    if (query.q?.trim()) {
      where.push("(message LIKE ? ESCAPE '\\' OR source LIKE ? ESCAPE '\\' OR host_id LIKE ? ESCAPE '\\')");
      const like = `%${query.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like, like);
    }
    const before = query.before ? Date.parse(query.before) : Number.NaN;
    if (Number.isFinite(before)) {
      where.push('ts < ?');
      args.push(before);
    }
    const rows = this.db
      .query<
        { id: string; ts: number; host_id: string; source: string; level: number; message: string },
        (string | number)[]
      >(`SELECT * FROM logs WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...args, limit + 1);
    const levels: LogLevel[] = ['info', 'warn', 'error'];
    const step = 1800;
    const start = now - windowHours * 3_600_000;
    const buckets = Array.from({ length: (windowHours * 3600) / step }, () => ({ info: 0, warn: 0, error: 0 }));
    const counts = this.db
      .query<{ b: number; level: number; n: number }, [number, number, number]>(
        'SELECT (ts - ?) / ? AS b, level, COUNT(*) AS n FROM logs WHERE ts >= ? GROUP BY b, level',
      )
      .all(start, step * 1000, start);
    for (const { b, level, n } of counts) {
      const bucket = buckets[b];
      const name = levels[level];
      if (bucket && name) bucket[name] += n;
    }
    return {
      lines: rows.slice(0, limit).map((r) => ({
        id: r.id,
        time: new Date(r.ts).toISOString(),
        hostId: r.host_id,
        source: r.source,
        level: levels[r.level] ?? 'info',
        message: r.message,
      })),
      histogram: { stepSeconds: step, buckets },
      more: rows.length > limit,
    };
  }
}
