import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  boundMetrics,
  cpuPct,
  dfArgv,
  linuxMetrics,
  parseCpuTimes,
  parseDf,
  parseLoadavg,
  parseMeminfo,
  parseMounts,
  parseStat,
  parseUptime,
  pickFilesystems,
  procFiles,
  readCapped,
  readProc,
  statArgv,
} from '../src/metrics';
import { commandRunner, type Run } from '../src/run';
import {
  dfOut,
  fakeRead,
  fakeRun,
  fullOutputs,
  meminfoOut,
  mountsOut,
  overlayMountsOut,
  overlayStatOut,
  procOut,
  statAfter,
  statBefore,
  statOut,
} from './fakes';

test('cpu: busy share between two /proc/stat samples, iowait counts as idle', () => {
  const before = parseCpuTimes(statBefore);
  const after = parseCpuTimes(statAfter);
  expect(before).toEqual({ busy: 1500, total: 10000, cpus: 2 });
  expect(before && after && cpuPct(before, after)).toBe(40);
  expect(after && before && cpuPct(after, before)).toBeUndefined();
  expect(parseCpuTimes('intr 1 2 3')).toBeUndefined();
});

test('memory, load and uptime', () => {
  expect(parseMeminfo(meminfoOut)).toEqual({ used: 2_000_000 * 1024, total: 8_000_000 * 1024 });
  // Old kernels without MemAvailable: free + buffers + cache.
  expect(parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 250 kB\n')).toEqual({
    used: 600 * 1024,
    total: 1000 * 1024,
  });
  expect(parseMeminfo('')).toBeUndefined();
  expect(parseLoadavg('0.52 0.48 0.40 1/512 12345')).toEqual([0.52, 0.48, 0.4]);
  expect(parseLoadavg('garbage')).toBeUndefined();
  expect(parseUptime('123456.78 234567.89')).toBe(123456);
  expect(parseUptime('')).toBeUndefined();
});

test('file systems: local disk mounts only, one per device, df on those mounts only', () => {
  const entries = parseMounts(mountsOut);
  expect(statArgv(entries.map((m) => m.mount))).toEqual([
    'stat',
    '-c',
    '%F %n',
    '--',
    '/',
    '/boot/efi',
    '/srv/media library',
    '/var/lib/docker/bind',
  ]);
  const mounts = pickFilesystems(entries, parseStat(statOut));
  expect(mounts).toEqual([
    { mount: '/', type: 'ext4' },
    { mount: '/boot/efi', type: 'vfat' },
    { mount: '/srv/media library', type: 'xfs' },
  ]);
  expect(dfArgv(mounts.map((m) => m.mount))).toEqual(['df', '-P', '-k', '--', '/', '/boot/efi', '/srv/media library']);
  expect(parseDf(dfOut, mounts)).toEqual([
    { mount: '/', type: 'ext4', used: 45_000_000 * 1024, total: 58_126_208 * 1024 },
    { mount: '/boot/efi', type: 'vfat', used: 6220 * 1024, total: 523_248 * 1024 },
    { mount: '/srv/media library', type: 'xfs', used: 1_600_000_000 * 1024, total: 1_952_560_688 * 1024 },
  ]);
  // A mount that wasn't asked for is ignored.
  expect(parseDf('tmpfs 100 10 90 10% /run', mounts)).toEqual([]);
});

test('the reader samples CPU twice on the first call, then compares with the previous report', async () => {
  const reads: string[] = [];
  const waits: number[] = [];
  const stats = [statBefore, statAfter, statAfter.replace('cpu  1300 0 600 8500', 'cpu  1300 0 600 9500')];
  const read = fakeRead({ ...procOut, '/proc/stat': stats }, reads);
  const metrics = linuxMetrics(fakeRun(fullOutputs), read, async (ms) => waits.push(ms), 1000);
  expect(await metrics()).toEqual({
    cpuPct: 40,
    cpus: 2,
    memory: { used: 2_000_000 * 1024, total: 8_000_000 * 1024 },
    load: [0.52, 0.48, 0.4],
    uptimeSeconds: 123456,
    filesystems: [
      { mount: '/', type: 'ext4', used: 45_000_000 * 1024, total: 58_126_208 * 1024 },
      { mount: '/boot/efi', type: 'vfat', used: 6220 * 1024, total: 523_248 * 1024 },
      { mount: '/srv/media library', type: 'xfs', used: 1_600_000_000 * 1024, total: 1_952_560_688 * 1024 },
    ],
  });
  expect(waits).toEqual([1000]);
  expect(await metrics()).toMatchObject({ cpuPct: 0 });
  expect(waits).toEqual([1000]);
  expect([...new Set(reads)].sort()).toEqual([...procFiles].sort());
});

test('no /proc and no df: a short reason; df missing still sends the rest', async () => {
  expect(await linuxMetrics(fakeRun({}), fakeRead({}), async () => {})()).toBe('unreadable /proc');
  const partial = await linuxMetrics(fakeRun({}), fakeRead(procOut), async () => {}, 1000)();
  expect(partial).toMatchObject({ cpuPct: 40, uptimeSeconds: 123456 });
  expect(typeof partial !== 'string' && partial.filesystems).toBeUndefined();
});

test('readProc refuses any file outside its list', async () => {
  expect(await readProc('/etc/shadow')).toBeUndefined();
  expect(await readProc('/proc/self/environ')).toBeUndefined();
});

test('in a container: file bind mounts are not file systems, so the host disk behind /etc/hosts is left out', () => {
  // overlay root, then /etc/resolv.conf, /etc/hostname and /etc/hosts bound from the host's /dev/sda1.
  expect(pickFilesystems(parseMounts(overlayMountsOut), parseStat(overlayStatOut))).toEqual([
    { mount: '/srv/app', type: 'ext4' },
    { mount: '/data', type: 'xfs' },
  ]);
  // A path stat couldn't read (it printed nothing for it) is left out too.
  expect(pickFilesystems(parseMounts(overlayMountsOut), parseStat('directory /data\n'))).toEqual([
    { mount: '/data', type: 'xfs' },
  ]);
});

test('a mount whose inspection never completes: the report still goes out, without file systems', async () => {
  // A stalled FUSE or NFS mount: stat never returns. The real runner gives up on its deadline.
  const script = 'trap "" TERM; sleep 30';
  const runner = commandRunner(100, 1024, (command) => (command === 'stat' ? '/bin/sh' : undefined));
  const calls: string[][] = [];
  const hung: Run = (argv) => {
    calls.push(argv);
    return argv[0] === 'stat' ? runner(['stat', '-c', script]) : fakeRun(fullOutputs)(argv);
  };
  const started = Date.now();
  const metrics = await linuxMetrics(hung, fakeRead(procOut), async () => {}, 1000)();
  expect(Date.now() - started).toBeLessThan(5000);
  expect(metrics).toMatchObject({ cpuPct: 40, uptimeSeconds: 123456 });
  expect(typeof metrics !== 'string' && metrics.filesystems).toBeUndefined();
  // df is never run on a mount that couldn't be inspected.
  expect(calls.map((argv) => argv[0])).toEqual(['stat']);
}, 10_000);

test('df: a full disk with negative available space and over 100% still shows, as full', () => {
  const mounts = [{ mount: '/', type: 'ext4' }];
  const full = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda2 1000 1020 -70 107% /\n';
  expect(parseDf(full, mounts)).toEqual([{ mount: '/', type: 'ext4', used: 1020 * 1024, total: 1020 * 1024 }]);
});

test('measurements outside the server bounds are left out, the rest is kept', () => {
  const mounts = [
    { mount: '/', type: 'ext4' },
    { mount: '/huge', type: 'xfs' },
  ];
  const huge = '/dev/sda2 1000 400 600 40% /\n/dev/sdb1 99999999999999999999 99999999999999999 1 100% /huge\n';
  expect(parseDf(huge, mounts)).toEqual([{ mount: '/', type: 'ext4', used: 400 * 1024, total: 1000 * 1024 }]);
  expect(
    boundMetrics({
      cpuPct: 40,
      cpus: 5000,
      memory: { used: 1, total: 2 ** 60 },
      load: [1, 2, 2_000_000],
      uptimeSeconds: 10,
      filesystems: [{ mount: '/', type: 'ext4', used: -1, total: 10 }],
    }),
  ).toEqual({ cpuPct: 40, uptimeSeconds: 10 });
  expect(boundMetrics({ cpus: 0 })).toBeUndefined();
});

test('a capped read stops at the limit and drops the incomplete last line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-proc-'));
  try {
    // An oversized mounts file: well over the 1 MB cap.
    const line = (i: number) => `/dev/sd${i} /srv/disk-${i} ext4 rw,relatime 0 0\n`;
    const file = join(dir, 'mounts');
    writeFileSync(file, Array.from({ length: 40_000 }, (_, i) => line(i)).join(''));
    const text = await readCapped(file);
    expect(text?.length).toBeLessThanOrEqual(1024 * 1024);
    expect(text?.length).toBeGreaterThan(1000 * 1024);
    expect(text?.endsWith('0 0\n')).toBe(true);
    expect(
      text
        ?.split('\n')
        .filter(Boolean)
        .every((l) => /^\/dev\/sd\d+ \/srv\/disk-\d+ ext4 rw,relatime 0 0$/.test(l)),
    ).toBe(true);
    const small = join(dir, 'loadavg');
    writeFileSync(small, '0.52 0.48 0.40 1/512 12345');
    expect(await readCapped(small)).toBe('0.52 0.48 0.40 1/512 12345');
    expect(await readCapped(small, 10)).toBe('');
    expect(await readCapped(join(dir, 'missing'))).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
