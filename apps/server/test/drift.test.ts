import { describe, expect, test } from 'bun:test';
import type { BackupItem, HostDetail, Series } from '@keepwatch/shared';
import { type DriftInput, driftFindings, drifts, robustTrend, scheduleSeconds } from '../src/rules-drift';
import { DAY, HOUR, MINUTE } from '../src/time';

const NOW = new Date('2026-03-15T12:00:00Z');
const daily = (values: (number | null)[]): Series => ({ stepSeconds: DAY, values });
const empty = (step: number, count: number): Series => ({ stepSeconds: step, values: Array(count).fill(null) });

/** Deterministic pseudo-random noise in [-1, 1]. */
function noise(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return (state / 2147483648) * 2 - 1;
  };
}

const host = (patch: Partial<HostDetail> = {}): HostDetail => ({
  id: 'box',
  name: 'testbox',
  kind: 'vm',
  status: 'ok',
  disk: { used: 80, total: 100 },
  ...patch,
});

/** Builds an input whose series reader serves the given metric → series map (padded/trimmed to the requested count). */
function input(series: Record<string, Series>, patch: Partial<DriftInput> = {}): DriftInput {
  return {
    now: NOW,
    hosts: [host()],
    series: (id, metric, step, count) => {
      const found = series[`${id}/${metric}`];
      if (!found) return empty(step, count);
      const values = found.values.slice(-count);
      return { stepSeconds: step, values: [...Array(count - values.length).fill(null), ...values] };
    },
    ...patch,
  };
}

const diskFindings = (values: (number | null)[], hosts?: HostDetail[]) =>
  driftFindings(input({ 'box/diskPct': daily(values) }, hosts ? { hosts } : {}));

describe('disk filling', () => {
  test('steady rise gives a time-to-full finding with evidence', () => {
    const values = Array.from({ length: 15 }, (_, i) => 50 + i * 2);
    const [finding, ...rest] = diskFindings(values);
    expect(rest).toEqual([]);
    expect(finding?.id).toBe('box:drift:disk');
    expect(finding?.severity).toBe('warn');
    expect(finding?.title).toBe('testbox disk full in ~9 days');
    expect(finding?.title.split(' ').length).toBeLessThanOrEqual(6);
    expect(finding?.basedOn).toEqual(['Used 78.0%', '+2.00% per day over 14 days', '95% in ~9 days']);
  });

  test('crit when the disk fills within 3 days', () => {
    const values = Array.from({ length: 10 }, (_, i) => 70 + i * 2.5);
    expect(diskFindings(values)[0]?.severity).toBe('crit');
  });

  test('noisy rise still fits robustly and one spike does not swing it', () => {
    const jitter = noise(7);
    const values = Array.from({ length: 15 }, (_, i) => 60 + i * 2 + jitter() * 0.8);
    values[5] = 99;
    const trend = drifts(input({ 'box/diskPct': daily(values) }))[0];
    expect(trend?.slopePerDay).toBeGreaterThan(1.7);
    expect(trend?.slopePerDay).toBeLessThan(2.3);
    expect(diskFindings(values).map(({ id }) => id)).toEqual(['box:drift:disk']);
  });

  test('flat series: no finding', () => {
    expect(diskFindings(Array(15).fill(80))).toEqual([]);
  });

  test('noisy flat series: no finding', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const jitter = noise(seed);
      expect(diskFindings(Array.from({ length: 15 }, () => 80 + jitter() * 6))).toEqual([]);
    }
  });

  test('step change (a big copy, then flat): no finding', () => {
    expect(diskFindings([...Array(7).fill(60), ...Array(8).fill(85)])).toEqual([]);
  });

  test('too few points: no finding', () => {
    expect(diskFindings([null, null, null, null, null, 80, 84, 88, 92])).toEqual([]);
  });

  test('slow rise beyond 30 days: no finding but still listed as a drift', () => {
    const values = Array.from({ length: 15 }, (_, i) => 50 + i * 0.5);
    expect(diskFindings(values)).toEqual([]);
    const [trend] = drifts(input({ 'box/diskPct': daily(values) }));
    expect(trend?.steady).toBe(true);
    expect(trend?.etaDays).toBeCloseTo(76);
  });

  test('falling usage: no finding', () => {
    expect(diskFindings(Array.from({ length: 15 }, (_, i) => 90 - i))).toEqual([]);
  });

  test('down hosts are skipped', () => {
    const values = Array.from({ length: 15 }, (_, i) => 60 + i * 2);
    expect(diskFindings(values, [host({ status: 'down' })])).toEqual([]);
  });

  test('volumes and pools use their own metrics', () => {
    const values = daily(Array.from({ length: 15 }, (_, i) => 50 + i * 2));
    const findings = driftFindings(
      input(
        { 'box/volumePct:v1': values, 'box/poolPct:p1': values },
        {
          hosts: [
            host({
              disk: undefined,
              volumes: [{ id: 'v1', name: 'Volume 1', redundancy: true, usage: { used: 1, total: 2 }, status: 'ok' }],
              pools: [{ id: 'p1', name: 'tank', type: 'zfs', usage: { used: 1, total: 2 }, status: 'ok' }],
            }),
          ],
        },
      ),
    );
    expect(findings.map(({ id, title }) => [id, title])).toEqual([
      ['box:drift:volume:v1', 'Volume 1 full in ~9 days'],
      ['box:drift:pool:p1', 'testbox tank full in ~9 days'],
    ]);
  });
});

describe('memory creep', () => {
  test('steady weekly rise is flagged', () => {
    const values = Array.from({ length: 8 }, (_, i) => 40 + i * 2);
    const findings = driftFindings(
      input({ 'box/memoryPct': daily(values) }, { hosts: [host({ memory: { used: 1, total: 2 } })] }),
    );
    expect(findings.map(({ id, title, severity }) => [id, title, severity])).toEqual([
      ['box:drift:memory', 'testbox memory creeping up', 'warn'],
    ]);
  });

  test('noisy, flat or stepped memory is not', () => {
    const jitter = noise(3);
    for (const values of [
      Array.from({ length: 8 }, () => 55 + jitter() * 8),
      Array(8).fill(55),
      [...Array(4).fill(40), ...Array(4).fill(60)],
      Array.from({ length: 8 }, (_, i) => 40 + i * 0.3),
    ]) {
      const hosts = [host({ memory: { used: 1, total: 2 } })];
      expect(driftFindings(input({ 'box/memoryPct': daily(values) }, { hosts }))).toEqual([]);
    }
  });
});

describe('event drifts', () => {
  test('cert expiry under 21 days, crit under 3', () => {
    const findings = driftFindings(
      input(
        {},
        {
          checks: [
            { id: 'a', name: 'site-a', certDays: 30 },
            { id: 'b', name: 'site-b', certDays: 12.6 },
            { id: 'c', name: 'site-c', certDays: 1 },
            { id: 'd', name: 'site-d', certDays: -2 },
            { id: 'e', name: 'site-e' },
          ],
        },
      ),
    );
    expect(findings.map(({ id, title, severity }) => [id, title, severity])).toEqual([
      ['check:b:cert', 'site-b cert expires in 12 days', 'warn'],
      ['check:c:cert', 'site-c cert expires in 1 day', 'crit'],
      ['check:d:cert', 'site-d cert expired', 'crit'],
    ]);
  });

  test('check flapping needs 3 or more confirmed changes in 24 h', () => {
    const run = (flips?: number) =>
      driftFindings(input({}, { hosts: [], checks: [{ id: 'chk', name: 'site', flips }] }));
    expect(run(2)).toEqual([]);
    expect(run()).toEqual([]);
    expect(run(3).map(({ id, basedOn }) => [id, basedOn[1]])).toEqual([
      ['check:chk:flapping', '3 up/down changes in 24 h'],
    ]);
  });

  test('backup older than twice its schedule', () => {
    const backup = (id: string, lastGood?: string): BackupItem => ({
      id,
      name: id,
      group: 'VMs',
      localCopies: [],
      cloud: false,
      status: 'ok',
      nights: '',
      lastGood,
    });
    const findings = driftFindings(
      input(
        {},
        {
          hosts: [],
          backups: [
            backup('fresh', '2026-03-14T02:00:00Z'),
            backup('late', '2026-03-12T02:00:00Z'),
            backup('lost', '2026-03-05T02:00:00Z'),
            backup('weekly', '2026-03-05T02:00:00Z'),
            backup('unscheduled', '2026-01-01T02:00:00Z'),
            backup('never'),
          ],
          backupEvery: { fresh: DAY, late: DAY, lost: DAY, weekly: 7 * DAY, never: DAY },
        },
      ),
    );
    expect(findings.map(({ id, title, severity }) => [id, title, severity])).toEqual([
      ['backup:late:stale', 'late backup 3 days old', 'warn'],
      ['backup:lost:stale', 'lost backup 10 days old', 'crit'],
    ]);
    expect(findings[0]?.basedOn).toEqual(['late', 'Last good 2026-03-12', 'Expected every 1 day']);
  });

  test('bad sectors rising on non-NAS hosts', () => {
    const disks = [
      { id: 'sda', status: 'ok' as const, badSectors: 4 },
      { id: 'sdb', status: 'ok' as const, badSectors: 2 },
      { id: 'sdc', status: 'ok' as const, badSectors: 9 },
    ];
    const findings = driftFindings(
      input(
        {
          'box/badSectors:sda': daily([null, 0, 0, 1, 2, 4, 4, 4]),
          'box/badSectors:sdb': daily([2, 2, 2, 2, 2, 2, 2, 2]),
        },
        { hosts: [host({ disks }), host({ id: 'nas', kind: 'nas', disks })] },
      ),
    );
    expect(findings.map(({ id, basedOn }) => [id, basedOn[1]])).toEqual([
      ['box:bad-sectors:sda', 'sda bad sectors 0 → 4 this week'],
    ]);
  });

  test('host restarts from uptime resets or a fresh boot', () => {
    const minutes = (24 * HOUR) / MINUTE;
    const uptime = (resetsAt: number[]) => {
      let value = 5 * DAY;
      return {
        stepSeconds: MINUTE,
        values: Array.from({ length: minutes }, (_, i) => {
          value = resetsAt.includes(i) ? 30 : value + MINUTE;
          return i % 7 === 0 ? null : value;
        }),
      };
    };
    const run = (hosts: HostDetail[], series: Record<string, Series> = {}) =>
      driftFindings(input(series, { hosts })).map(({ id, title, severity }) => [id, title, severity]);
    expect(run([host({ uptimeSeconds: 6 * DAY })], { 'box/uptime': uptime([]) })).toEqual([]);
    expect(run([host({ uptimeSeconds: 3 * HOUR })])).toEqual([['box:restarted', 'testbox restarted', 'info']]);
    expect(run([host({ uptimeSeconds: 2 * HOUR })], { 'box/uptime': uptime([300, 900, 1300]) })).toEqual([
      ['box:restarted', 'testbox restarted 3 times', 'warn'],
    ]);
    expect(run([host({ status: 'down', uptimeSeconds: 10 })])).toEqual([]);
  });
});

describe('helpers', () => {
  test('robust trend skips gaps and uses sample positions', () => {
    const trend = robustTrend(daily([79, null, 81, 82, 83, null, 85, null, 87]));
    expect(trend?.slope).toBeCloseTo(1);
    expect(trend?.points.length).toBe(6);
    expect(robustTrend(daily([null, 5, null]))).toBeUndefined();
  });

  test('schedule spacing for common Proxmox calendar specs', () => {
    expect(scheduleSeconds('daily')).toBe(DAY);
    expect(scheduleSeconds('02:00')).toBe(DAY);
    expect(scheduleSeconds('*-*-* 02:00:00')).toBe(DAY);
    expect(scheduleSeconds('sat 03:00')).toBe(7 * DAY);
    expect(scheduleSeconds('mon..fri 21:00')).toBe(3 * DAY);
    expect(scheduleSeconds('mon,wed,fri 21:00')).toBe(3 * DAY);
    expect(scheduleSeconds('fri..mon 01:00')).toBe(4 * DAY);
    expect(scheduleSeconds('weekly')).toBe(7 * DAY);
    expect(scheduleSeconds('*/2:00')).toBeUndefined();
    expect(scheduleSeconds('mon *-*-1 02:00')).toBeUndefined();
    expect(scheduleSeconds('someday 02:00')).toBeUndefined();
  });
});
