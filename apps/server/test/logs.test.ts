import { expect, test } from 'bun:test';
import type { LogLine } from '@keepwatch/shared';
import type { Fetch } from '../src/collectors/http';
import { levelOf, parseSyslogLine, proxmoxLogsCollector, zoned } from '../src/collectors/proxmox-logs';
import { parseConfig } from '../src/config';
import { LogStore } from '../src/store/logs';

const zone = 'Pacific/Auckland';
const node = 'pve:node:orbit';
const task = (n: number, status?: string, end?: number) => ({
  upid: `UPID:orbit:0000${n}:00000000:6750A000:vzdump:10${n}:observer@pve:`,
  type: 'vzdump',
  id: `10${n}`,
  starttime: 1_765_400_000,
  ...(status && end ? { status, endtime: end } : {}),
});
const tasks = [
  task(1, 'OK', 1_765_400_100),
  task(2, 'WARNINGS: 2', 1_765_400_200),
  task(3, 'job errors', 1_765_400_300),
  task(4),
];
const cron = 'Dec 11 12:03:00 orbit CRON[311]: pam_unix(cron:session): session opened for user invented';

function collector() {
  const { proxmox } = parseConfig(`
    collectors:
      proxmox:
        enabled: true
        url: https://orbit.example.test:8006/api2/json
        token_file: env:KEEPWATCH_FAKE_PVE_LOGS
        logs: true
  `).collectors;
  if (!proxmox.enabled) throw new Error('Invalid fixture config');
  process.env.KEEPWATCH_FAKE_PVE_LOGS = 'example@pve!observer=fixture-placeholder';
  const calls: string[] = [];
  const pages: Record<string, unknown[]> = {
    '/nodes': [
      { node: 'orbit', status: 'online' },
      { node: 'dusk', status: 'offline' },
    ],
    '/nodes/orbit/syslog?start=0&limit=500&since=2026-12-11 12:00:00': [
      { n: 1, t: 'Dec 11 12:00:05 orbit pvestatd[900]: status update time (5.1 seconds)' },
      { n: 2, t: 'Dec 11 12:01:00 orbit kernel: Out of memory: Killed process 4242 (invented)' },
      { n: 3, t: 'Dec 11 12:02:00 orbit smartd[700]: Device: /dev/sdz, warning temperature 58 Celsius' },
      { n: 4, t: cron },
      { n: 5, t: cron },
      { n: 6, t: '-- No entries --' },
    ],
    '/nodes/orbit/syslog?start=0&limit=500&since=2026-12-11 12:03:00': [
      { n: 1, t: cron },
      { n: 2, t: cron },
      { n: 3, t: 'Dec 11 12:04:30 orbit pveproxy[1200]: worker 1201 finished' },
    ],
    '/nodes/orbit/tasks?limit=50': tasks,
  };
  const fetcher: Fetch = async (target, options) => {
    expect(options?.method).toBe('GET');
    expect(new Headers(options?.headers).get('Authorization')).toBe(
      'PVEAPIToken=example@pve!observer=fixture-placeholder',
    );
    const url = new URL(target);
    expect(url.hostname).toBe('orbit.example.test');
    const path = decodeURIComponent(url.pathname.slice('/api2/json'.length) + url.search);
    calls.push(path);
    const data = pages[path];
    if (!data) throw new Error(`Unexpected mock GET ${path}`);
    return Response.json({ data });
  };
  return { calls, collector: proxmoxLogsCollector(proxmox, zone, fetcher) };
}

const run = (c: ReturnType<typeof collector>['collector'], now: Date) =>
  c.run({ now, signal: new AbortController().signal, hosts: () => [], apps: () => [] });

test('maps node syslog and finished tasks to log lines and reads syslog incrementally', async () => {
  const { calls, collector: logs } = collector();
  const first = await run(logs, new Date('2026-12-11T00:00:00Z'));
  expect(calls).toEqual([
    '/nodes',
    '/nodes/orbit/syslog?start=0&limit=500&since=2026-12-11 12:00:00',
    '/nodes/orbit/tasks?limit=50',
  ]);
  const lines = first.logs ?? [];
  const expected: Omit<LogLine, 'id'>[] = [
    {
      time: '2026-12-11T12:00:05+13:00',
      hostId: node,
      source: 'pvestatd',
      level: 'info',
      message: 'status update time (5.1 seconds)',
    },
    {
      time: '2026-12-11T12:01:00+13:00',
      hostId: node,
      source: 'kernel',
      level: 'error',
      message: 'Out of memory: Killed process 4242 (invented)',
    },
    {
      time: '2026-12-11T12:02:00+13:00',
      hostId: node,
      source: 'smartd',
      level: 'warn',
      message: 'Device: /dev/sdz, warning temperature 58 Celsius',
    },
    ...[1, 2].map(() => ({
      time: '2026-12-11T12:03:00+13:00',
      hostId: node,
      source: 'CRON',
      level: 'info' as const,
      message: 'pam_unix(cron:session): session opened for user invented',
    })),
    ...(
      [
        ['101', 'OK', 'info', '2025-12-11T09:55:00+13:00'],
        ['102', 'WARNINGS: 2', 'warn', '2025-12-11T09:56:40+13:00'],
        ['103', 'job errors', 'error', '2025-12-11T09:58:20+13:00'],
      ] as const
    ).map(([id, status, level, time]) => ({
      time,
      hostId: node,
      source: 'pve-tasks',
      level,
      message: `Task vzdump ${id} finished: ${status}`,
    })),
  ];
  expect(lines.map(({ id: _, ...line }) => line)).toEqual(expected);
  expect(new Set(lines.map(({ id }) => id)).size).toBe(lines.length);

  calls.length = 0;
  const second = await run(logs, new Date('2026-12-11T00:01:00Z'));
  expect(calls[1]).toBe('/nodes/orbit/syslog?start=0&limit=500&since=2026-12-11 12:03:00');
  const again = second.logs ?? [];
  // The cursor second is reread with the same ids; tasks already sent are not repeated.
  expect(again.slice(0, 2).map(({ id }) => id)).toEqual(lines.slice(3, 5).map(({ id }) => id));
  expect(again.map(({ message }) => message)).toEqual([
    'pam_unix(cron:session): session opened for user invented',
    'pam_unix(cron:session): session opened for user invented',
    'worker 1201 finished',
  ]);

  const store = new LogStore('', true);
  try {
    store.add(lines, Date.parse('2026-12-11T00:00:00Z'));
    store.add(again, Date.parse('2026-12-11T00:01:00Z'));
    expect(store.query({}, Date.parse('2026-12-11T00:01:00Z')).lines).toHaveLength(6);
  } finally {
    store.close();
  }
});

test('parses syslog times in the lab zone and infers the year', () => {
  const newYear = new Date('2026-12-31T11:30:00Z'); // 1 Jan 2027 00:30 in Auckland
  expect(parseSyslogLine('Dec 31 23:59:00 orbit systemd[1]: Started invented.service.', newYear, zone)).toEqual({
    ms: Date.parse('2026-12-31T10:59:00Z'),
    source: 'systemd',
    message: 'Started invented.service.',
  });
  expect(parseSyslogLine('2026-07-01T08:00:00+1200 orbit pvedaemon[42]: starting task', newYear, zone)?.ms).toBe(
    Date.parse('2026-06-30T20:00:00Z'),
  );
  expect(parseSyslogLine('-- Boot 0123 --', newYear, zone)).toBeUndefined();
  expect(zoned(Date.parse('2026-07-01T00:00:00Z'), zone)).toEqual({
    iso: '2026-07-01T12:00:00+12:00',
    journal: '2026-07-01 12:00:00',
  });
  expect(levelOf('backup job failed')).toBe('error');
  expect(levelOf('WARNING: low space')).toBe('warn');
  expect(levelOf('interface up')).toBe('info');
});

test('log store dedupes by id, filters, pages, caps and buckets by level', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const line = (id: string, minutesAgo: number, level: LogLine['level'], message: string, hostId = 'a'): LogLine => ({
    id,
    time: new Date(now - minutesAgo * 60_000).toISOString(),
    hostId,
    source: 'invented',
    level,
    message,
  });
  const store = new LogStore('', true, 5, 1);
  try {
    store.add(
      [
        line('1', 10, 'info', 'hello 100% done'),
        line('2', 20, 'warn', 'disk warm', 'b'),
        line('3', 40, 'error', 'job failed'),
        line('4', 40, 'info', 'same time'),
        line('old', 2 * 24 * 60, 'error', 'too old'),
        { ...line('bad', 1, 'info', 'x'), time: 'not a time' },
      ],
      now,
    );
    store.add([line('1', 10, 'error', 'replayed')], now);
    const all = store.query({}, now);
    expect(all.lines.map(({ id }) => id)).toEqual(['1', '2', '4', '3']);
    expect(all.lines[0]?.message).toBe('hello 100% done');
    expect(all.more).toBe(false);
    expect(store.query({ level: 'warn' }, now).lines.map(({ id }) => id)).toEqual(['2', '3']);
    expect(store.query({ host: 'b' }, now).lines.map(({ id }) => id)).toEqual(['2']);
    expect(store.query({ q: '100%' }, now).lines.map(({ id }) => id)).toEqual(['1']);
    expect(store.query({ q: '_' }, now).lines).toEqual([]);
    const page = store.query({ limit: 2 }, now);
    expect(page.more).toBe(true);
    expect(store.query({ before: page.lines[1]?.time }, now).lines.map(({ id }) => id)).toEqual(['4', '3']);
    expect(store.query({ before: new Date(now - 15 * 60_000).toISOString() }, now).lines).toHaveLength(3);

    const { histogram } = store.query({}, now);
    expect(histogram.stepSeconds).toBe(1800);
    expect(histogram.buckets).toHaveLength(48);
    expect(histogram.buckets.at(-1)).toEqual({ info: 1, warn: 1, error: 0 });
    expect(histogram.buckets.at(-2)).toEqual({ info: 1, warn: 0, error: 1 });

    store.add(
      ['5', '6', '7'].map((id, i) => line(id, i, 'info', 'newer')),
      now,
    );
    expect(store.query({}, now).lines.map(({ id }) => id)).toEqual(['5', '6', '7', '1', '2']);
  } finally {
    store.close();
  }
});

test('log store prunes old lines without new ones arriving', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const store = new LogStore('', true, 50_000, 1);
  try {
    store.add(
      [{ id: '1', time: new Date(now).toISOString(), hostId: 'a', source: 'invented', level: 'info', message: 'hi' }],
      now,
    );
    store.prune(now + 12 * 3_600_000);
    expect(store.query({}, now).lines).toHaveLength(1);
    store.prune(now + 25 * 3_600_000);
    expect(store.query({}, now).lines).toHaveLength(0);
  } finally {
    store.close();
  }
});
