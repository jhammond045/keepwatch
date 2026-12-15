import { expect, test } from 'bun:test';
import {
  cpuPct,
  dfArgv,
  linuxMetrics,
  parseCpuTimes,
  parseDf,
  parseLoadavg,
  parseMeminfo,
  parseMounts,
  parseUptime,
  procFiles,
  readProc,
} from '../src/metrics';
import { dfOut, fakeRead, fakeRun, fullOutputs, meminfoOut, mountsOut, procOut, statAfter, statBefore } from './fakes';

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
  const mounts = parseMounts(mountsOut);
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
  const metrics = linuxMetrics(fakeRun(fullOutputs), read, async (ms) => waits.push(ms));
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
  const partial = await linuxMetrics(fakeRun({}), fakeRead(procOut), async () => {})();
  expect(partial).toMatchObject({ cpuPct: 40, uptimeSeconds: 123456 });
  expect(typeof partial !== 'string' && partial.filesystems).toBeUndefined();
});

test('readProc refuses any file outside its list', async () => {
  expect(await readProc('/etc/shadow')).toBeUndefined();
  expect(await readProc('/proc/self/environ')).toBeUndefined();
});
