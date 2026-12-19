import { expect, test } from 'bun:test';
import { collect } from '../src/collect';
import { sendReport } from '../src/index';
import {
  canonicalRemote,
  defaultRoots,
  findLocations,
  gitCommand,
  gitDetails,
  InventorySchedule,
  inventoryHash,
  parseInventoryConfig,
  parseUnitList,
  parseUnitShow,
  scanInventory,
  type WalkFs,
} from '../src/inventory';
import { fitReport } from '../src/report';
import { parseDocker } from '../src/sources';
import { fakeRun } from './fakes';

const done = (stdout: string) => ({ ok: true as const, code: 0, stdout });

test('inventory is off unless configured, and roots default per platform', () => {
  expect(parseInventoryConfig(undefined, 'linux')).toBeUndefined();
  expect(parseInventoryConfig(false, 'linux')).toBeUndefined();
  expect(parseInventoryConfig({ units: true }, 'linux')).toEqual({ units: true, composeDirs: false, roots: undefined });
  const linux = parseInventoryConfig({ locations: true }, 'linux', '/home/u');
  expect(linux?.roots).toEqual(['/home/u/src', '/home/u/code', '/home/u/projects', '/opt', '/srv', '/www']);
  const mac = parseInventoryConfig({ locations: {} }, 'darwin', '/Users/u');
  expect(mac?.roots).toEqual(defaultRoots.darwin.map((r) => r.replace('~', '/Users/u')));
  expect(
    parseInventoryConfig({ compose_dirs: true, locations: { roots: ['~/work', '/srv/', '/srv'] } }, 'linux', '/h'),
  ).toEqual({ units: false, composeDirs: true, roots: ['/h/work', '/srv'] });
});

test('inventory config refuses relative roots, unknown keys and wrong types', () => {
  expect(() => parseInventoryConfig({ locations: { roots: ['src'] } }, 'linux')).toThrow('absolute');
  expect(() => parseInventoryConfig({ locations: { roots: ['/srv/../etc'] } }, 'linux')).toThrow('absolute');
  expect(() => parseInventoryConfig({ labels: true }, 'linux')).toThrow('only units');
  expect(() => parseInventoryConfig({ units: 'yes' }, 'linux')).toThrow('true or false');
  expect(() => parseInventoryConfig({ locations: { roots: '/srv' } }, 'linux')).toThrow('list');
  expect(() => parseInventoryConfig({ locations: { depth: 5 } }, 'linux')).toThrow('only roots');
  expect(() => parseInventoryConfig([], 'linux')).toThrow('map');
});

test('units: loaded services and timers only, no plumbing, and never an ExecStart argv', () => {
  const list = [
    'tasks-web.service      loaded    active   running Tasks web',
    'systemd-journald.service loaded  active   running Journal Service',
    'gone.service           not-found inactive dead    gone.service',
    'tasks-backup.timer     loaded    active   waiting Nightly backup',
    'weird name.service     loaded    active   running x',
  ].join('\n');
  expect(parseUnitList(list)).toEqual(['tasks-web.service', 'tasks-backup.timer']);
  const show = [
    'Id=tasks-web.service',
    'ActiveState=active',
    'SubState=running',
    'UnitFileState=enabled',
    'WorkingDirectory=!/srv/tasks/current',
    'ExecStart={ path=/srv/tasks/current/bin/web ; argv[]=/srv/tasks/current/bin/web --token=s3cret ; ignore_errors=no ; start_time=[n/a] }',
    'ExecStart={ path=/usr/bin/second ; argv[]=/usr/bin/second ; }',
    'Triggers=',
    '',
    'Id=tasks-backup.timer',
    'ActiveState=active',
    'SubState=waiting',
    'UnitFileState=enabled',
    'WorkingDirectory=',
    'ExecStart=',
    'Triggers=tasks-backup.service',
    '',
    'Id=idle.service',
    'ActiveState=inactive',
    'SubState=dead',
    'UnitFileState=disabled',
    'WorkingDirectory=',
    '',
    'Id=app-gnome-thing@autostart.service',
    'ActiveState=active',
    'UnitFileState=generated',
  ].join('\n');
  const units = parseUnitShow(show, 'system');
  expect(units).toEqual([
    {
      name: 'tasks-web.service',
      scope: 'system',
      state: 'active',
      sub: 'running',
      enabled: 'enabled',
      workingDirectory: '/srv/tasks/current',
      exec: '/srv/tasks/current/bin/web',
      triggers: undefined,
    },
    {
      name: 'tasks-backup.timer',
      scope: 'system',
      state: 'active',
      sub: 'waiting',
      enabled: 'enabled',
      workingDirectory: undefined,
      exec: undefined,
      triggers: 'tasks-backup.service',
    },
  ]);
  expect(JSON.stringify(units)).not.toContain('s3cret');
});

/** An invented tree: dev 1 is the root's file system, dev 2 a mount inside it. */
function fakeFs(tree: Record<string, { dev?: number; uid?: number; file?: boolean; marker?: string }>): WalkFs {
  const entry = (path: string) => tree[path];
  return {
    lstat: async (path) => {
      const e = entry(path);
      if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { dev: e.dev ?? 1, uid: e.uid ?? 1000, isDirectory: () => !e.file, isFile: () => Boolean(e.file) };
    },
    readdir: async (path) =>
      Object.keys(tree)
        .filter((p) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map((p) => ({ name: p.slice(path.length + 1), isDirectory: () => !tree[p]?.file })),
    readMarker: async (path) => entry(path)?.marker ?? '',
    realpath: async (path) => {
      if (!entry(path)) throw new Error('ENOENT');
      return path;
    },
  };
}

const tree = {
  '/srv': {},
  '/srv/tasks': {},
  '/srv/tasks/.git': {},
  '/srv/tasks/sub': {},
  '/srv/tasks/sub/.git': {},
  '/srv/group': {},
  '/srv/group/notes': {},
  '/srv/group/notes/.git': { file: true },
  '/srv/group/deep': {},
  '/srv/group/deep/er': {},
  '/srv/group/deep/er/.git': {},
  '/srv/.hidden': {},
  '/srv/.hidden/.git': {},
  '/srv/node_modules': {},
  '/srv/node_modules/.git': {},
  '/srv/site': {},
  '/srv/site/.keepwatch-app': { file: true, marker: 'site-builder\n' },
  '/srv/bad': {},
  '/srv/bad/.keepwatch-app': { file: true, marker: '../../etc' },
  '/srv/mnt': { dev: 2 },
  '/srv/mnt/repo': { dev: 2 },
  '/srv/mnt/repo/.git': { dev: 2 },
};

test('locations: repos and markers two levels down, never inside a repo, hidden, skipped or other-fs folders', async () => {
  const { found, truncated } = await findLocations(['/srv', '/missing'], {
    deadline: Date.now() + 5000,
    fs: fakeFs(tree),
  });
  expect(truncated).toBe(false);
  expect(found.map((f) => [f.path, f.git, f.marker])).toEqual([
    ['/srv/site', false, 'site-builder'],
    ['/srv/tasks', true, undefined],
    ['/srv/group/notes', true, undefined],
  ]);
});

test('locations: stop at the cap and at the deadline', async () => {
  const capped = await findLocations(['/srv'], { deadline: Date.now() + 5000, fs: fakeFs(tree), max: 1 });
  expect(capped).toMatchObject({ found: [{ path: '/srv/site' }], truncated: true });
  let clock = 0;
  const late = await findLocations(['/srv'], { deadline: 1, fs: fakeFs(tree), now: () => clock++ });
  expect(late.truncated).toBe(true);
  expect(late.found.length).toBeLessThan(3);
});

test('canonical remotes: host/owner/name without user, password, port or .git', () => {
  expect(canonicalRemote('git@github.com:Owner/Name.git')).toBe('github.com/Owner/Name');
  expect(canonicalRemote('https://user:tok3n@GitHub.com/owner/name.git')).toBe('github.com/owner/name');
  expect(canonicalRemote('ssh://git@git.example.test:2222/lab/tools/repo')).toBe('git.example.test/lab/tools/repo');
  expect(canonicalRemote('https://git.example.test/owner/name/')).toBe('git.example.test/owner/name');
  expect(canonicalRemote('/srv/git/repo.git')).toBeUndefined();
  expect(canonicalRemote('file:///srv/git/repo.git')).toBeUndefined();
  expect(canonicalRemote('ext::sh -c touch% /tmp/x')).toBeUndefined();
  expect(canonicalRemote('https://git.example.test/')).toBeUndefined();
});

test('git runs as the repo owner only: itself, through setpriv as root on Linux, else not at all', () => {
  const own = gitCommand({ git: '/usr/bin/git', uid: 1000, platform: 'linux' }, '/srv/tasks', 1000, ['status']);
  expect(own).toEqual([
    'git',
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-C',
    '/srv/tasks',
    'status',
  ]);
  const root = gitCommand({ git: '/usr/bin/git', uid: 0, platform: 'linux' }, '/srv/tasks', 1000, ['status']);
  expect(root?.slice(0, 6)).toEqual([
    'setpriv',
    '--reuid=1000',
    '--regid=1000',
    '--clear-groups',
    '--',
    '/usr/bin/git',
  ]);
  expect(gitCommand({ git: '/usr/bin/git', uid: 1001, platform: 'linux' }, '/srv/tasks', 1000, [])).toBeUndefined();
  expect(gitCommand({ git: '/usr/bin/git', uid: 0, platform: 'darwin' }, '/srv/tasks', 501, [])).toBeUndefined();
  expect(gitCommand({ uid: 1000, platform: 'linux' }, '/srv/tasks', 1000, [])).toBeUndefined();
});

const gitOut = (path: string) => ({
  [`git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false -C ${path} symbolic-ref`]:
    done('main\n'),
  [`git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false -C ${path} log`]: done(
    `${'b'.repeat(40)} 1767225600\n`,
  ),
  [`git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false -C ${path} config`]: done(
    'remote.backup.url /mnt/backup/tasks.git\nremote.origin.url https://bot:tok3n@git.example.test/lab/tasks.git\n',
  ),
  [`git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false -C ${path} status`]: done(' M a.ts\n'),
  [`git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false -C ${path} rev-list`]: done(
    `${'c'.repeat(40)}\n${'a'.repeat(40)}\n`,
  ),
});

test('git details: oldest root commit, origin as a canonical key, branch, time and dirty flag', async () => {
  const calls: string[][] = [];
  const run = fakeRun(gitOut('/srv/tasks'), calls);
  const cache = new Map<string, string>();
  const runner = { git: '/usr/bin/git', uid: 1000, platform: 'linux' as const };
  const found = { path: '/srv/tasks', root: '/srv', git: true, gitOwner: 1000 };
  const details = await gitDetails(run, runner, found, cache);
  expect(details).toEqual({
    rootCommit: 'a'.repeat(40),
    remote: 'git.example.test/lab/tasks',
    branch: 'main',
    lastCommit: '2026-01-01T00:00:00.000Z',
    dirty: true,
  });
  expect(JSON.stringify(details)).not.toContain('tok3n');
  // The root commit is cached by HEAD: the next scan doesn't walk history again.
  calls.length = 0;
  await gitDetails(run, runner, found, cache);
  expect(calls.some((argv) => argv.includes('rev-list'))).toBe(false);
  expect(await gitDetails(run, runner, { ...found, gitOwner: 0 }, cache)).toEqual({ gitSkipped: 'other owner' });
});

test('a scan sends units, locations and roots, hashes everything but the time, and lists what it skipped', async () => {
  const run = fakeRun({
    'systemctl list-units': done('tasks-web.service loaded active running Tasks\n'),
    'systemctl show': done('Id=tasks-web.service\nActiveState=active\nWorkingDirectory=/srv/tasks\n'),
    'systemctl --user list-units': { ok: true, code: 1, stdout: '' },
    ...gitOut('/srv/tasks'),
    ...gitOut('/srv/group/notes'),
  });
  const config = { units: true, composeDirs: false, roots: ['/srv'] };
  const scan = (now: string) =>
    scanInventory({
      run,
      config,
      platform: 'linux',
      uid: 1000,
      git: '/usr/bin/git',
      fs: fakeFs(tree),
      now: () => new Date(now),
    });
  const first = await scan('2026-01-01T10:00:00Z');
  expect(first.units?.map((u) => u.name)).toEqual(['tasks-web.service']);
  expect(first.locations?.map((l) => [l.path, l.remote, l.marker])).toEqual([
    ['/srv/site', undefined, 'site-builder'],
    ['/srv/tasks', 'git.example.test/lab/tasks', undefined],
    ['/srv/group/notes', 'git.example.test/lab/tasks', undefined],
  ]);
  expect(first.roots).toEqual(['/srv']);
  expect(first.skipped).toEqual([{ source: 'units', reason: 'user exit 1' }]);
  const second = await scan('2026-01-01T10:10:00Z');
  expect(second.hash).toBe(first.hash);
  expect(second.at).not.toBe(first.at);
  const { at: _at, hash, ...body } = first;
  expect(inventoryHash(body)).toBe(hash);
  expect(inventoryHash({ ...body, locations: [] })).not.toBe(hash);
  const mac = await scanInventory({ run, config: { ...config, roots: undefined }, platform: 'darwin', uid: 501 });
  expect(mac.skipped).toEqual([{ source: 'units', reason: 'Linux only' }]);
});

test('schedule: whole inventory after a change or a resend request, else only time and hash; hourly in full', async () => {
  let n = 0;
  const inventories = [
    { at: 't1', hash: 'h1', locations: [] },
    { at: 't2', hash: 'h1', locations: [] },
    { at: 't3', hash: 'h2', locations: [] },
  ];
  const schedule = new InventorySchedule(async () => inventories[Math.min(n++, 2)] as (typeof inventories)[0], 1000);
  expect(schedule.attach(0)).toBeUndefined();
  schedule.tick(0);
  await schedule.settle();
  const full = schedule.attach(0);
  expect(full).toEqual(inventories[0]);
  schedule.sent(full, 0);
  expect(schedule.attach(10)).toEqual({ at: 't1', hash: 'h1' });
  schedule.tick(500); // not due yet
  await schedule.settle();
  schedule.tick(1000);
  await schedule.settle();
  expect(schedule.attach(1000)).toEqual({ at: 't2', hash: 'h1' });
  schedule.resend();
  expect(schedule.attach(1000)).toEqual(inventories[1]);
  schedule.sent(schedule.attach(1000), 1000);
  expect(schedule.attach(6999)).toEqual({ at: 't2', hash: 'h1' });
  expect(schedule.attach(7000)).toEqual(inventories[1]);
  schedule.tick(2000);
  await schedule.settle();
  expect(schedule.attach(2000)).toEqual(inventories[2]);
});

test('compose folders: only with compose_dirs, and only that one extra label', async () => {
  const calls: string[][] = [];
  const run = fakeRun({}, calls);
  const options = { hostId: 'web-01', intervalSeconds: 60, since: new Date(0), now: new Date(0), interfaces: () => [] };
  await collect(run, options);
  expect(calls.find((argv) => argv[0] === 'docker')?.join(' ')).not.toContain('working_dir');
  calls.length = 0;
  const inventory = { at: '2026-01-01T00:00:00.000Z', hash: 'abcdefabcdefabcd' };
  const report = await collect(run, { ...options, composeDirs: true, inventory });
  const template = calls.find((argv) => argv[0] === 'docker')?.at(-1) ?? '';
  expect(template.match(/\.Label "/g)?.length).toBe(3);
  expect(template).toContain('com.docker.compose.project.working_dir');
  expect(report.inventory).toEqual(inventory);
  const parsed = parseDocker(
    [
      '{"id":"0123456789abcdef","name":"tasks-web","state":"running","ports":"","composeProject":"tasks","composeDir":"/srv/tasks"}',
      '{"id":"fedcba9876543210","name":"odd","state":"running","ports":"","composeDir":"../etc"}',
    ].join('\n'),
  );
  expect(parsed.map((c) => c.composeDir)).toEqual(['/srv/tasks', undefined]);
});

test('an oversized inventory is halved to fit the report cap and marked truncated', () => {
  const locations = Array.from({ length: 500 }, (_, i) => ({
    path: `/srv/${'x'.repeat(480)}/${i}`,
    root: '/srv',
    git: true,
  }));
  const report = fitReport({
    hostId: 'web-01',
    at: '2026-01-01T00:00:00.000Z',
    agent: '0.1.0',
    intervalSeconds: 60,
    inventory: { at: '2026-01-01T00:00:00.000Z', hash: 'abcdefabcdefabcd', locations },
  });
  expect(report.inventory?.truncated).toBe(true);
  expect(report.inventory?.locations?.length).toBeLessThan(500);
  expect(JSON.stringify(report).length).toBeLessThan(256 * 1024);
});

test('sendReport passes on the server asking for the whole inventory', async () => {
  const config = { url: 'https://keepwatch.example.test', hostId: 'web-01', token: 'x', intervalSeconds: 60 };
  const report = { hostId: 'web-01', at: '2026-01-01T00:00:00.000Z', agent: '0.1.0', intervalSeconds: 60 };
  const answer = (headers: Record<string, string>) =>
    (async () => new Response(null, { status: 204, headers })) as unknown as typeof fetch;
  expect(await sendReport(config, report, answer({ 'keepwatch-inventory': 'resend' }))).toEqual({
    status: 204,
    resend: true,
  });
  expect(await sendReport(config, report, answer({}))).toEqual({ status: 204, resend: false });
});
