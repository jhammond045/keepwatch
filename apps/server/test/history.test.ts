import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { History } from '../src/store/db';
import { DAY, HOUR, MINUTE } from '../src/time';

const base = 20_000 * DAY;
const hostId = 'invented-node';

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
      INSERT INTO metrics_hourly VALUES ('${hostId}', 'cpu', ${base}, 40, 60);
      PRAGMA user_version = 2;
    `);
    old.close();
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
