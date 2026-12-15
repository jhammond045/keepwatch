import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
