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
import {
  aclAllowsNothing,
  commandRunner,
  noOwnersMounts,
  ownershipCheck,
  type PathFs,
  pathFs,
  resolveTool,
  rootControlledPath,
  rootSecretPath,
} from '../src/run';
import { addPeers } from '../src/sources';
import {
  darwinDfOut,
  darwinMixedMountOut,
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
  // Homebrew's directories are only searched for smartctl, and a tool's directories only for that tool.
  expect(resolveTool('lsof', (f) => f.startsWith('/usr/local/') || f.startsWith('/opt/'), 'darwin')).toBeUndefined();
  expect(resolveTool('socketfilterfw', all, 'darwin')).toBe('/usr/bin/socketfilterfw');
  expect(resolveTool('socketfilterfw', (f) => f === '/usr/libexec/ApplicationFirewall/socketfilterfw', 'darwin')).toBe(
    '/usr/libexec/ApplicationFirewall/socketfilterfw',
  );
});

test('smartctl: Homebrew installs it to bin, which is searched before sbin, with the same root check', () => {
  // The smartmontools formula configures with `--sbindir=#{bin}`: /opt/homebrew/bin, or /usr/local/bin on Intel.
  const only = (path: string) => (f: string) => f === path;
  expect(resolveTool('smartctl', only('/opt/homebrew/bin/smartctl'), 'darwin')).toBe('/opt/homebrew/bin/smartctl');
  expect(resolveTool('smartctl', only('/usr/local/bin/smartctl'), 'darwin')).toBe('/usr/local/bin/smartctl');
  const both = (f: string) => f === '/opt/homebrew/bin/smartctl' || f === '/opt/homebrew/sbin/smartctl';
  expect(resolveTool('smartctl', both, 'darwin')).toBe('/opt/homebrew/bin/smartctl');

  // As root, bin gets the same check as everything else Homebrew holds: a Homebrew-owned prefix is refused...
  const tree: Record<string, Entry> = {
    ...macTree(),
    '/opt/homebrew/bin': dir(501),
    '/opt/homebrew/bin/smartctl': link('../Cellar/smartmontools/7.5/bin/smartctl', 501),
    '/opt/homebrew/Cellar': dir(501),
    '/opt/homebrew/Cellar/smartmontools': dir(501),
    '/opt/homebrew/Cellar/smartmontools/7.5': dir(501),
    '/opt/homebrew/Cellar/smartmontools/7.5/bin': dir(501),
    '/opt/homebrew/Cellar/smartmontools/7.5/bin/smartctl': file(501),
  };
  const fs = fakeFs(tree);
  const trust = { root: true, controlled: (path: string) => rootControlledPath(path, fs) };
  const exists = (f: string) => f in tree;
  expect(resolveTool('smartctl', exists, 'darwin', trust)).toEqual({ reason: 'not root-owned' });
  // ...and one root owns end to end is used, by its real path.
  for (const [path, entry] of Object.entries(tree))
    if (path.startsWith('/opt/homebrew')) tree[path] = { ...entry, uid: 0 };
  expect(resolveTool('smartctl', exists, 'darwin', trust)).toBe('/opt/homebrew/Cellar/smartmontools/7.5/bin/smartctl');
});

test('mounts: one per APFS container, but every partition of a plain disk', () => {
  expect(parseDarwinMounts(darwinMixedMountOut)).toEqual([
    { mount: '/', type: 'apfs' },
    { mount: '/Volumes/CAMERA', type: 'msdos' },
    { mount: '/Volumes/Archive', type: 'exfat' },
    { mount: '/Volumes/Old Mac', type: 'hfs' },
    { mount: '/Volumes/Projects', type: 'apfs' },
  ]);
});

test('as root, a tool from Homebrew, /usr/local or the config is only used when root controls its whole path', () => {
  const homebrew = (f: string) => f === '/opt/homebrew/sbin/smartctl';
  // The check hands back the verified real path, and that is what runs.
  const owned = (real: string | undefined) => ({ root: true, controlled: () => real });
  expect(resolveTool('smartctl', homebrew, 'darwin', owned(undefined))).toEqual({ reason: 'not root-owned' });
  expect(resolveTool('smartctl', homebrew, 'darwin', owned('/opt/homebrew/Cellar/sm/7.4/sbin/smartctl'))).toBe(
    '/opt/homebrew/Cellar/sm/7.4/sbin/smartctl',
  );
  // Not root: Homebrew discovery as before.
  expect(resolveTool('smartctl', homebrew, 'darwin', { root: false, controlled: () => undefined })).toBe(
    '/opt/homebrew/sbin/smartctl',
  );
  // The system directories need no check.
  expect(resolveTool('lsof', (f) => f === '/usr/sbin/lsof', 'darwin', owned(undefined))).toBe('/usr/sbin/lsof');
  // A path set in the config: as root it must pass the same check; as a user it is used as given.
  const paths = { smartctl: '/Users/Shared/tools/smartctl', lsof: '/tmp/lsof' };
  const all = () => true;
  expect(resolveTool('smartctl', all, 'darwin', { ...owned(undefined), paths })).toEqual({ reason: 'not root-owned' });
  expect(resolveTool('smartctl', all, 'darwin', { ...owned('/Library/Keepwatch/smartctl'), paths })).toBe(
    '/Library/Keepwatch/smartctl',
  );
  expect(resolveTool('smartctl', all, 'darwin', { paths })).toBe('/Users/Shared/tools/smartctl');
  expect(resolveTool('smartctl', () => false, 'darwin', { ...owned(undefined), paths })).toBeUndefined();
  // Only the macOS tools can be set, and only on macOS.
  expect(resolveTool('lsof', all, 'darwin', { ...owned(undefined), paths })).toBe('/usr/bin/lsof');
  expect(resolveTool('smartctl', all, 'linux', { ...owned(undefined), paths })).toBe('/usr/bin/smartctl');
});

test('a refused tool is skipped with its reason', async () => {
  const run = commandRunner(1000, 1024, () => ({ reason: 'not root-owned' }));
  expect(await run(['docker', 'ps'])).toEqual({ ok: false, reason: 'not root-owned' });
});

type Entry = { uid: number; mode: number; link?: string };
const dir = (uid = 0, mode = 0o755): Entry => ({ uid, mode: 0o40000 | mode });
const file = (uid = 0, mode = 0o755): Entry => ({ uid, mode: 0o100000 | mode });
const link = (target: string, uid = 0): Entry => ({ uid, mode: 0o120755, link: target });

/**
 * An invented file system. `readlink` reads each link's target at the time it is called. With `acls`, it is a Mac's:
 * `acl` gives that listing, or a plain `ls -lde` line for a path without one (null: `ls` fails). With `mounts`, it
 * is a Mac's too: the volume flags come from that `mount` listing (null: `mount` fails), through the real parser.
 */
function fakeFs(
  tree: Record<string, Entry>,
  readlinks: string[] = [],
  acls?: Record<string, string | null>,
  mounts?: string | null,
): PathFs {
  const type = (path: string) => (tree[path]?.mode ?? 0) & 0o170000;
  return {
    lstat(path) {
      const entry = tree[path];
      if (!entry) throw new Error('ENOENT');
      return {
        uid: entry.uid,
        mode: entry.mode,
        isSymbolicLink: () => entry.link !== undefined,
        isFile: () => type(path) === 0o100000,
        isDirectory: () => type(path) === 0o040000,
      };
    },
    readlink(path) {
      readlinks.push(path);
      const target = tree[path]?.link;
      if (target === undefined) throw new Error('EINVAL');
      return target;
    },
    ...(acls && {
      acl: (path: string) => {
        const listing = acls[path];
        if (listing === null) return;
        return listing ?? `drwxr-xr-x  2 root  wheel  64 Dec 17 11:19 ${path}\n`;
      },
    }),
    ...(mounts !== undefined && { ownershipIgnored: ownershipCheck(() => mounts ?? undefined) }),
  };
}

/** A Mac with Docker Desktop and Homebrew. */
const macTree = (): Record<string, Entry> => ({
  '/': dir(),
  '/usr': dir(),
  '/usr/local': dir(),
  '/usr/local/bin': dir(),
  '/usr/local/bin/docker': link('/Applications/Docker.app/bin/docker'),
  '/usr/local/bin/tool': file(),
  '/usr/local/bin/open': file(0, 0o777),
  '/opt': dir(),
  '/opt/homebrew': dir(501),
  '/opt/homebrew/sbin': dir(501),
  '/opt/homebrew/sbin/smartctl': file(501),
  '/Applications': dir(0, 0o775),
  '/Applications/Docker.app': dir(),
  '/Applications/Docker.app/bin': dir(),
  '/Applications/Docker.app/bin/docker': file(),
  '/Library': dir(),
  '/Library/Keepwatch': dir(),
  '/Library/Keepwatch/real-tool': file(),
  '/Users': dir(),
  '/Users/demo': dir(501),
  '/Users/demo/bin': dir(501),
  '/Users/demo/bin/evil': file(501),
});

test('rootControlledPath checks the file, every directory above it, and where a symlink points', () => {
  const tree = macTree();
  const check = (path: string) => rootControlledPath(path, fakeFs(tree));
  expect(check('/usr/local/bin/tool')).toBe('/usr/local/bin/tool');
  expect(check('/usr/local/bin/open')).toBeUndefined(); // writable by others
  expect(check('/opt/homebrew/sbin/smartctl')).toBeUndefined(); // owned by the Homebrew user
  expect(check('/usr/local/bin/docker')).toBeUndefined(); // points into an admin-writable /Applications
  tree['/Applications'] = dir();
  // The real path comes back, so the link is never followed again.
  expect(check('/usr/local/bin/docker')).toBe('/Applications/Docker.app/bin/docker');
  expect(check('/usr/local/bin/missing')).toBeUndefined();
  expect(check('/usr/local/bin')).toBeUndefined(); // not a file
  expect(check('usr/local/bin/tool')).toBeUndefined(); // not absolute
});

test('rootControlledPath follows a chain of links and checks every hop and the directory holding it', () => {
  const tree: Record<string, Entry> = {
    ...macTree(),
    '/usr/local/bin/a': link('../lib/b'),
    '/usr/local/lib': dir(),
    '/usr/local/lib/b': link('/Library/Keepwatch/c'),
    '/Library/Keepwatch/c': link('real-tool'),
  };
  const check = (path: string) => rootControlledPath(path, fakeFs(tree));
  // Three root-owned hops through root-owned directories, relative and absolute.
  expect(check('/usr/local/bin/a')).toBe('/Library/Keepwatch/real-tool');

  // The middle hop sits in a directory a user can write: they could point it anywhere. Neither end shows it.
  tree['/usr/local/lib'] = dir(0, 0o777);
  expect(check('/usr/local/bin/a')).toBeUndefined();
  tree['/usr/local/lib'] = dir(501);
  expect(check('/usr/local/bin/a')).toBeUndefined();
  tree['/usr/local/lib'] = dir();

  // A hop owned by a user is refused too.
  tree['/usr/local/lib/b'] = link('/Library/Keepwatch/c', 501);
  expect(check('/usr/local/bin/a')).toBeUndefined();
  tree['/usr/local/lib/b'] = link('/Library/Keepwatch/c');

  // A hop that leads through a user's directory, even to a root-owned file.
  tree['/Users/demo/bin/root-tool'] = file();
  tree['/Library/Keepwatch/c'] = link('/Users/demo/bin/root-tool');
  expect(check('/usr/local/bin/a')).toBeUndefined();

  // A loop, or a chain longer than the hop limit.
  tree['/Library/Keepwatch/c'] = link('/usr/local/bin/a');
  expect(check('/usr/local/bin/a')).toBeUndefined();
});

test('a link swapped after the check: the verified real path runs, the link is never read again', () => {
  const tree = macTree();
  tree['/Applications'] = dir();
  const readlinks: string[] = [];
  const fs = fakeFs(tree, readlinks);
  const trust = { root: true, controlled: (path: string) => rootControlledPath(path, fs) };
  const resolved = resolveTool('docker', (f) => f in tree, 'darwin', trust);
  expect(resolved).toBe('/Applications/Docker.app/bin/docker');
  expect(readlinks).toEqual(['/usr/local/bin/docker']);
  // Someone swaps the link (in a real attack, between the check and the spawn). What runs is unchanged.
  tree['/usr/local/bin/docker'] = link('/Users/demo/bin/evil');
  expect(resolved).toBe('/Applications/Docker.app/bin/docker');
  // A fresh check sees the swap and refuses.
  expect(resolveTool('docker', (f) => f in tree, 'darwin', trust)).toEqual({ reason: 'not root-owned' });
});

test('the runner spawns the path the resolver verified, not the name it was asked for', async () => {
  const seen: string[] = [];
  const run = commandRunner(2000, 1024, (command) => {
    seen.push(command);
    return '/bin/echo';
  });
  expect(await run(['docker', 'ok'])).toEqual({ ok: true, code: 0, stdout: 'ok\n' });
  expect(seen).toEqual(['docker']);
});

test('rootControlledPath refuses a file used as a directory, as the kernel does', () => {
  const tree: Record<string, Entry> = {
    ...macTree(),
    '/Library/Keepwatch/to-file': link('real-tool'),
    '/Library/Keepwatch/to-file-slash': link('real-tool/'),
    '/Library/Keepwatch/through-file': link('real-tool/../real-tool'),
  };
  const check = (path: string) => rootControlledPath(path, fakeFs(tree));
  expect(check('/Library/Keepwatch/real-tool')).toBe('/Library/Keepwatch/real-tool');
  expect(check('//Library/./Keepwatch/../Keepwatch/real-tool')).toBe('/Library/Keepwatch/real-tool');
  expect(check('/Library/Keepwatch/to-file')).toBe('/Library/Keepwatch/real-tool');
  // A trailing slash, `.` or `..` after a file: ENOTDIR, never the file or its neighbour.
  expect(check('/Library/Keepwatch/real-tool/')).toBeUndefined();
  expect(check('/Library/Keepwatch/real-tool/.')).toBeUndefined();
  expect(check('/Library/Keepwatch/real-tool/../real-tool')).toBeUndefined();
  expect(check('/usr/local/bin/tool/../../../Library/Keepwatch/real-tool')).toBeUndefined();
  // The same, when a symlink's target brings the slash, or a link to a file is followed by one.
  expect(check('/Library/Keepwatch/to-file-slash')).toBeUndefined();
  expect(check('/Library/Keepwatch/through-file')).toBeUndefined();
  expect(check('/Library/Keepwatch/to-file/')).toBeUndefined();
  expect(check('/Library/Keepwatch/to-file/../real-tool')).toBeUndefined();
});

test('rootSecretPath also needs a file group and others cannot read', () => {
  const tree: Record<string, Entry> = {
    ...macTree(),
    '/Library/Keepwatch/token': file(0, 0o600),
    '/Library/Keepwatch/group-token': file(0, 0o640),
    '/Library/Keepwatch/world-token': file(0, 0o604),
    '/Library/Keepwatch/to-token': link('token'),
    '/Users/demo/token': file(501, 0o600),
  };
  const check = (path: string) => rootSecretPath(path, fakeFs(tree));
  expect(check('/Library/Keepwatch/token')).toBe('/Library/Keepwatch/token');
  expect(check('/Library/Keepwatch/to-token')).toBe('/Library/Keepwatch/token');
  expect(check('/Library/Keepwatch/group-token')).toBeUndefined();
  expect(check('/Library/Keepwatch/world-token')).toBeUndefined();
  expect(check('/Users/demo/token')).toBeUndefined(); // a user's
  expect(check('/Library/Keepwatch/token/')).toBeUndefined();
  expect(check('/Library/Keepwatch')).toBeUndefined(); // not a file
});

/** `ls -lde` output recorded on macOS 27.2 (names and paths changed). `@`: the file has extended attributes. */
const lsAcl = {
  allowDir:
    'drwxr-xr-x@ 4 root  wheel  128 Dec 17 11:19 /Library/Keepwatch\n' +
    ' 0: group:everyone deny delete\n' +
    ' 1: group:staff allow add_file,add_subdirectory,delete_child\n',
  allowFile:
    '-rwxr-xr-x@ 1 root  wheel  0 Dec 17 11:19 /Library/Keepwatch/real-tool\n' +
    ' 0: user:nobody allow write,append,writesecurity\n',
  denyOnly: 'drwxr-x---+ 128 root  wheel  4096 Dec 17 11:17 /Library\n 0: group:everyone deny delete\n',
  plain: 'drwxr-xr-x   23 root      wheel   736 Nov  5 21:22 /\n',
  link: 'lrwxr-xr-x@ 1 root  wheel  11 Nov  5 21:22 /etc -> private/etc\n',
};

test('an ACL entry that allows anything is unsafe; deny entries and no ACL are fine', () => {
  expect(aclAllowsNothing(lsAcl.plain)).toBe(true);
  expect(aclAllowsNothing(lsAcl.link)).toBe(true);
  expect(aclAllowsNothing(lsAcl.denyOnly)).toBe(true);
  expect(aclAllowsNothing(' 0: user:demo inherited deny write\n'.replace(/^/, lsAcl.plain))).toBe(true);
  expect(aclAllowsNothing(lsAcl.allowDir)).toBe(false);
  expect(aclAllowsNothing(lsAcl.allowFile)).toBe(false);
  expect(aclAllowsNothing(`${lsAcl.plain} 0: user:demo inherited allow writesecurity\n`)).toBe(false);
  // A principal can't hide an allow entry by having "deny" in its name.
  expect(aclAllowsNothing(`${lsAcl.plain} 0: user:deny allow chown\n`)).toBe(false);
  // A name with a newline, an empty or failed listing: unsafe.
  expect(aclAllowsNothing('-rwxr-xr-x 1 root wheel 0 Dec 17 11:19 /Library/a\nb\n')).toBe(false);
  expect(aclAllowsNothing('')).toBe(false);
});

test('on macOS, an ACL that allows anything anywhere on the path is refused, whatever the mode bits say', () => {
  const tree: Record<string, Entry> = { ...macTree(), '/Applications': dir() };
  const check = (acls: Record<string, string | null>, path = '/Library/Keepwatch/real-tool') =>
    rootControlledPath(path, fakeFs(tree, [], acls));
  expect(check({})).toBe('/Library/Keepwatch/real-tool');
  expect(check({ '/Library': lsAcl.denyOnly })).toBe('/Library/Keepwatch/real-tool');
  expect(check({ '/Library/Keepwatch': lsAcl.allowDir })).toBeUndefined();
  expect(check({ '/Library/Keepwatch/real-tool': lsAcl.allowFile })).toBeUndefined();
  expect(check({ '/': `${lsAcl.plain} 0: group:admin allow add_subdirectory\n` })).toBeUndefined();
  expect(check({ '/Library/Keepwatch': null })).toBeUndefined(); // `ls` failed
  // Every hop of a link too: the link itself, and the directories its target passes through.
  const docker = '/usr/local/bin/docker';
  expect(check({}, docker)).toBe('/Applications/Docker.app/bin/docker');
  expect(check({ [docker]: `${lsAcl.link} 0: user:demo allow delete\n` }, docker)).toBeUndefined();
  expect(check({ '/Applications/Docker.app/bin': lsAcl.allowDir }, docker)).toBeUndefined();
  // Linux has no `ls -e`: there the ACL isn't asked for.
  expect(pathFs('linux').acl).toBeUndefined();
  expect(pathFs('darwin').acl).toBeFunction();
});

/** `mount` on a Mac with an external disk set to "Ignore ownership on this volume", and a FAT card (names changed). */
const mountOut = [
  '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
  'devfs on /dev (devfs, local, nobrowse)',
  '/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)',
  '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
  'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
  '/dev/disk5s1 on /Volumes/Ext Tools (apfs, local, nodev, nosuid, journaled, noowners)',
  '/dev/disk6s1 on /Volumes/CAMERA (msdos, local, nodev, nosuid, noowners, mounted by demo)',
  '/dev/disk7s1 on /Volumes/Back on Track (hfs, local, nodev, nosuid, journaled, noowners, mounted by demo)',
  '/dev/disk8s1 on /System/Volumes/Data/Users/Shared/mnt (apfs, local, journaled, noowners)',
  '/dev/disk9s1 on /Volumes/Owned (Disk) (apfs, local, nodev, nosuid, journaled)',
  '',
].join('\n');

test('noowners volumes: every place each is mounted, from `/` and from the data volume', () => {
  const points = noOwnersMounts(mountOut);
  for (const point of [
    '/Volumes/Ext Tools',
    '/System/Volumes/Data/Volumes/Ext Tools',
    '/Volumes/CAMERA',
    '/Volumes/Back on Track',
    '/Users/Shared/mnt',
    '/System/Volumes/Data/Users/Shared/mnt',
  ])
    expect(points).toContain(point);
  // " on " in a name: every split counts, so the real mount point is never missed (`Track` isn't a path).
  expect(points).toContain('/Volumes/Back on Track');
  expect(points).not.toContain('Track');
  // Volumes that keep ownership, including one whose name holds parentheses.
  for (const point of ['/', '/System/Volumes/Data', '/Volumes/Owned (Disk)', '/Volumes/Owned', '/dev'])
    expect(points).not.toContain(point);
  // A name with a newline splits its line: the piece that ends in the flags still lists the mount point.
  expect(
    noOwnersMounts('//demo@nas/a\nb on /Volumes/share (smbfs, nodev, nosuid, noowners, mounted by demo)\n'),
  ).toEqual(['/Volumes/share', '/System/Volumes/Data/Volumes/share']);
});

test('as root on macOS, a path on a volume that ignores ownership is refused, though stat says root owns it', () => {
  // On such a volume stat shows the caller (here root) as every file's owner, so the tree looks all root's.
  const tree: Record<string, Entry> = {
    ...macTree(),
    '/Applications': dir(),
    '/Volumes': dir(),
    '/Volumes/Ext Tools': dir(),
    '/Volumes/Ext Tools/agent.yaml': file(0, 0o644),
    '/Volumes/Ext Tools/agent.token': file(0, 0o600),
    '/Volumes/Ext Tools/smartctl': file(),
    '/Volumes/Ext Toolset': dir(),
    '/Volumes/Ext Toolset/smartctl': file(),
    '/System': dir(),
    '/System/Volumes': dir(),
    '/System/Volumes/Data': dir(),
    // A firmlink: lstat shows a plain directory, not a link, so only the mount table says what volume it is on.
    '/System/Volumes/Data/Volumes': dir(),
    '/System/Volumes/Data/Volumes/Ext Tools': dir(),
    '/System/Volumes/Data/Volumes/Ext Tools/smartctl': file(),
    '/Users/Shared': dir(),
    '/Users/Shared/mnt': dir(),
    '/Users/Shared/mnt/smartctl': file(),
    '/Library/Keepwatch/to-volume': link('/Volumes/Ext Tools/smartctl'),
    '/Library/Keepwatch/new\nline': file(),
  };
  const check = (path: string, mounts: string | null = mountOut) =>
    rootControlledPath(path, fakeFs(tree, [], {}, mounts));
  expect(check('/Library/Keepwatch/real-tool')).toBe('/Library/Keepwatch/real-tool');
  expect(check('/Volumes/Ext Toolset/smartctl')).toBe('/Volumes/Ext Toolset/smartctl'); // a different volume
  expect(check('/Volumes/Ext Tools/smartctl')).toBeUndefined();
  expect(check('/Volumes/Ext Tools/agent.yaml')).toBeUndefined();
  expect(rootSecretPath('/Volumes/Ext Tools/agent.token', fakeFs(tree, [], {}, mountOut))).toBeUndefined();
  // A link that leads onto the volume, the volume reached through the data volume, a mount under a firmlink.
  expect(check('/Library/Keepwatch/to-volume')).toBeUndefined();
  expect(check('/System/Volumes/Data/Volumes/Ext Tools/smartctl')).toBeUndefined();
  expect(check('/Users/Shared/mnt/smartctl')).toBeUndefined();
  // Without that volume mounted the same files pass, so it's the flag that refuses them.
  const plain = mountOut.replaceAll(', noowners', '');
  expect(check('/Volumes/Ext Tools/smartctl', plain)).toBe('/Volumes/Ext Tools/smartctl');
  expect(check('/Library/Keepwatch/to-volume', plain)).toBe('/Volumes/Ext Tools/smartctl');
  expect(check('/System/Volumes/Data/Volumes/Ext Tools/smartctl', plain)).toBe(
    '/System/Volumes/Data/Volumes/Ext Tools/smartctl',
  );
  // `mount` failed: nothing can be told apart, so nothing is trusted.
  expect(check('/Library/Keepwatch/real-tool', null)).toBeUndefined();
  // A name with a newline (it could hide a mount point from the parser) is refused everywhere.
  expect(check('/Library/Keepwatch/new\nline', plain)).toBeUndefined();
  expect(rootControlledPath('/Library/Keepwatch/new\nline', fakeFs(tree))).toBeUndefined();
});

test('the mount table is read once per check, and only when a check needs it', () => {
  let reads = 0;
  const ignored = ownershipCheck(() => {
    reads++;
    return mountOut;
  });
  expect(reads).toBe(0);
  expect(ignored('/Library/Keepwatch')).toBe(false);
  expect(ignored('/Volumes/CAMERA/DCIM')).toBe(true);
  expect(ignored('/Volumes/CAMERA')).toBe(true);
  expect(ignored('/Volumes/CAMERAS')).toBe(false);
  expect(reads).toBe(1);
  // Linux has no such flag: there it isn't asked for.
  expect(pathFs('linux').ownershipIgnored).toBeUndefined();
  expect(pathFs('darwin').ownershipIgnored).toBeFunction();
});
