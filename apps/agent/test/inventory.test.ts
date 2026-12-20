import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  limits,
  parseInventoryConfig,
  parsePasswd,
  parsePasswdNames,
  parseUnitList,
  parseUnitShow,
  type RootCommits,
  readUnits,
  scanInventory,
  type UserUnitsFs,
  unitListArgv,
  unitShowArgv,
  userUnitsFsAt,
  type WalkFs,
  walkFs,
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

/** An invented tree: dev 1 is the root's file system, dev 2 a mount inside it. Inodes number the paths. */
function fakeFs(
  tree: Record<string, { dev?: number; uid?: number; file?: boolean; marker?: string; link?: boolean }>,
): WalkFs {
  const entry = (path: string) => tree[path];
  const ino = (path: string) => Object.keys(tree).indexOf(path) + 1;
  return {
    lstat: async (path) => {
      const e = entry(path);
      if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return {
        dev: e.dev ?? 1,
        ino: ino(path),
        uid: e.uid ?? 1000,
        isDirectory: () => !e.file && !e.link,
        isFile: () => Boolean(e.file),
      };
    },
    readdir: async (path, expected, max) => {
      if (expected.ino !== ino(path)) throw Error('Folder changed');
      const entries = Object.keys(tree)
        .filter((p) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map((p) => ({ name: p.slice(path.length + 1), isDirectory: () => !tree[p]?.file }));
      return { entries: entries.slice(0, max), more: entries.length > max };
    },
    readMarker: async (path) => {
      const e = entry(path);
      if (!e?.file) throw Error('Not a file');
      return e.marker ?? '';
    },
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
  // The owner's real primary group from passwd, never the uid as a gid.
  const gidOf = (uid: number) => (uid === 1000 ? 100 : undefined);
  const root = gitCommand({ git: '/usr/bin/git', uid: 0, platform: 'linux', gidOf }, '/srv/tasks', 1000, ['status']);
  expect(root?.slice(0, 7)).toEqual([
    'setpriv',
    '--reuid=1000',
    '--regid=100',
    '--clear-groups',
    '--reset-env',
    '--',
    '/usr/bin/git',
  ]);
  // An owner passwd doesn't know: no git at all.
  expect(gitCommand({ git: '/usr/bin/git', uid: 0, platform: 'linux', gidOf }, '/srv/tasks', 1001, [])).toBeUndefined();
  expect(gitCommand({ git: '/usr/bin/git', uid: 0, platform: 'linux' }, '/srv/tasks', 1000, [])).toBeUndefined();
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
  const cache: RootCommits = new Map();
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
  // One cache entry per path: a new HEAD replaces the old one.
  expect([...cache.keys()]).toEqual(['/srv/tasks']);
});

test('as root, git status never runs on a root-owned repo: dirty is null', async () => {
  const calls: string[][] = [];
  const run = fakeRun(gitOut('/srv/tasks'), calls);
  const runner = { git: '/usr/bin/git', uid: 0, platform: 'linux' as const };
  const details = await gitDetails(
    run,
    runner,
    { path: '/srv/tasks', root: '/srv', git: true, gitOwner: 0 },
    new Map(),
  );
  expect(details.dirty).toBeNull();
  expect(details.branch).toBe('main');
  expect(calls.some((argv) => argv.includes('status'))).toBe(false);
});

test('passwd: uid to primary gid, first entry wins, junk ignored', () => {
  const users = parsePasswd(
    'root:x:0:0:root:/root:/bin/sh\nada:x:1000:100::/home/ada:/bin/sh\nada2:x:1000:5::/:/\nbad:x:z:1::/:/\n',
  );
  expect([...users]).toEqual([
    [0, 0],
    [1000, 100],
  ]);
});

test('locations: a wide folder is cut off, not enumerated, and the deadline is checked inside it', async () => {
  const wide: Record<string, { file?: boolean }> = { '/w': {} };
  for (let i = 0; i < limits.entries + 10; i++) wide[`/w/d${String(i).padStart(5, '0')}`] = {};
  const cut = await findLocations(['/w'], { deadline: Date.now() + 60_000, fs: fakeFs(wide), depth: 1 });
  expect(cut.truncated).toBe(true);
  let clock = 0;
  const late = await findLocations(['/w'], { deadline: 5, fs: fakeFs(wide), depth: 1, now: () => clock++ });
  expect(late.truncated).toBe(true);
  expect(clock).toBeLessThan(20);
});

test('locations: a marker that is a symlink is not read', async () => {
  const linked = { '/l': {}, '/l/app': {}, '/l/app/.keepwatch-app': { link: true, marker: 'stolen' } };
  expect((await findLocations(['/l'], { deadline: Date.now() + 5000, fs: fakeFs(linked) })).found).toEqual([]);
});

test('the real walk refuses a folder swapped for a symlink, and reads markers bounded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-walk-'));
  try {
    await mkdir(join(dir, 'real'));
    const before = await walkFs.lstat(join(dir, 'real'));
    await rename(join(dir, 'real'), join(dir, 'moved'));
    await symlink(join(dir, 'moved'), join(dir, 'real'));
    await expect(walkFs.readdir(join(dir, 'real'), before, 10)).rejects.toThrow();
    await writeFile(join(dir, 'marker'), `${'m'.repeat(10_000)}`);
    expect((await walkFs.readMarker(join(dir, 'marker'))).length).toBe(256);
    await symlink(join(dir, 'marker'), join(dir, 'marker-link'));
    await expect(walkFs.readMarker(join(dir, 'marker-link'))).rejects.toThrow();
    const ok = await walkFs.readdir(join(dir, 'moved'), await walkFs.lstat(join(dir, 'moved')), 10);
    expect(ok).toEqual({ entries: [], more: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a path the server would refuse is left out and counted, not sent', async () => {
  const long = `/srv/${'x'.repeat(520)}`;
  const odd = {
    '/srv': {},
    [long]: {},
    [`${long}/.keepwatch-app`]: { file: true, marker: 'odd' },
    '/srv/ok': {},
    '/srv/ok/.keepwatch-app': { file: true, marker: 'ok' },
  };
  const scan = await scanInventory({
    run: fakeRun({}),
    config: { units: false, composeDirs: false, roots: ['/srv'] },
    platform: 'linux',
    uid: 1000,
    fs: fakeFs(odd),
  });
  expect(scan.locations?.map((l) => l.path)).toEqual(['/srv/ok']);
  expect(scan.skipped).toEqual([{ source: 'locations', reason: '1 paths too long or with control characters' }]);
});

test('a trimmed inventory is sent under its own hash, and acked as the scan it came from', async () => {
  const locations = Array.from({ length: 800 }, (_, i) => ({
    path: `/srv/${'p'.repeat(400)}${i}`,
    root: '/srv',
    git: false,
  }));
  const body = { roots: ['/srv'], locations };
  const inventory = { at: '2026-01-01T00:00:00.000Z', hash: inventoryHash(body), ...body };
  const fitted = fitReport({ hostId: 'h', intervalSeconds: 60, inventory } as Parameters<typeof fitReport>[0]);
  expect(fitted.inventory?.truncated).toBe(true);
  const { at: _at, hash, ...sent } = fitted.inventory ?? inventory;
  expect(hash).toBe(inventoryHash(sent));
  expect(hash).not.toBe(inventory.hash);
  const schedule = new InventorySchedule(async () => inventory, 1000);
  schedule.tick(0);
  await schedule.settle();
  schedule.attach(0);
  schedule.sent(fitted.inventory, 0);
  // Unchanged scan: a hash-only report names the hash the server has.
  expect(schedule.attach(10)).toEqual({ at: inventory.at, hash });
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

/* ------------------------------------------------------------ user units */

const userShow = (name: string, dir: string) =>
  `Id=${name}\nActiveState=active\nSubState=running\nUnitFileState=enabled\nWorkingDirectory=${dir}\nExecStart={ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 secret.py --token x ; ignore_errors=no }\n`;

const users = (lingering: string[], running: number[]): UserUnitsFs => ({
  lingering: async (max) => lingering.slice(0, max),
  managerRuns: async (uid) => running.includes(uid),
});

test('user_units config: off by default, lingering, or a list of plain user names', () => {
  expect(parseInventoryConfig({ units: true }, 'linux')?.userUnits).toBeUndefined();
  expect(parseInventoryConfig({ units: true, user_units: false }, 'linux')?.userUnits).toBeUndefined();
  expect(parseInventoryConfig({ units: true, user_units: 'lingering' }, 'linux')?.userUnits).toBe('lingering');
  expect(parseInventoryConfig({ units: true, user_units: ['dev', 'deploy', 'dev'] }, 'linux')?.userUnits).toEqual([
    'dev',
    'deploy',
  ]);
  for (const bad of ['all', true, ['Dev'], ['dev; rm'], ['-dev'], ['a'.repeat(40)], [1]])
    expect(() => parseInventoryConfig({ user_units: bad }, 'linux')).toThrow('user_units');
});

test('user units: argv reaches each user through the system bus, never their env', () => {
  expect(unitListArgv(true, 'dev')).toEqual([
    'systemctl',
    '--machine=dev@',
    '--user',
    'list-units',
    '--all',
    '--type=service,timer',
    '--no-legend',
    '--plain',
    '--no-pager',
  ]);
  expect(unitShowArgv(false, ['a.service'], 'dev').slice(0, 4)).toEqual([
    'systemctl',
    '--machine=dev@',
    '--user',
    'show',
  ]);
  expect(unitListArgv(false)).toEqual(unitListArgv(false, undefined));
  expect(unitListArgv(false).includes('--user')).toBe(false);
});

test('as root, lingering users with a running manager are read, each unit carries its user', async () => {
  const calls: string[][] = [];
  const run = fakeRun(
    {
      'systemctl list-units': done(
        'nginx.service loaded active running Web\nuser@1000.service loaded active running U\n',
      ),
      'systemctl show': done('Id=nginx.service\nActiveState=active\nUnitFileState=enabled\n'),
      'systemctl --machine=dev@ --user list-units': done(
        'history-pack.service loaded inactive dead Pack\npublish-ocr.timer loaded active waiting Publish\n',
      ),
      'systemctl --machine=dev@ --user show': done(
        `${userShow('history-pack.service', '/home/dev/history')}\nId=publish-ocr.timer\nActiveState=active\nSubState=waiting\nUnitFileState=enabled\nTriggers=publish-ocr.service\n`,
      ),
      'systemctl --machine=ops@ --user list-units': done('nginx.service loaded active running Same name\n'),
      'systemctl --machine=ops@ --user show': done(userShow('nginx.service', '/home/ops/web')),
    },
    calls,
  );
  const read = await readUnits(run, {
    root: true,
    users: 'lingering',
    uids: new Map([
      ['dev', 1000],
      ['ops', 1001],
      ['idle', 1002],
    ]),
    // `ghost` lingers but passwd doesn't know it; `idle` has no manager; `Bad.Name` is never a user name.
    fs: users(['ops', 'dev', 'idle', 'ghost', 'Bad.Name'], [1000, 1001]),
  });
  expect(read.units.map((u) => [u.scope, u.user, u.name])).toEqual([
    ['system', undefined, 'nginx.service'],
    ['user', 'dev', 'history-pack.service'],
    ['user', 'dev', 'publish-ocr.timer'],
    ['user', 'ops', 'nginx.service'],
  ]);
  const pack = read.units.find((u) => u.name === 'history-pack.service');
  expect(pack).toMatchObject({ workingDirectory: '/home/dev/history', exec: '/usr/bin/python3', enabled: 'enabled' });
  expect(JSON.stringify(read)).not.toContain('secret.py');
  expect(read.unitUsers).toEqual(['dev', 'ops']);
  expect(read.skipped).toEqual(['1 users not in passwd', '1 users skipped (no manager running)']);
  // Only users passwd lists and whose manager runs are asked; never `--user` without `--machine` as root.
  expect(calls.filter((c) => c.includes('--user')).every((c) => /^--machine=(dev|ops)@$/.test(c[1] ?? ''))).toBe(true);
});

test('as root, named users only, a failed read is counted, and without user_units nothing but system units', async () => {
  const run = fakeRun({
    'systemctl list-units': done(''),
    'systemctl --machine=dev@ --user list-units': { ok: false, reason: 'timed out' },
  });
  const uids = new Map([['dev', 1000]]);
  const read = await readUnits(run, { root: true, users: ['dev'], uids, fs: users(['other'], [1000]) });
  expect(read.units).toEqual([]);
  expect(read.unitUsers).toBeUndefined();
  expect(read.skipped).toEqual(["1 users' units not read"]);
  const calls: string[][] = [];
  await readUnits(fakeRun({ 'systemctl list-units': done('') }, calls), {
    root: true,
    uids,
    fs: users(['dev'], [1000]),
  });
  expect(calls).toEqual([unitListArgv(false)]);
});

test('user units are bounded per user and in all, and a cut user no longer counts as read in full', async () => {
  const many = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}.service loaded active running x`).join(
      '\n',
    );
  const shows = (n: number, prefix: string) =>
    Array.from(
      { length: n },
      (_, i) => `Id=${prefix}-${String(i).padStart(3, '0')}.service\nActiveState=active\n`,
    ).join('\n');
  const outputs: Record<string, ReturnType<typeof done>> = {
    'systemctl list-units': done(many(350, 'web')),
    'systemctl show': done(shows(350, 'web')),
    'systemctl --machine=big@ --user list-units': done(many(150, 'big')),
    'systemctl --machine=big@ --user show': done(shows(limits.userUnits, 'big')),
    'systemctl --machine=dev@ --user list-units': done(many(3, 'dev')),
    'systemctl --machine=dev@ --user show': done(shows(3, 'dev')),
  };
  const read = await readUnits(fakeRun(outputs), {
    root: true,
    users: ['big', 'dev'],
    uids: new Map([
      ['big', 1000],
      ['dev', 1001],
    ]),
    fs: users([], [1000, 1001]),
  });
  expect(read.units).toHaveLength(limits.units);
  expect(read.units.filter((u) => u.scope === 'system')).toHaveLength(350);
  // big lists 150: only 100 are shown, and the total cut takes the rest of big's and all of dev's.
  expect(read.unitUsers).toBeUndefined();
  expect(read.skipped).toEqual(['1 users with over 100 units', '53 units over the limit']);
});

test('as a user, its own units carry its name; macOS reads no units at all', async () => {
  const run = fakeRun({
    'systemctl list-units': done(''),
    'systemctl --user list-units': done('notes.service loaded active running Notes\n'),
    'systemctl --user show': done(userShow('notes.service', '/home/dev/notes')),
  });
  const scan = await scanInventory({
    run,
    config: { units: true, composeDirs: false, userUnits: ['other'] },
    platform: 'linux',
    uid: 1000,
    self: 'dev',
  });
  expect(scan.units?.map((u) => [u.scope, u.user, u.name])).toEqual([['user', 'dev', 'notes.service']]);
  expect(scan.unitUsers).toEqual(['dev']);
  const calls: string[][] = [];
  const mac = await scanInventory({
    run: fakeRun({}, calls),
    config: { units: true, composeDirs: false, userUnits: 'lingering' },
    platform: 'darwin',
    uid: 0,
  });
  expect(calls).toEqual([]);
  expect(mac.units).toBeUndefined();
  expect(mac.unitUsers).toBeUndefined();
});

test('a root scan with user_units reads passwd names and sends unitUsers under the hash', async () => {
  const run = fakeRun({
    'systemctl list-units': done(''),
    'systemctl --machine=dev@ --user list-units': done('notes.service loaded active running Notes\n'),
    'systemctl --machine=dev@ --user show': done(userShow('notes.service', '/home/dev/notes')),
  });
  const scan = await scanInventory({
    run,
    config: { units: true, composeDirs: false, userUnits: 'lingering' },
    platform: 'linux',
    uid: 0,
    uids: parsePasswdNames('root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\n'),
    userUnitsFs: users(['dev'], [1000]),
  });
  expect(scan.units?.[0]).toMatchObject({ scope: 'user', user: 'dev', name: 'notes.service' });
  expect(scan.unitUsers).toEqual(['dev']);
  const { at: _at, hash, ...body } = scan;
  expect(inventoryHash(body)).toBe(hash);
  expect(inventoryHash({ ...body, unitUsers: undefined })).not.toBe(hash);
});

test('passwd names: plain login names only, first entry wins', () => {
  const names = parsePasswdNames(
    'root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\ndev:x:2000:2000::/x:/bin/sh\nWeird.Name:x:5:5::/:/bin/sh\nbad:x:nope:1::/:/bin/sh\n',
  );
  expect([...names]).toEqual([
    ['root', 0],
    ['dev', 1000],
  ]);
});

test("as root, root's own user units only when the list names root: lingering leaves them out", async () => {
  const calls: string[][] = [];
  const run = fakeRun(
    {
      'systemctl list-units': done(''),
      'systemctl --machine=dev@ --user list-units': done('a.service loaded active running A\n'),
      'systemctl --machine=dev@ --user show': done(userShow('a.service', '/home/dev/a')),
      'systemctl --machine=root@ --user list-units': done('r.service loaded active running R\n'),
      'systemctl --machine=root@ --user show': done(userShow('r.service', '/root/r')),
      'systemctl --machine=toor@ --user list-units': done('t.service loaded active running T\n'),
      'systemctl --machine=toor@ --user show': done(userShow('t.service', '/root/t')),
    },
    calls,
  );
  const uids = new Map([
    ['root', 0],
    ['toor', 0],
    ['dev', 1000],
  ]);
  const fs = users(['root', 'toor', 'dev'], [0, 1000]);
  const lingering = await readUnits(run, { root: true, users: 'lingering', uids, fs });
  expect(lingering.units.map((u) => u.user)).toEqual(['dev']);
  expect(lingering.unitUsers).toEqual(['dev']);
  expect(lingering.skipped).toEqual([]);
  expect(calls.some((c) => c[1] === '--machine=root@' || c[1] === '--machine=toor@')).toBe(false);
  const listed = await readUnits(run, { root: true, users: ['root', 'dev'], uids, fs });
  expect(listed.units.map((u) => [u.user, u.name])).toEqual([
    ['dev', 'a.service'],
    ['root', 'r.service'],
  ]);
  expect(listed.unitUsers).toEqual(['dev', 'root']);
});

test('lingering users: the files in the linger folder; a runtime folder counts only when its user owns it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-linger-'));
  try {
    await mkdir(join(dir, 'linger'));
    await mkdir(join(dir, 'run'));
    await writeFile(join(dir, 'linger', 'dev'), '');
    await writeFile(join(dir, 'linger', 'ops'), '');
    await mkdir(join(dir, 'linger', 'not-a-user'));
    const uid = process.getuid?.() ?? 0;
    await mkdir(join(dir, 'run', String(uid)));
    const fs = userUnitsFsAt(join(dir, 'linger'), join(dir, 'run'));
    expect((await fs.lingering(10)).sort()).toEqual(['dev', 'ops']);
    expect(await fs.lingering(1)).toHaveLength(1);
    expect(await fs.managerRuns(uid)).toBe(true);
    expect(await fs.managerRuns(uid + 1)).toBe(false);
    await writeFile(join(dir, 'run', String(uid + 2)), '');
    expect(await fs.managerRuns(uid + 2)).toBe(false);
    await expect(userUnitsFsAt(join(dir, 'missing')).lingering(10)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
