import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentReport } from '../../server/src/collectors/agent';
import { collect, hostInterfaces } from '../src/collect';
import { configFile, loadConfig, loadTools, localConfigFile, systemConfigFile, tokenFile } from '../src/config';
import { send } from '../src/index';
import type { MetricsReader } from '../src/metrics';
import { fitReport } from '../src/report';
import {
  commandRunner,
  type OpenFs,
  openFs,
  type PathFs,
  pathFs,
  type Run,
  readRootFile,
  resolveTool,
  rootControlledPath,
} from '../src/run';
import { fakeMetrics, fakeRun, fullOutputs, iptablesOut, smartNvmeOut, smartSdaOut } from './fakes';

const options = {
  hostId: 'web-01',
  hostname: 'web-01.example.test',
  intervalSeconds: 60,
  since: new Date('2026-10-15T10:00:00Z'),
  now: new Date('2026-10-15T11:00:00Z'),
  // No test depends on the interfaces of the machine that runs it.
  interfaces: () => undefined,
};
const token = 'A'.repeat(43);
/** Explicit trust, so no test depends on the uid that runs it (root takes a different path by default). */
const user = { root: false };

test('collect reads every source and only runs read-only commands', async () => {
  const calls: string[][] = [];
  const run = fakeRun(fullOutputs, calls);
  const report = await collect(run, { ...options, metrics: fakeMetrics(run) });
  expect(report).toMatchObject({
    hostId: 'web-01',
    at: '2026-10-15T11:00:00.000Z',
    agent: '0.1.0',
    intervalSeconds: 60,
  });
  expect(report.containers).toHaveLength(4);
  expect(report.listening?.find((l) => l.port === 22)?.peers).toEqual(['192.0.2.10']);
  expect(report.firewall?.backend).toBe('nft');
  expect(report.journal).toHaveLength(3);
  expect(report.disks?.map((d) => d.device)).toEqual(['/dev/sda', '/dev/nvme0']);
  expect(report.metrics).toMatchObject({ cpuPct: 40, cpus: 2, uptimeSeconds: 123456 });
  expect(report.skipped).toBeUndefined();
  expect([...new Set(calls.map((argv) => argv[0]))].sort()).toEqual([
    'df',
    'docker',
    'journalctl',
    'nft',
    'smartctl',
    'ss',
    'stat',
  ]);
  for (const argv of calls) expect(argv.join(' ')).not.toMatch(/\b(rm|kill|stop|restart|delete|-F|--flush|-D)\b/);
});

test('missing tools are skipped with a reason; iptables is the firewall fallback', async () => {
  const report = await collect(
    fakeRun({
      'ss -H -t -u': { ok: false, reason: 'timed out' },
      nft: { ok: true, code: 1, stdout: '' },
      'iptables-save': { ok: true, code: 0, stdout: iptablesOut },
      journalctl: { ok: true, code: 1, stdout: '' },
    }),
    { ...options, metrics: async () => ({ skipped: 'unreadable /proc' }) },
  );
  expect(report.firewall?.backend).toBe('iptables');
  expect(report.containers).toBeUndefined();
  expect(report.skipped).toEqual([
    { source: 'docker', reason: 'not installed' },
    { source: 'sockets', reason: 'timed out' },
    { source: 'journal', reason: 'exit 1' },
    { source: 'smart', reason: 'not installed' },
    { source: 'metrics', reason: 'unreadable /proc' },
  ]);
});

test('a runner or a source that throws is skipped; the other sources are still sent', async () => {
  const good = fakeRun(fullOutputs);
  const run: Run = async (argv) => {
    if (argv[0] === 'docker') throw new Error('EACCES: permission denied, posix_spawn');
    if (argv[0] === 'smartctl') return Promise.reject(new Error('stream closed'));
    return good(argv);
  };
  const report = await collect(run, {
    ...options,
    metrics: async () => {
      throw new Error('boom');
    },
  });
  expect(report.listening?.length).toBeGreaterThan(0);
  expect(report.firewall?.backend).toBe('nft');
  expect(report.journal).toHaveLength(3);
  expect(report.skipped).toEqual([
    { source: 'docker', reason: 'cannot run' },
    { source: 'smart', reason: 'cannot run' },
    { source: 'metrics', reason: 'failed' },
  ]);
});

test('metrics read in part are sent, and why the rest is missing is listed under skipped', async () => {
  const report = await collect(fakeRun(fullOutputs), {
    ...options,
    metrics: async () => ({ metrics: { cpuPct: 12 }, skipped: 'file system probe still running' }),
  });
  expect(report.metrics).toEqual({ cpuPct: 12 });
  expect(report.skipped).toEqual([{ source: 'metrics', reason: 'file system probe still running' }]);
});

test('a source that throws before returning a promise is skipped like one that rejects', async () => {
  const run = fakeRun(fullOutputs);
  const throws: MetricsReader = () => {
    throw new Error('sync boom');
  };
  const rejects: MetricsReader = () => Promise.reject(new Error('async boom'));
  for (const metrics of [throws, rejects]) {
    const report = await collect(run, { ...options, metrics });
    expect(report.skipped).toEqual([{ source: 'metrics', reason: 'failed' }]);
    expect(report.containers).toHaveLength(4);
  }
});

test('fitReport drops the oldest journal lines first, then halves the longest list', () => {
  const line = (i: number) => ({ id: `${i}`, time: '2026-10-15T11:00:00.000Z', priority: 4, message: 'x'.repeat(400) });
  const report = {
    hostId: 'web-01',
    at: '2026-10-15T11:00:00.000Z',
    agent: '0.1.0',
    intervalSeconds: 60,
    journal: Array.from({ length: 200 }, (_, i) => line(i)),
    listening: Array.from({ length: 4000 }, (_, i) => ({
      protocol: 'tcp' as const,
      port: (i % 65535) + 1,
      process: 'proc-name-long',
      loopback: false,
    })),
  };
  const fitted = fitReport(report, 64 * 1024);
  expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(64 * 1024);
  expect(fitted.journal).toEqual([]);
  expect(fitted.listening?.[0]?.port).toBe(1);
  const small = fitReport({ ...report, listening: [] }, 64 * 1024);
  expect(small.journal?.at(-1)?.id).toBe('199');
});

test('config from env and yaml; env wins; token file; bad values rejected', () => {
  const files: Record<string, string> = {
    './keepwatch-agent.yaml':
      'url: https://keepwatch.example.test/\nhost_id: nas-01\ntoken_file: /etc/kw/token\ninterval: 2m\n',
    '/etc/kw/token': `${token}\n`,
  };
  const read = (file: string) => files[file];
  expect(loadConfig({}, read, user)).toEqual({
    url: 'https://keepwatch.example.test',
    hostId: 'nas-01',
    token,
    intervalSeconds: 120,
  });
  expect(loadConfig({ KEEPWATCH_HOST_ID: 'web-01', KEEPWATCH_URL: 'http://192.0.2.5:8762' }, read, user)).toMatchObject(
    {
      hostId: 'web-01',
      url: 'http://192.0.2.5:8762',
    },
  );
  const env = {
    KEEPWATCH_URL: 'https://keepwatch.example.test',
    KEEPWATCH_HOST_ID: 'web-01',
    KEEPWATCH_AGENT_TOKEN: token,
  };
  expect(loadConfig(env, () => undefined, user).intervalSeconds).toBe(60);
  expect(() =>
    loadConfig({ ...env, KEEPWATCH_URL: 'https://user:pw@keepwatch.example.test' }, () => undefined, user),
  ).toThrow();
  expect(() => loadConfig({ ...env, KEEPWATCH_AGENT_TOKEN: 'short' }, () => undefined, user)).toThrow();
  expect(() => loadConfig({ ...env, KEEPWATCH_HOST_ID: '../x' }, () => undefined, user)).toThrow();
  expect(() => loadConfig(env, () => 'interval: 5s', user)).toThrow('10s to 24h');
});

test('tools: absolute paths for the macOS tools only', () => {
  const env = { KEEPWATCH_AGENT_CONFIG: '/etc/keepwatch/agent.yaml' };
  const yaml = (text: string) => () => text;
  expect(loadTools(env, () => undefined, user, 'darwin')).toEqual({});
  expect(loadTools(env, yaml('url: https://keepwatch.example.test\n'), user, 'darwin')).toEqual({});
  expect(
    loadTools(env, yaml('tools:\n  smartctl: /usr/local/opt/smartmontools/sbin/smartctl\n'), user, 'darwin'),
  ).toEqual({
    smartctl: '/usr/local/opt/smartmontools/sbin/smartctl',
  });
  expect(() => loadTools(env, yaml('tools:\n  lsof: /tmp/lsof\n'), user, 'darwin')).toThrow(
    'only socketfilterfw, smartctl, docker',
  );
  expect(() => loadTools(env, yaml('tools:\n  docker: docker\n'), user, 'darwin')).toThrow('absolute path for docker');
  expect(() => loadTools(env, yaml('tools:\n  docker: /usr/../tmp/docker\n'), user, 'darwin')).toThrow('absolute path');
  expect(() => loadTools(env, yaml('tools: [docker]\n'), user, 'darwin')).toThrow('map of tool name');
});

test('tools: on Linux the config is not read for them, so a bad or macOS-only entry never stops the agent', () => {
  const reads: string[] = [];
  const read = (file: string) => {
    reads.push(file);
    return 'tools:\n  lsof: relative\n';
  };
  expect(loadTools({}, read, user, 'linux')).toEqual({});
  // As root, not even a config file a user could change is looked at.
  const root = { root: true, controlled: () => undefined, exists: () => true };
  expect(loadTools({ KEEPWATCH_AGENT_CONFIG: '/home/demo/kw.yaml' }, read, root, 'linux')).toEqual({});
  expect(reads).toEqual([]);
  expect(() => loadTools({}, read, user, 'darwin')).toThrow('only socketfilterfw');
});

test('as root, the config is never read from the working directory, only from a file root controls', () => {
  const yaml =
    'url: https://keepwatch.example.test\nhost_id: web-01\ntools:\n  smartctl: /Library/Keepwatch/smartctl\n';
  const reads: string[] = [];
  const read = (file: string) => {
    reads.push(file);
    return yaml;
  };
  // As a user: KEEPWATCH_AGENT_CONFIG, else the working directory's file.
  expect(configFile({}, { root: false })).toBe(localConfigFile);
  expect(configFile({ KEEPWATCH_AGENT_CONFIG: 'mine.yaml' }, { root: false })).toBe('mine.yaml');

  // As root: KEEPWATCH_AGENT_CONFIG or the system file, and what is read is the verified real path.
  const verified = (file: string) => (file.startsWith('/etc/') ? `/private${file}` : undefined);
  const root = { root: true, controlled: verified, exists: () => true };
  expect(configFile({}, root)).toBe(`/private${systemConfigFile}`);
  expect(loadTools({}, read, root, 'darwin')).toEqual({ smartctl: '/Library/Keepwatch/smartctl' });
  expect(loadTools({ KEEPWATCH_AGENT_CONFIG: '/etc/kw.yaml' }, read, root, 'darwin')).toEqual({
    smartctl: '/Library/Keepwatch/smartctl',
  });
  expect(reads).toEqual(['/private/etc/keepwatch/agent.yaml', '/private/etc/kw.yaml']);
  expect(reads).not.toContain(localConfigFile);

  // A relative path, or a file a user could change, is refused rather than read.
  expect(() => configFile({ KEEPWATCH_AGENT_CONFIG: 'keepwatch-agent.yaml' }, root)).toThrow('absolute path');
  expect(() => loadTools({ KEEPWATCH_AGENT_CONFIG: '/Users/demo/kw.yaml' }, read, root, 'darwin')).toThrow(
    'must be owned by root',
  );
  expect(() => loadConfig({ KEEPWATCH_AGENT_CONFIG: '/Users/demo/kw.yaml' }, read, root)).toThrow(
    'must be owned by root',
  );
  expect(reads).toHaveLength(2);
  // No system file at all: env only, as before.
  expect(configFile({}, { ...root, controlled: () => undefined, exists: () => false })).toBeUndefined();
});

test('as root, the token file must be absolute, root-controlled and readable only by root', () => {
  const yaml = (tokenFile: string) =>
    `url: https://keepwatch.example.test\nhost_id: web-01\ntoken_file: ${tokenFile}\n`;
  const reads: string[] = [];
  const files = (tokenFile: string) => (file: string) => {
    reads.push(file);
    return file === '/private/etc/keepwatch/agent.yaml' ? yaml(tokenFile) : `${token}\n`;
  };
  const verified = (file: string) => (file.startsWith('/etc/') ? `/private${file}` : undefined);
  const root = { root: true, controlled: verified, secret: verified, exists: () => true };

  // The verified real path is what gets read.
  expect(loadConfig({}, files('/etc/keepwatch/agent.token'), root).token).toBe(token);
  expect(reads).toEqual(['/private/etc/keepwatch/agent.yaml', '/private/etc/keepwatch/agent.token']);

  // Relative, or not one only root can change and read: refused, and never read.
  reads.length = 0;
  expect(() => loadConfig({}, files('agent.token'), root)).toThrow('token_file to an absolute path');
  expect(() => loadConfig({}, files('/Users/demo/agent.token'), root)).toThrow('readable only by root');
  expect(reads).toEqual(['/private/etc/keepwatch/agent.yaml', '/private/etc/keepwatch/agent.yaml']);
  // A missing file is just no token.
  expect(() =>
    loadConfig({}, files('/Users/demo/agent.token'), { ...root, exists: (file) => !file.startsWith('/Users/') }),
  ).toThrow('Set KEEPWATCH_AGENT_TOKEN');
  // The env token wins, and then the file isn't checked at all.
  expect(loadConfig({ KEEPWATCH_AGENT_TOKEN: token }, files('agent.token'), root).token).toBe(token);

  // As a user, the path is read as given.
  expect(tokenFile('agent.token', { root: false })).toBe('agent.token');
});

test('as root, a config file a user owns, or in a directory others can write, is refused on a real file system', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-config-'));
  try {
    const file = join(dir, 'agent.yaml');
    writeFileSync(file, 'url: https://keepwatch.example.test\n');
    const realFile = realpathSync(file);
    const realDir = realpathSync(dir);
    // The real file system, seen with the owner and write bits each case needs, so no case hangs on the uid that runs
    // it or on how the temp directory's parents are set up. `keep`: the one path whose real mode bits are shown.
    const real = pathFs('linux');
    const view = (uid: (path: string) => number, keep?: string): PathFs => ({
      ...real,
      lstat: (path) => {
        const stat = real.lstat(path);
        return {
          uid: uid(path),
          mode: path === keep ? stat.mode : stat.mode & ~0o022,
          isSymbolicLink: () => stat.isSymbolicLink(),
          isFile: () => stat.isFile(),
          isDirectory: () => stat.isDirectory(),
        };
      },
    });
    const asRoot = (fs: PathFs) => ({ root: true, controlled: (f: string) => rootControlledPath(f, fs) });
    const env = { KEEPWATCH_AGENT_CONFIG: file };
    // Root owns it all and only root can write: the real path is read.
    expect(configFile(env, asRoot(view(() => 0)))).toBe(realFile);
    // The directory is writable by anyone (its real mode).
    chmodSync(dir, 0o777);
    expect(() => configFile(env, asRoot(view(() => 0, realDir)))).toThrow('must be owned by root');
    chmodSync(dir, 0o755);
    // Only the file is a user's.
    expect(() => configFile(env, asRoot(view((path) => (path === realFile ? 501 : 0))))).toThrow(
      'must be owned by root',
    );
    // A system path resolves through its real links: /bin/sh is a symlink on many Linux systems.
    expect(
      rootControlledPath(
        '/bin/sh',
        view(() => 0),
      ),
    ).toBe(realpathSync('/bin/sh'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('as root, the config and token are checked on the descriptor they are read from', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-fd-'));
  try {
    const config = join(dir, 'agent.yaml');
    writeFileSync(config, 'url: https://keepwatch.example.test\n');
    const token = join(dir, 'agent.token');
    writeFileSync(token, 'secret\n');
    chmodSync(token, 0o600);
    const fifo = join(dir, 'fifo');
    Bun.spawnSync(['mkfifo', fifo]);
    const link = join(dir, 'link');
    symlinkSync(config, link);
    // The real descriptor, with the owner the test needs whatever uid runs it.
    const opened: number[] = [];
    const as = (uid: number, mode?: number): OpenFs => ({
      ...openFs,
      open: (path) => {
        const fd = openFs.open(path);
        opened.push(fd);
        return fd;
      },
      fstat: (fd) => {
        const stat = openFs.fstat(fd);
        return { uid, mode: mode ?? stat.mode, isFile: () => stat.isFile() };
      },
    });
    expect(readRootFile(config, false, as(0))).toBe('url: https://keepwatch.example.test\n');
    expect(readRootFile(token, true, as(0))).toBe('secret\n');
    expect(readRootFile(join(dir, 'gone'), false, as(0))).toBeUndefined();
    // Not root's, writable by others, or (for the token) readable by others: refused, never returned.
    expect(() => readRootFile(config, false, as(501))).toThrow('only root can change');
    expect(() => readRootFile(config, false, as(0, 0o100666))).toThrow('only root can change');
    expect(() => readRootFile(token, true, as(0, 0o100640))).toThrow('only root can change or read');
    // A FIFO or a directory is not read (and a FIFO doesn't block), nor a symlink put in place of the file.
    expect(() => readRootFile(fifo, false, as(0))).toThrow('only root can change');
    expect(() => readRootFile(dir, false, as(0))).toThrow();
    expect(() => readRootFile(link, false, as(0))).toThrow(`Cannot read ${link}`);
    // Every descriptor it opened was closed: fstat on one now fails.
    expect(opened.length).toBeGreaterThan(0);
    for (const fd of opened) expect(() => openFs.fstat(fd)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('as root, loadConfig reads the config and the token through that check by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-fd-'));
  try {
    const config = join(dir, 'agent.yaml');
    const tokenPath = join(dir, 'agent.token');
    writeFileSync(config, `url: https://keepwatch.example.test\nhost_id: web-01\ntoken_file: ${tokenPath}\n`);
    writeFileSync(tokenPath, `${token}\n`);
    // Paths that passed the path check; the descriptors then show root as the owner, whatever uid runs the test.
    const modes: Record<string, number> = {};
    const opened = new Map<number, string>();
    const files: OpenFs = {
      ...openFs,
      open: (path) => {
        const fd = openFs.open(path);
        opened.set(fd, path);
        return fd;
      },
      fstat: (fd) => ({ uid: 0, mode: modes[opened.get(fd) ?? ''] ?? 0o100600, isFile: () => true }),
    };
    const root = { root: true, controlled: (f: string) => f, secret: (f: string) => f, files };
    const env = { KEEPWATCH_AGENT_CONFIG: config };
    expect(loadConfig(env, undefined, root)).toMatchObject({ hostId: 'web-01', token });
    // A config writable by others, or a token others can read, as the descriptor shows it: the agent stops.
    modes[config] = 0o100666;
    expect(() => loadConfig(env, undefined, root)).toThrow('only root can change.');
    modes[config] = 0o100644;
    modes[tokenPath] = 0o100644;
    expect(() => loadConfig(env, undefined, root)).toThrow('only root can change or read');
    expect(() =>
      loadTools(
        env,
        undefined,
        { ...root, files: { ...files, fstat: () => ({ uid: 501, mode: 0o100644, isFile: () => true }) } },
        'darwin',
      ),
    ).toThrow('only root can change');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the token and config read is the one descriptor that was checked, not the path again', () => {
  // A path that checked out, whose file is swapped for a group-readable one before it is opened.
  const calls: string[] = [];
  const fs: OpenFs = {
    open: (path) => {
      calls.push(`open ${path}`);
      return 7;
    },
    fstat: (fd) => {
      calls.push(`fstat ${fd}`);
      return { uid: 0, mode: 0o100640, isFile: () => true };
    },
    read: (fd) => {
      calls.push(`read ${fd}`);
      return 'secret';
    },
    close: (fd) => {
      calls.push(`close ${fd}`);
    },
  };
  expect(() => readRootFile('/etc/keepwatch/agent.token', true, fs)).toThrow('only root can change or read');
  expect(calls).toEqual(['open /etc/keepwatch/agent.token', 'fstat 7', 'close 7']);
  calls.length = 0;
  expect(readRootFile('/etc/keepwatch/agent.yaml', false, fs)).toBe('secret');
  expect(calls).toEqual(['open /etc/keepwatch/agent.yaml', 'fstat 7', 'read 7', 'close 7']);
});

test('send posts JSON with the bearer token to /api/agent/report and never follows redirects', async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const config = { url: 'https://keepwatch.example.test', hostId: 'web-01', token, intervalSeconds: 60 };
  const report = { hostId: 'web-01', at: '2026-10-15T11:00:00.000Z', agent: '0.1.0', intervalSeconds: 60 };
  expect(await send(config, report, fetcher)).toBe(204);
  expect(seen[0]?.url).toBe('https://keepwatch.example.test/api/agent/report');
  expect(seen[0]?.init?.redirect).toBe('error');
  expect(new Headers(seen[0]?.init?.headers).get('authorization')).toBe(`Bearer ${token}`);
});

test('command runner: missing tool, minimal env, output cap', async () => {
  const run = commandRunner(5000, 64);
  expect(await run(['keepwatch-no-such-tool-xyz'])).toEqual({ ok: false, reason: 'not installed' });
  const env = await commandRunner()(['env']);
  expect(
    env.ok &&
      env.stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => l.split('=')[0])
        .sort(),
  ).toEqual(
    // A user agent also gets its own runtime folder, for `systemctl --user` (never the inherited one).
    process.platform === 'linux' && process.getuid?.() !== 0
      ? ['LANG', 'LC_ALL', 'PATH', 'XDG_RUNTIME_DIR']
      : ['LANG', 'LC_ALL', 'PATH'],
  );
  expect(await run(['seq', '1', '1000'])).toMatchObject({ ok: false, reason: 'output too large' });
  expect(await commandRunner(50)(['sleep', '2'])).toMatchObject({ ok: false, reason: 'timed out' });
});

test('command runner: a tool that cannot be started is a failed result, never a throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-run-'));
  try {
    const notExecutable = join(dir, 'plain');
    writeFileSync(notExecutable, '#!/bin/sh\necho hi\n');
    chmodSync(notExecutable, 0o644);
    for (const file of [notExecutable, join(dir, 'gone'), dir]) {
      expect(await commandRunner(1000, 1024, () => file)(['tool'])).toEqual({ ok: false, reason: 'cannot start' });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trusted binaries only: PATH is never searched; a run that ignores SIGTERM ends by deadline + 3 s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-run-'));
  const fake = join(dir, 'env');
  writeFileSync(fake, '#!/bin/sh\necho HIJACKED\n');
  chmodSync(fake, 0o755);
  const stubborn = join(dir, 'stubborn');
  writeFileSync(stubborn, "#!/bin/sh\ntrap '' TERM PIPE\nwhile :; do echo tick; sleep 0.05; done\n");
  chmodSync(stubborn, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path ?? ''}`;
  try {
    expect(resolveTool('env', (file) => file === '/sbin/env' || file === '/bin/env')).toBe('/bin/env');
    expect(resolveTool('../env')).toBeUndefined();
    const env = await commandRunner()(['env']);
    expect(env.ok && env.stdout).not.toContain('HIJACKED');
    const started = Date.now();
    const result = await commandRunner(100, 4 * 1024 * 1024, () => stubborn)(['stubborn']);
    expect(result).toMatchObject({ ok: false, reason: 'timed out' });
    expect(Date.now() - started).toBeLessThan(3100 + 500);
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
}, 8000);

test('SMART values outside the server limits are dropped, and the server still accepts the report', async () => {
  // 255 °C is smartctl's "no sensor"; counters past 2^53 can't cross the wire as exact numbers.
  const sda = JSON.parse(smartSdaOut);
  sda.temperature.current = 255;
  sda.power_on_time.hours = 2 ** 60;
  sda.ata_smart_attributes.table[0].raw.value = 2 ** 64;
  const nvme = JSON.parse(smartNvmeOut);
  nvme.temperature.current = -273;
  nvme.nvme_smart_health_information_log.media_errors = Number.MAX_SAFE_INTEGER + 2;
  const run = fakeRun({
    ...fullOutputs,
    'smartctl --json --all -n standby -d sat /dev/sda': { ok: true, code: 0, stdout: JSON.stringify(sda) },
    'smartctl --json --all -n standby -d nvme /dev/nvme0': { ok: true, code: 0, stdout: JSON.stringify(nvme) },
  });
  const report = await collect(run, options);
  const parsed = agentReport.safeParse(JSON.parse(JSON.stringify(report)));
  expect(parsed.success).toBe(true);
  expect(parsed.data?.disks).toEqual([
    { device: '/dev/sda', model: 'Example HDD 8TB', sizeBytes: 8_001_563_222_016, passed: true, pending: 2 },
    {
      device: '/dev/nvme0',
      model: 'Example NVMe 1TB',
      sizeBytes: 1_000_204_886_016,
      passed: true,
      powerOnHours: 3_200,
    },
  ]);
  // The rest of the report is untouched.
  expect(parsed.data?.containers).toHaveLength(4);
});

test('OS interfaces omit loopback, veth pairs and placeholder MACs, and tolerate unavailable APIs', () => {
  const record = {
    family: 'IPv4' as const,
    address: '192.0.2.9',
    internal: false,
    mac: '00:11:22:33:44:ab',
    netmask: '255.255.255.0',
    cidr: '192.0.2.9/24',
  };
  expect(
    hostInterfaces(() => ({
      lo: [{ ...record, internal: true }],
      vethabcdef: [record],
      eth0: [record],
      tun0: [{ ...record, address: '100.64.0.1', mac: '00:00:00:00:00:00' }],
    })),
  ).toEqual([
    { name: 'eth0', ip: '192.0.2.9', mac: '00:11:22:33:44:AB' },
    { name: 'tun0', ip: '100.64.0.1', mac: undefined },
  ]);
  expect(
    hostInterfaces(() => {
      throw Error();
    }),
  ).toBeUndefined();
});

test('collect sends the interfaces it reads, and halves them first when the report is too big', async () => {
  const interfaces = Array.from({ length: 64 }, (_, i) => ({ name: `eth${i}`, ip: `192.0.2.${i + 1}` }));
  const run = fakeRun(fullOutputs);
  const report = await collect(run, { ...options, interfaces: () => interfaces });
  expect(report.interfaces).toEqual(interfaces);
  expect(agentReport.safeParse(report).success).toBe(true);
  const fitted = fitReport({ ...report, interfaces, containers: [], listening: [], journal: [] }, 600);
  expect(fitted.interfaces?.length).toBeLessThan(64);
});
