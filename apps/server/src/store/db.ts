import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { App, CollectorStatus, Finding, Mute, Series } from '@keepwatch/shared';
import type { AppPatch } from '../config';
import { bucket, DAY, HOUR, MINUTE } from '../time';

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
  `
    CREATE TABLE mutes (
      id TEXT PRIMARY KEY, host_id TEXT, finding_id TEXT, until TEXT, note TEXT, at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE host_aliases (system TEXT NOT NULL, guest TEXT NOT NULL, PRIMARY KEY (system, guest)) WITHOUT ROWID;
  `,
];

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

  constructor(dataDir: string, memory = false) {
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
    const importHour = this.db.query('INSERT OR IGNORE INTO metrics_hourly VALUES (?, ?, ?, ?, ?)');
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
    this.db.transaction(() => {
      this.db
        .query(`
        INSERT INTO metrics_hourly
        SELECT host_id, metric, ts / ${HOUR} * ${HOUR}, AVG(value), COUNT(*) FROM metrics
        WHERE ts < ? GROUP BY host_id, metric, ts / ${HOUR}
        ON CONFLICT DO UPDATE SET value = excluded.value, samples = excluded.samples
      `)
        .run(hour);
      this.db
        .query(`
        INSERT INTO metrics_daily
        SELECT host_id, metric, ts / ${DAY} * ${DAY}, SUM(value * samples) / SUM(samples), SUM(samples)
        FROM metrics_hourly WHERE ts < ? GROUP BY host_id, metric, ts / ${DAY}
        ON CONFLICT DO UPDATE SET value = excluded.value, samples = excluded.samples
      `)
        .run(day);
      this.db.query('DELETE FROM metrics WHERE ts < ?').run(hour - 48 * HOUR);
      this.db.query('DELETE FROM metrics_hourly WHERE ts < ?').run(day - 90 * DAY);
      this.db.query('DELETE FROM metrics_daily WHERE ts < ?').run(day - 730 * DAY);
      this.db.query('DELETE FROM check_days WHERE day < ?').run(oldestCheckDay);
    })();
  }

  series(hostId: string, metric: string, step: 60 | 3600 | 86400, count: number, now: number): Series {
    const end = bucket(now, step);
    const start = end - (count - 1) * step;
    const values: Series['values'] = Array.from({ length: count }, () => null);

    const hourBuckets = `
      WITH raw_hours AS (
        SELECT ts / ${HOUR} * ${HOUR} AS ts, AVG(value) AS value, COUNT(*) AS samples FROM metrics
        WHERE host_id = $host AND metric = $metric AND ts BETWEEN $start AND $end GROUP BY 1
      ), hours AS (
        SELECT ts, value, samples FROM metrics_hourly
        WHERE host_id = $host AND metric = $metric AND ts BETWEEN $start AND $end
        UNION ALL
        SELECT ts, value, samples FROM raw_hours AS raw
        WHERE NOT EXISTS (
          SELECT 1 FROM metrics_hourly
          WHERE host_id = $host AND metric = $metric AND ts = raw.ts
        )
      )
    `;
    const query =
      step === MINUTE
        ? `
      SELECT ts, value FROM metrics
      WHERE host_id = $host AND metric = $metric AND ts BETWEEN $start AND $end
    `
        : step === HOUR
          ? `${hourBuckets} SELECT ts, value FROM hours`
          : `
      ${hourBuckets}
      SELECT ts, value FROM metrics_daily WHERE host_id = $host AND metric = $metric AND ts BETWEEN $start AND $end
      UNION ALL
      SELECT hour.ts / ${DAY} * ${DAY}, SUM(hour.value * hour.samples) / SUM(hour.samples) FROM hours AS hour
      WHERE NOT EXISTS (
        SELECT 1 FROM metrics_daily
        WHERE host_id = $host AND metric = $metric AND ts = hour.ts / ${DAY} * ${DAY}
      )
      GROUP BY hour.ts / ${DAY}
    `;
    const rows = this.db
      .query<
        { ts: number; value: number },
        {
          host: string;
          metric: string;
          start: number;
          end: number;
        }
      >(query)
      .all({ host: hostId, metric: metric, start: start, end: now });
    for (const row of rows) values[(row.ts - start) / step] = row.value;
    return { stepSeconds: step, values };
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
    this.db.query('DELETE FROM collector_runs WHERE ts < ?').run(ts - 90 * DAY);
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
