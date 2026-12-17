import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { History } from '../src/store/db';
import { planRange } from '../src/store/ranges';
import { bucket, DAY, HOUR, MINUTE } from '../src/time';

const base = 20_000 * DAY;
const hostId = 'invented-node';

/** Writes a schema 2 database (before min, max and history_state) into `dir`, with `rows` run after the tables. */
function oldDatabase(dir: string, rows: string) {
  const old = new Database(join(dir, 'keepwatch.db'));
  old.exec(`
    CREATE TABLE metrics_hourly (
      host_id TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
      samples INTEGER NOT NULL, PRIMARY KEY (host_id, metric, ts)
    ) WITHOUT ROWID;
    CREATE TABLE metrics_daily (
      host_id TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
      samples INTEGER NOT NULL, PRIMARY KEY (host_id, metric, ts)
    ) WITHOUT ROWID;
    CREATE TABLE metrics (
      host_id TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
      PRIMARY KEY (host_id, metric, ts)
    ) WITHOUT ROWID;
    CREATE TABLE check_days (
      id TEXT NOT NULL, day TEXT NOT NULL, up INTEGER NOT NULL, degraded INTEGER NOT NULL, down INTEGER NOT NULL,
      PRIMARY KEY (id, day)
    ) WITHOUT ROWID;
    CREATE TABLE collector_runs (collector_id TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL);
    ${rows}
    PRAGMA user_version = 2;
  `);
  old.close();
}

test('minute samples roll up accurately across hours and past retention cutoffs', () => {
  const history = new History('', true);
  try {
    history.record(
      [
        { ts: base + 45, value: 10 },
        { ts: base + MINUTE, value: 20 },
        { ts: base + HOUR, value: 60 },
      ].map((point) => ({ ...point, hostId, metric: 'cpu' })),
      [],
      [],
    );
    expect(history.series(hostId, 'cpu', MINUTE, 3, base + 120).values).toEqual([10, 20, null]);
    expect(history.series(hostId, 'cpu', DAY, 1, base + HOUR).values).toEqual([30]);
    history.maintain(base + DAY, '2024-01-01');
    expect(history.series(hostId, 'cpu', HOUR, 3, base + 2 * HOUR).values).toEqual([15, 60, null]);
    expect(history.series(hostId, 'cpu', DAY, 2, base + DAY).values).toEqual([30, null]);
    history.maintain(base + 3 * DAY, '2024-01-01');
    expect(history.series(hostId, 'cpu', MINUTE, 2, base + MINUTE).values).toEqual([null, null]);
    expect(history.series(hostId, 'cpu', HOUR, 1, base).values).toEqual([15]);
    history.maintain(base + 91 * DAY, '2024-01-01');
    expect(history.series(hostId, 'cpu', HOUR, 1, base).values).toEqual([null]);
    expect(history.series(hostId, 'cpu', DAY, 1, base).values).toEqual([30]);
    history.maintain(base + 731 * DAY, '2024-01-01');
    expect(history.series(hostId, 'cpu', DAY, 1, base).values).toEqual([null]);
  } finally {
    history.close();
  }
});

test('combines check results into a 90-day strip with sample-based uptime', () => {
  const history = new History('', true);
  try {
    history.record(
      [],
      [],
      [
        { id: 'test', day: '2026-10-14', state: 'd' },
        { id: 'test', day: '2026-10-15', state: 'x' },
        { id: 'test', day: '2026-10-15', state: 'u' },
      ],
    );
    expect(
      history.checks('test', [...Array<string>(87).fill('2026-01-01'), '2026-10-13', '2026-10-14', '2026-10-15']),
    ).toEqual({ days: `${'-'.repeat(88)}dx`, uptime30d: (2 / 3) * 100 });
  } finally {
    history.close();
  }
});

test('rollups keep each bucket min and max, so a short spike survives into hours and days', () => {
  const history = new History('', true);
  try {
    history.record(
      [10, 95, 10, 10].map((value, i) => ({ hostId, metric: 'cpu', ts: base + i * MINUTE, value })),
      [],
      [],
    );
    expect(history.buckets(hostId, 'cpu', 'raw', 5 * MINUTE, base, base + HOUR)).toEqual([
      { ts: base, value: 31.25, min: 10, max: 95 },
    ]);
    history.maintain(base + 3 * DAY, '2024-01-01');
    expect(history.buckets(hostId, 'cpu', 'raw', MINUTE, base, base + HOUR)).toEqual([]);
    expect(history.buckets(hostId, 'cpu', 'hourly', HOUR, base, base + HOUR)).toEqual([
      { ts: base, value: 31.25, min: 10, max: 95 },
    ]);
    expect(history.buckets(hostId, 'cpu', 'daily', DAY, base, base + DAY)).toEqual([
      { ts: base, value: 31.25, min: 10, max: 95 },
    ]);
  } finally {
    history.close();
  }
});

test('keeps each tier as long as its retention says, cutting on whole hours and days', () => {
  const retention = { raw: 2 * HOUR, hourly: 7 * DAY, daily: 30 * DAY, runs: DAY };
  const history = new History('', true, retention);
  try {
    const now = base + 10 * HOUR + 30 * MINUTE;
    history.record(
      [7, 8, 9, 10].map((hour) => ({ hostId, metric: 'cpu', ts: base + hour * HOUR + 5 * MINUTE, value: hour })),
      [],
      [],
    );
    history.maintain(now, '2024-01-01');
    // Raw keeps the 2 hours before the current one: 08:00 onwards.
    expect(history.buckets(hostId, 'cpu', 'raw', HOUR, base, now).map(({ value }) => value)).toEqual([8, 9, 10]);
    expect(history.series(hostId, 'cpu', HOUR, 4, now).values).toEqual([7, 8, 9, 10]);
    history.maintain(base + 8 * DAY, '2024-01-01');
    expect(history.series(hostId, 'cpu', HOUR, 1, base + 7 * HOUR).values).toEqual([null]);
    expect(history.series(hostId, 'cpu', DAY, 1, base).values).toEqual([8.5]);
    history.maintain(base + 31 * DAY, '2024-01-01');
    expect(history.series(hostId, 'cpu', DAY, 1, base).values).toEqual([null]);
  } finally {
    history.close();
  }
});

test('upgrades a database from before min and max, reading old rollups as their average', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  try {
    oldDatabase(dir, `INSERT INTO metrics_hourly VALUES ('${hostId}', 'cpu', ${base}, 40, 60);`);
    const history = new History(dir);
    try {
      expect(history.buckets(hostId, 'cpu', 'daily', DAY, base, base + HOUR)).toEqual([
        { ts: base, value: 40, min: 40, max: 40 },
      ]);
      history.maintain(base + 2 * DAY, '2024-01-01');
      expect(history.buckets(hostId, 'cpu', 'daily', DAY, base, base + HOUR)).toEqual([
        { ts: base, value: 40, min: 40, max: 40 },
      ]);
    } finally {
      history.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('an import after the hourly cutoff fills a missing day but never replaces a finished one', () => {
  const retention = { raw: 2 * HOUR, hourly: 7 * DAY, daily: 30 * DAY, runs: DAY };
  const history = new History('', true, retention);
  const day = (ts: number) => history.buckets(hostId, 'cpu', 'daily', DAY, ts, ts + HOUR);
  try {
    history.record(
      [10, 50, 90].map((value, i) => ({ hostId, metric: 'cpu', ts: base + i * HOUR, value })),
      [],
      [],
    );
    history.maintain(base + 9 * DAY, '2024-01-01');
    expect(day(base)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
    // Proxmox re-imports a month of hours every hour. Each time, the old hours are back for one maintenance pass.
    for (let pass = 0; pass < 3; pass++) {
      const now = base + 9 * DAY + (pass + 1) * HOUR;
      history.record(
        [],
        [
          { hostId, metric: 'cpu', ts: base + 5 * HOUR, value: 20 },
          { hostId, metric: 'cpu', ts: base + DAY + 5 * HOUR, value: 30 },
        ],
        [],
      );
      history.maintain(now, '2024-01-01');
      expect(day(base)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
      expect(day(base + DAY)).toEqual([{ ts: base + DAY, value: 30, min: 30, max: 30 }]);
    }
  } finally {
    history.close();
  }
});

test('an import inside the hourly window still completes the day', () => {
  const history = new History('', true, { raw: 2 * HOUR, hourly: 7 * DAY, daily: 30 * DAY, runs: DAY });
  try {
    history.record([], [{ hostId, metric: 'cpu', ts: base, value: 10 }], []);
    history.maintain(base + 2 * DAY, '2024-01-01');
    // A later import brings an hour the first one missed: the day is still in the hourly window, so it is rebuilt.
    history.record([], [{ hostId, metric: 'cpu', ts: base + HOUR, value: 30 }], []);
    history.maintain(base + 2 * DAY, '2024-01-01');
    expect(history.buckets(hostId, 'cpu', 'daily', DAY, base, base)).toEqual([
      { ts: base, value: 20, min: 10, max: 30 },
    ]);
  } finally {
    history.close();
  }
});

test('prunes collector runs during maintenance, not on every run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  try {
    const history = new History(dir, false, { raw: 2 * HOUR, hourly: 7 * DAY, daily: 30 * DAY, runs: DAY });
    const runs = () => {
      const db = new Database(join(dir, 'keepwatch.db'), { readonly: true });
      try {
        return db.query<{ ts: number }, []>('SELECT ts FROM collector_runs ORDER BY ts').all();
      } finally {
        db.close();
      }
    };
    try {
      const status = { id: 'proxmox', name: 'Proxmox', kind: 'proxmox', intervalSeconds: 60, status: 'ok' } as const;
      history.recordRun(status, base);
      history.recordRun(status, base + 2 * DAY);
      expect(runs()).toHaveLength(2);
      history.maintain(base + 2 * DAY, '2024-01-01');
      expect(runs()).toEqual([{ ts: base + 2 * DAY }]);
    } finally {
      history.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('after raising raw retention, ranges read hours until the older minutes exist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  const now = base + 10 * DAY;
  try {
    const before = new History(dir);
    try {
      // A week of samples every 10 minutes, kept with the default 48 h of raw minutes. Written and maintained in
      // half-day batches (each boundary sample twice), as one write per sample is slow on disk.
      for (let from = now - 7 * DAY; from < now; from += 12 * HOUR) {
        const ts = (i: number) => from + i * 10 * MINUTE;
        before.record(
          Array.from({ length: 73 }, (_, i) => ({ hostId, metric: 'cpu', ts: ts(i), value: 40 })),
          [],
          [],
        );
        before.maintain(from + 12 * HOUR, '2024-01-01');
      }
    } finally {
      before.close();
    }
    const after = new History(dir, false, { raw: 7 * DAY, hourly: 90 * DAY, daily: 730 * DAY, runs: 90 * DAY });
    try {
      const reach = after.reach([hostId], 'cpu', now);
      expect(reach.raw).toBeLessThanOrEqual(2 * DAY + HOUR);
      expect(reach.hourly).toBe(7 * DAY);
      const plan = planRange(7 * DAY, reach);
      expect(plan.tier).toBe('hourly');
      const start = now - (plan.count - 1) * plan.step;
      const filled = after.buckets(hostId, 'cpu', plan.tier, plan.step, start, now);
      expect(filled).toHaveLength(plan.count);
    } finally {
      after.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('after raising hourly retention, a re-imported hour cannot replace a day already pruned to its rollup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  const day = (history: History) => history.buckets(hostId, 'cpu', 'daily', DAY, base, base + HOUR);
  try {
    const short = new History(dir, false, { raw: 2 * HOUR, hourly: 7 * DAY, daily: 730 * DAY, runs: DAY });
    try {
      short.record(
        [10, 90].map((value, i) => ({ hostId, metric: 'cpu', ts: base + i * HOUR, value })),
        [],
        [],
      );
      short.maintain(base + 9 * DAY, '2024-01-01');
      expect(day(short)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
    } finally {
      short.close();
    }
    // Reopened with a longer hourly window: the day's hours are inside it again, but they are long gone.
    const long = new History(dir, false, { raw: 2 * HOUR, hourly: 30 * DAY, daily: 730 * DAY, runs: DAY });
    try {
      long.record([], [{ hostId, metric: 'cpu', ts: base + 5 * HOUR, value: 25 }], []);
      long.maintain(base + 9 * DAY + HOUR, '2024-01-01');
      expect(day(long)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
    } finally {
      long.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('after raising raw retention, a late minute cannot replace an hour already pruned to its rollup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  const hour = (history: History) => history.buckets(hostId, 'cpu', 'hourly', HOUR, base, base);
  try {
    const short = new History(dir, false, { raw: 2 * HOUR, hourly: 30 * DAY, daily: 730 * DAY, runs: DAY });
    try {
      short.record(
        [10, 90].map((value, i) => ({ hostId, metric: 'cpu', ts: base + i * 30 * MINUTE, value })),
        [],
        [],
      );
      short.maintain(base + DAY, '2024-01-01');
      expect(hour(short)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
    } finally {
      short.close();
    }
    const long = new History(dir, false, { raw: 7 * DAY, hourly: 30 * DAY, daily: 730 * DAY, runs: DAY });
    try {
      long.record([{ hostId, metric: 'cpu', ts: base + 5 * MINUTE, value: 25 }], [], []);
      long.maintain(base + DAY + HOUR, '2024-01-01');
      expect(hour(long)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
      // Hours newer than anything pruned still roll up from their minutes as before.
      long.record([{ hostId, metric: 'cpu', ts: base + DAY + HOUR + MINUTE, value: 30 }], [], []);
      long.maintain(base + DAY + 2 * HOUR, '2024-01-01');
      expect(long.buckets(hostId, 'cpu', 'hourly', HOUR, base + DAY + HOUR, base + DAY + HOUR)).toEqual([
        { ts: base + DAY + HOUR, value: 30, min: 30, max: 30 },
      ]);
    } finally {
      long.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('samples recorded before a crash are rolled up before a shorter retention prunes them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  const now = base + 12 * DAY;
  const short = { raw: 2 * HOUR, hourly: 7 * DAY, daily: 730 * DAY, runs: DAY };
  const day = (history: History) => history.buckets(hostId, 'cpu', 'daily', DAY, base, base + HOUR);
  try {
    const long = new History(dir, false, { ...short, hourly: 30 * DAY });
    try {
      long.record([], [{ hostId, metric: 'cpu', ts: base, value: 10 }], []);
      long.maintain(now, '2024-01-01');
      expect(day(long)).toEqual([{ ts: base, value: 10, min: 10, max: 10 }]);
      // The next import brings the day's second hour, then Keepwatch stops before maintenance runs.
      long.record([], [{ hostId, metric: 'cpu', ts: base + HOUR, value: 90 }], []);
    } finally {
      long.close();
    }
    // Restarted with a shorter hourly window: the day's hours fall outside it, but are rolled up before they go.
    const restarted = new History(dir, false, short);
    try {
      restarted.maintain(now + HOUR, '2024-01-01');
      expect(day(restarted)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
      expect(restarted.buckets(hostId, 'cpu', 'hourly', HOUR, base, base + HOUR)).toEqual([]);
    } finally {
      restarted.close();
    }
    const again = new History(dir, false, short);
    try {
      again.maintain(now + 2 * HOUR, '2024-01-01');
      expect(day(again)).toEqual([{ ts: base, value: 50, min: 10, max: 90 }]);
    } finally {
      again.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('after raising hourly retention, a re-imported old hour does not hide the days it was rolled into', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  const now = base + 9 * DAY + HOUR;
  try {
    const short = new History(dir, false, { raw: 2 * HOUR, hourly: 7 * DAY, daily: 730 * DAY, runs: DAY });
    try {
      short.record(
        [
          { hostId, metric: 'cpu', ts: base, value: 10 },
          { hostId, metric: 'cpu', ts: base + HOUR, value: 90 },
          { hostId, metric: 'cpu', ts: base + DAY, value: 70 },
        ],
        [],
        [],
      );
      short.maintain(base + 9 * DAY, '2024-01-01');
    } finally {
      short.close();
    }
    const long = new History(dir, false, { raw: 2 * HOUR, hourly: 30 * DAY, daily: 730 * DAY, runs: DAY });
    try {
      // The first hour of the oldest day comes back with an import. The hourly tier still only covers 7 days.
      long.record([], [{ hostId, metric: 'cpu', ts: base, value: 25 }], []);
      long.maintain(now, '2024-01-01');
      const reach = long.reach([hostId], 'cpu', now);
      expect(reach.hourly).toBe(now - (base + 2 * DAY));
      expect(reach.daily).toBe(now - base);
      const plan = planRange(30 * DAY, reach);
      expect(plan.tier).toBe('daily');
      const start = bucket(now, plan.step) - (plan.count - 1) * plan.step;
      expect(long.buckets(hostId, 'cpu', plan.tier, plan.step, start, now)).toEqual([
        { ts: base, value: 50, min: 10, max: 90 },
        { ts: base + DAY, value: 70, min: 70, max: 70 },
      ]);
    } finally {
      long.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('an upgrade during the first hour and day counts both as complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  const hour = base + 5 * HOUR;
  try {
    // Keepwatch first ran a minute into this hour. An import already wrote the hour, and the minutes should win.
    oldDatabase(
      dir,
      `INSERT INTO metrics VALUES ('${hostId}', 'cpu', ${hour + MINUTE}, 10), ('${hostId}', 'cpu', ${hour + 2 * MINUTE}, 90);
       INSERT INTO metrics_hourly VALUES ('${hostId}', 'cpu', ${hour}, 25, 60);`,
    );
    const history = new History(dir);
    try {
      history.maintain(hour + HOUR, '2024-01-01');
      expect(history.buckets(hostId, 'cpu', 'hourly', HOUR, hour, hour)).toEqual([
        { ts: hour, value: 50, min: 10, max: 90 },
      ]);
      history.maintain(base + DAY, '2024-01-01');
      expect(history.buckets(hostId, 'cpu', 'daily', DAY, base, base)).toEqual([
        { ts: base, value: 50, min: 10, max: 90 },
      ]);
      // An hour the first import missed arrives later: the day is still whole in hours, so it is rebuilt.
      history.record([], [{ hostId, metric: 'cpu', ts: base + 8 * HOUR, value: 95 }], []);
      history.maintain(base + DAY + HOUR, '2024-01-01');
      const [day] = history.buckets(hostId, 'cpu', 'daily', DAY, base, base);
      expect(day).toMatchObject({ ts: base, min: 10, max: 95 });
      expect(day?.value).toBeCloseTo((50 * 2 + 95 * 60) / 62);
    } finally {
      history.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('an upgraded tier with no rows protects what the coarser tier already holds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  try {
    // Minutes and hours were all pruned long ago; only the rollups are left.
    oldDatabase(
      dir,
      `INSERT INTO metrics_hourly VALUES ('${hostId}', 'cpu', ${base + DAY}, 40, 60);
       INSERT INTO metrics_daily VALUES ('${hostId}', 'cpu', ${base}, 30, 1440);`,
    );
    const history = new History(dir);
    try {
      history.record(
        [{ hostId, metric: 'cpu', ts: base + DAY + 5 * MINUTE, value: 99 }],
        [{ hostId, metric: 'cpu', ts: base + 5 * HOUR, value: 99 }],
        [],
      );
      history.maintain(base + DAY + 2 * HOUR, '2024-01-01');
      expect(history.buckets(hostId, 'cpu', 'hourly', HOUR, base + DAY, base + DAY)).toEqual([
        { ts: base + DAY, value: 40, min: 40, max: 40 },
      ]);
      expect(history.buckets(hostId, 'cpu', 'daily', DAY, base, base)).toEqual([
        { ts: base, value: 30, min: 30, max: 30 },
      ]);
    } finally {
      history.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('refuses to open a database whose schema version matches but whose columns do not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  try {
    new History(dir).close();
    // Another build's migration 3 made different changes under the same version number.
    const other = new Database(join(dir, 'keepwatch.db'));
    other.exec(`
      CREATE TABLE metrics_hourly_old AS SELECT host_id, metric, ts, value, samples FROM metrics_hourly;
      DROP TABLE metrics_hourly;
      ALTER TABLE metrics_hourly_old RENAME TO metrics_hourly;
      DROP TABLE history_state;
    `);
    other.close();
    expect(() => new History(dir)).toThrow(
      /missing metrics_hourly\.min, metrics_hourly\.max, history_state\.id, history_state\.raw_from, history_state\.hourly_from/,
    );
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('collector state survives reopening the database and can be cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keepwatch-state-'));
  try {
    const first = new History(dir);
    expect(first.collectorState('tplink:rejected')).toBeUndefined();
    first.setCollectorState('tplink:rejected', 'marker');
    first.close();
    const reopened = new History(dir);
    expect(reopened.collectorState('tplink:rejected')).toBe('marker');
    reopened.setCollectorState('tplink:rejected', undefined);
    expect(reopened.collectorState('tplink:rejected')).toBeUndefined();
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrades a schema 2 database through every migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-history-test-'));
  try {
    oldDatabase(dir, `INSERT INTO metrics_hourly VALUES ('${hostId}', 'cpu', ${base}, 40, 60);`);
    const history = new History(dir);
    try {
      // 3: rollups keep min and max; an old row reads as its average.
      expect(history.buckets(hostId, 'cpu', 'hourly', HOUR, base, base)).toEqual([
        { ts: base, value: 40, min: 40, max: 40 },
      ]);
      // 4: collector state (the Deco collector's rejected-password marker).
      history.setCollectorState('tplink:rejected', 'marker');
      expect(history.collectorState('tplink:rejected')).toBe('marker');
      // 5: confirmed check changes.
      history.record([], [], [], [{ id: 'check:web', ts: base, up: false }]);
      expect(history.lastCheckStatus()).toEqual(new Map([['check:web', false]]));
      // 6: mutes and the host id pairs they follow.
      history.mute({ id: 'host:web-01', hostId: 'web-01', at: '2026-12-01T00:00:00.000Z' });
      expect(history.mutes(new Date('2026-12-02T00:00:00Z')).map(({ id }) => id)).toEqual(['host:web-01']);
      history.updateHostAliases([['beszel-1', 'pve:qemu:101']], []);
      expect(history.hostAliases()).toEqual([['beszel-1', 'pve:qemu:101']]);
    } finally {
      history.close();
    }
    const db = new Database(join(dir, 'keepwatch.db'), { readonly: true });
    try {
      expect(db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(6);
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(({ name }) => name);
      expect(tables).toEqual(
        expect.arrayContaining(['history_state', 'collector_state', 'check_status', 'mutes', 'host_aliases']),
      );
    } finally {
      db.close();
    }
    // Reopening passes the startup column check and runs no migration again.
    const reopened = new History(dir);
    try {
      expect(reopened.collectorState('tplink:rejected')).toBe('marker');
      expect(reopened.hostAliases()).toEqual([['beszel-1', 'pve:qemu:101']]);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});
