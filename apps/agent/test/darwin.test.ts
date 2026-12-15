import { expect, test } from 'bun:test';
import { collect } from '../src/collect';
import {
  darwinFirewall,
  logArgv,
  lsofPeers,
  parseAlf,
  parseDiskInfo,
  parseDiskList,
  parseLsofListening,
  parsePfRules,
  parseUnifiedLog,
} from '../src/darwin';
import { cpuTimesFromOs, darwinMetrics, parseDarwinMounts, parseDf, parseSysctl, parseVmStat } from '../src/metrics';
import { resolveTool } from '../src/run';
import { addPeers } from '../src/sources';
import {
  darwinDfOut,
  darwinMountOut,
  darwinOutputs,
  disk0Out,
  disk4Out,
  disk5Out,
  diskListOut,
  fakeRun,
  lsofEstablishedOut,
  lsofListeningOut,
  osCpuSamples,
  pfRulesOut,
  sysctlOut,
  unifiedLogOut,
  vmStatOut,
} from './fakes';

const now = new Date('2026-10-15T11:00:00Z');
const options = { hostId: 'mac-01', intervalSeconds: 60, since: new Date('2026-10-15T10:59:00Z'), now };

test('lsof: listeners per protocol, port and process; connected UDP and *:* skipped; peers from established', () => {
  const listening = parseLsofListening(lsofListeningOut);
  expect(listening).toEqual([
    { protocol: 'tcp', port: 22, process: 'sshd', loopback: false },
    { protocol: 'tcp', port: 631, process: 'printerhelper', loopback: true },
    { protocol: 'udp', port: 5353, process: 'mDNSResponder', loopback: false },
    { protocol: 'tcp', port: 6379, process: 'cachesvc', loopback: true },
    { protocol: 'tcp', port: 9443, process: 'panel', loopback: false },
  ]);
  const withPeers = addPeers(listening, lsofPeers(lsofEstablishedOut));
  expect(withPeers.find((l) => l.port === 22)?.peers).toEqual(['192.0.2.10']);
  expect(withPeers.find((l) => l.port === 9443)?.peers).toEqual(['192.0.2.11']);
});

test('pf: pass and block rules from the main ruleset, labels dropped; ALF state as one inbound rule', () => {
  const rules = parsePfRules(pfRulesOut);
  expect(rules).toEqual([
    { chain: 'pf', direction: 'in', action: 'allow', from: 'any', to: 'any', port: 'any', note: 'on lo0' },
    { chain: 'pf', direction: 'in', action: 'deny', from: 'any', to: 'any', port: '23/tcp', note: undefined },
    { chain: 'pf', direction: 'in', action: 'allow', from: '192.0.2.0/24', to: 'any', port: '22/tcp', note: undefined },
    {
      chain: 'pf',
      direction: 'in',
      action: 'allow',
      from: 'any',
      to: '!192.0.2.5',
      port: '6000,6001/udp',
      note: undefined,
    },
    {
      chain: 'pf',
      direction: 'out',
      action: 'deny',
      from: 'any',
      to: '198.51.100.0/24',
      port: '1000:2000/tcp',
      note: undefined,
    },
    { chain: 'pf', direction: 'out', action: 'allow', from: 'any', to: 'any', port: 'any', note: undefined },
  ]);
  expect(JSON.stringify(rules)).not.toContain('ssh from lan');

  expect(parseAlf('Firewall is disabled. (State = 0)')).toEqual([]);
  expect(
    parseAlf('Firewall is blocking all non-essential incoming connections. (State = 2)', 'stealth mode is on'),
  ).toEqual([
    {
      chain: 'alf',
      direction: 'in',
      action: 'deny',
      from: 'any',
      to: 'any',
      port: 'any',
      note: 'application firewall, block all · stealth',
    },
  ]);
  expect(parseAlf('something else')).toBeUndefined();
  expect(darwinFirewall(undefined, [])).toEqual({ backend: 'alf', rules: [] });
  expect(darwinFirewall(undefined, undefined)).toBeUndefined();
});

test('unified log: errors and faults only, masked, at most two minutes back', () => {
  const lines = parseUnifiedLog(unifiedLogOut);
  expect(lines.map((l) => [l.priority, l.unit, l.time, l.message])).toEqual([
    [2, 'com.example.sync', '2026-10-15T10:58:00.123Z', 'sync store corrupt'],
    [3, 'exampled', '2026-10-15T10:59:00.500Z', 'login failed: password=••• for user demo'],
  ]);
  expect(lines[0]?.id).toMatch(/^[0-9a-f]{32}$/);
  expect(parseUnifiedLog(unifiedLogOut)[0]?.id).toBe(lines[0]?.id);
  expect(logArgv(new Date(now.getTime() - 3600_000), now).slice(2, 4)).toEqual([
    '--start',
    `@${now.getTime() / 1000 - 120}`,
  ]);
  expect(logArgv(new Date(now.getTime() - 30_000), now)[3]).toBe(`@${now.getTime() / 1000 - 30}`);
});

test('diskutil: physical whole disks, SMART status, no virtual disks', () => {
  expect(parseDiskList(diskListOut)).toEqual(['disk0', 'disk4', 'disk5']);
  expect(parseDiskInfo(disk0Out)).toEqual({
    device: '/dev/disk0',
    model: 'Example SSD 1TB',
    sizeBytes: 1_000_555_581_440,
    passed: true,
  });
  expect(parseDiskInfo(disk4Out)).toMatchObject({ device: '/dev/disk4', passed: false, sizeBytes: 2_000_398_934_016 });
  expect(parseDiskInfo(disk5Out)).toBeUndefined();
});

test('macOS usage: sysctl, vm_stat, local mounts and APFS container use', () => {
  expect(parseSysctl(sysctlOut, Date.parse('2025-10-15T00:00:00Z'))).toEqual({
    cpus: 10,
    total: 34_359_738_368,
    load: [2.88, 3.07, 3.58],
    uptimeSeconds: 86_400,
  });
  // (434000 - 4000) anonymous + 190000 wired + 330000 compressor, 16 KB pages.
  expect(parseVmStat(vmStatOut)).toBe(950_000 * 16_384);
  expect(parseVmStat('')).toBeUndefined();
  const mounts = parseDarwinMounts(darwinMountOut);
  expect(mounts).toEqual([
    { mount: '/', type: 'apfs' },
    { mount: '/Volumes/Example Backup', type: 'apfs' },
    { mount: '/Volumes/CARD', type: 'msdos' },
  ]);
  expect(parseDf(darwinDfOut, mounts)).toEqual([
    { mount: '/', type: 'apfs', used: 540_000_000 * 1024, total: 970_000_000 * 1024 },
    {
      mount: '/Volumes/Example Backup',
      type: 'apfs',
      used: 900_000_000 * 1024,
      total: 1_953_314_816 * 1024,
    },
    { mount: '/Volumes/CARD', type: 'msdos', used: 2_000_000 * 1024, total: 31_154_688 * 1024 },
  ]);
  expect(cpuTimesFromOs(osCpuSamples[0] ?? [])).toEqual({ busy: 3000, total: 20000, cpus: 2 });
  expect(cpuTimesFromOs([])).toBeUndefined();
});

test('collect on macOS reads every source with macOS commands', async () => {
  const calls: string[][] = [];
  const run = fakeRun(darwinOutputs, calls);
  let sample = 0;
  const cpus = () => osCpuSamples[Math.min(sample++, 1)] ?? [];
  const metrics = darwinMetrics(
    run,
    cpus,
    async () => {},
    () => Date.parse('2025-10-15T00:00:00Z'),
  );
  const report = await collect(run, { ...options, platform: 'darwin', metrics });
  expect(report.skipped).toBeUndefined();
  expect(report.containers).toHaveLength(4);
  expect(report.listening?.find((l) => l.port === 22)?.peers).toEqual(['192.0.2.10']);
  expect(report.firewall?.backend).toBe('pf');
  expect(report.firewall?.rules.at(-1)).toMatchObject({
    chain: 'alf',
    note: 'application firewall, allowed apps only · stealth',
  });
  expect(report.journal).toHaveLength(2);
  expect(report.disks?.map((d) => [d.device, d.passed])).toEqual([
    ['/dev/disk0', true],
    ['/dev/disk4', false],
  ]);
  expect(report.metrics).toMatchObject({
    cpuPct: 30,
    cpus: 10,
    memory: { used: 950_000 * 16_384, total: 34_359_738_368 },
    uptimeSeconds: 86_400,
  });
  expect([...new Set(calls.map((argv) => argv[0]))].sort()).toEqual([
    'df',
    'diskutil',
    'docker',
    'log',
    'lsof',
    'mount',
    'pfctl',
    'smartctl',
    'socketfilterfw',
    'sysctl',
    'vm_stat',
  ]);
  for (const argv of calls)
    expect(argv.join(' ')).not.toMatch(/\b(rm|kill|stop|restart|delete|flush|enable|disable|unload)\b/);
});

test('macOS without root: pf is skipped quietly and the Application Firewall still reports; nothing at all is skipped', async () => {
  const { 'pfctl -s info': _info, 'pfctl -s rules': _rules, ...user } = darwinOutputs;
  const report = await collect(fakeRun({ ...user, 'pfctl -s info': { ok: true, code: 1, stdout: '' } }), {
    ...options,
    platform: 'darwin',
  });
  expect(report.firewall).toEqual({
    backend: 'alf',
    rules: [expect.objectContaining({ note: 'application firewall, allowed apps only · stealth' })],
  });
  const bare = await collect(fakeRun({}), { ...options, platform: 'darwin', metrics: async () => 'no data' });
  expect(bare.skipped?.map((s) => s.source)).toEqual(['docker', 'sockets', 'firewall', 'journal', 'smart', 'metrics']);
  expect(bare.skipped?.find((s) => s.source === 'smart')?.reason).toBe(
    'smartctl not installed, diskutil not installed',
  );
});

test('smartctl, docker and socketfilterfw come from their own directories, on macOS only', () => {
  const all = () => true;
  expect(resolveTool('smartctl', (f) => f === '/opt/homebrew/sbin/smartctl', 'darwin')).toBe(
    '/opt/homebrew/sbin/smartctl',
  );
  expect(resolveTool('smartctl', (f) => f === '/opt/homebrew/sbin/smartctl', 'linux')).toBeUndefined();
  expect(resolveTool('docker', (f) => f === '/usr/local/bin/docker', 'darwin')).toBe('/usr/local/bin/docker');
  // Homebrew's bin directory is never searched, nor another tool's directory.
  expect(resolveTool('lsof', (f) => f.startsWith('/usr/local/') || f.startsWith('/opt/'), 'darwin')).toBeUndefined();
  expect(resolveTool('socketfilterfw', all, 'darwin')).toBe('/usr/bin/socketfilterfw');
  expect(resolveTool('socketfilterfw', (f) => f === '/usr/libexec/ApplicationFirewall/socketfilterfw', 'darwin')).toBe(
    '/usr/libexec/ApplicationFirewall/socketfilterfw',
  );
});
