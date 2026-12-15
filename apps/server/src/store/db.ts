import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { App, CollectorStatus, Finding, Series } from '@keepwatch/shared';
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
  `,
];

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

  record(raw: MetricSample[], hourly: MetricSample[], checks: CheckSample[]) {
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
    })();
  }

  maintain(now: number, oldestCheckDay: string) {
    const hour = bucket(now, HOUR);
    const day = bucket(now, DAY);
    const { raw, hourly, daily } = this.retention;
    this.db.transaction(() => {
      this.db
        .query(`
        INSERT INTO metrics_hourly (host_id, metric, ts, value, samples, min, max)
        SELECT host_id, metric, ts / ${HOUR} * ${HOUR}, AVG(value), COUNT(*), MIN(value), MAX(value) FROM metrics
        WHERE ts < ? GROUP BY host_id, metric, ts / ${HOUR}
        ON CONFLICT DO UPDATE SET value = excluded.value, samples = excluded.samples, min = excluded.min, max = excluded.max
      `)
        .run(hour);
      this.db
        .query(`
        INSERT INTO metrics_daily (host_id, metric, ts, value, samples, min, max)
        SELECT host_id, metric, ts / ${DAY} * ${DAY}, SUM(value * samples) / SUM(samples), SUM(samples),
          MIN(COALESCE(min, value)), MAX(COALESCE(max, value))
        FROM metrics_hourly WHERE ts < ? GROUP BY host_id, metric, ts / ${DAY}
        ON CONFLICT DO UPDATE SET value = excluded.value, samples = excluded.samples, min = excluded.min, max = excluded.max
      `)
        .run(day);
      // Cut on whole hours and days, so a later rollup never rebuilds a bucket from part of its samples.
      this.db.query('DELETE FROM metrics WHERE ts < ?').run(bucket(hour - raw, HOUR));
      this.db.query('DELETE FROM metrics_hourly WHERE ts < ?').run(bucket(day - hourly, DAY));
      this.db.query('DELETE FROM metrics_daily WHERE ts < ?').run(bucket(day - daily, DAY));
      this.db.query('DELETE FROM check_days WHERE day < ?').run(oldestCheckDay);
    })();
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

  recordRun(status: CollectorStatus, ts: number) {
    this.db.query('INSERT INTO collector_runs VALUES (?, ?, ?)').run(status.id, ts, JSON.stringify(status));
    this.db.query('DELETE FROM collector_runs WHERE ts < ?').run(ts - this.retention.runs);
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
