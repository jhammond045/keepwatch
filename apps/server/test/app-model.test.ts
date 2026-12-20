import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FleetApplication,
  type FleetAppsState,
  type FleetAppView,
  type HostInventory,
  type HostLocation,
  parseUnitRef,
  type ServiceSummary,
  type T3Project,
} from '@keepwatch/shared';
import { createApi } from '../src/api';
import { type AppModelInput, linkKey, MemoryAppState, missingAfterMs, movedForMs, resolveApps } from '../src/app-model';
import { parseConfig } from '../src/config';
import { validateInventory } from '../src/fleet';
import { InventoryStore } from '../src/store/inventory';
import { Keepwatch } from '../src/store/snapshot';

const dir = mkdtempSync(join(tmpdir(), 'kw-app-model-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const now = Date.parse('2026-03-01T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const root = 'a'.repeat(40);

const host = (
  hostId: string,
  locations: Partial<HostLocation>[],
  extra: Partial<HostInventory> = {},
): HostInventory => ({
  hostId,
  at: iso(now),
  receivedAt: iso(now),
  seen: iso(now),
  hash: `h-${hostId}`,
  roots: ['/home/dev/src', '/srv'],
  units: [],
  locations: locations.map((l) => ({ path: '/', root: '/home/dev/src', git: true, ...l })),
  ...extra,
});

const app = (extra: Partial<FleetApplication> = {}): FleetApplication => ({
  id: 'shop',
  name: 'Shop',
  host: 'alpha',
  services: [],
  dependsOn: [],
  ...extra,
});

const input = (extra: Partial<AppModelInput> = {}): AppModelInput => ({
  inventory: { devices: [], applications: [] },
  hosts: [],
  services: [],
  t3Projects: [],
  t3Environments: [],
  apps: [],
  monitors: [],
  now,
  ...extra,
});

const t3 = (extra: Partial<T3Project> = {}): T3Project => ({
  server: 't3',
  environmentId: 'env-a',
  projectId: 'p1',
  title: 'shop',
  workspaceRoot: '/home/dev/src/shop',
  key: 'git.example.test/team/shop',
  link: 'https://t3.example.test/projects/git.example.test%2Fteam%2Fshop',
  checkoutLink: 'https://t3.example.test/settings/projects?project=x',
  ...extra,
});
const envs = [
  { server: 't3', environmentId: 'env-a', local: true, hostId: 'alpha', projects: 1 },
  { server: 't3', environmentId: 'env-b', local: false, hostId: 'beta', projects: 1 },
];

const only = (state: FleetAppsState, id = 'shop') => state.apps.find((a) => a.id === id) as FleetAppView;
const dirLink = { role: 'source' as const, kind: 'directory' as const, host: 'alpha', path: '/home/dev/src/shop' };

test('a directory link resolves where it is written, and learns the repo it holds', () => {
  const store = new MemoryAppState();
  const hosts = [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root, branch: 'main', dirty: true }])];
  const inventory = { devices: [], applications: [app({ code: [dirLink] })] };
  const view = only(resolveApps(input({ inventory, hosts }), store));
  expect(view.code[0]).toMatchObject({ state: 'ok', copies: [{ hostId: 'alpha', branch: 'main', primary: true }] });
  expect(store.linkState('shop', linkKey(dirLink))).toMatchObject({ identity: { rootCommit: root } });
  expect(view.events).toEqual([]);
});

test('identity order: a T3 project id beats a root commit, which beats a marker, which beats the path', () => {
  const store = new MemoryAppState();
  const hosts = [
    host('alpha', [
      { path: '/home/dev/src/shop', rootCommit: root, marker: 'shop' },
      { path: '/home/dev/src/shop-copy', rootCommit: root },
      { path: '/srv/shop', marker: 'shop', git: false },
      { path: '/srv/plain', git: false },
    ]),
  ];
  const projects = [t3()];
  const byT3 = { role: 'source' as const, kind: 't3-project' as const, environmentId: 'env-a', projectId: 'p1' };
  const byRoot = { ...dirLink, rootCommit: root };
  const byMarker = {
    role: 'deploy' as const,
    kind: 'directory' as const,
    host: 'alpha',
    path: '/srv/x',
    marker: 'shop',
  };
  const byPath = { role: 'data' as const, kind: 'directory' as const, host: 'alpha', path: '/srv/plain' };
  const inventory = { devices: [], applications: [app({ code: [byT3, byRoot, byMarker, byPath] })] };
  const view = only(resolveApps(input({ inventory, hosts, t3Projects: projects, t3Environments: envs }), store));
  expect(view.code[0]?.copies.map((c) => c.path)).toEqual(['/home/dev/src/shop']);
  expect(view.code[0]?.t3).toMatchObject({ key: 'git.example.test/team/shop' });
  expect(view.code[1]?.copies.map((c) => c.path)).toEqual(['/home/dev/src/shop', '/home/dev/src/shop-copy']);
  expect(view.code[1]?.state).toBe('copies');
  expect(view.code[2]?.copies.map((c) => c.path)).toEqual(['/home/dev/src/shop', '/srv/shop']);
  expect(view.code[3]?.copies.map((c) => c.path)).toEqual(['/srv/plain']);
});

test('copies list every clone with one primary: the last place, else the written host', () => {
  const store = new MemoryAppState();
  const hosts = [
    host('beta', [{ path: '/home/dev/src/shop', rootCommit: root }]),
    host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }]),
  ];
  const inventory = { devices: [], applications: [app({ code: [{ ...dirLink, rootCommit: root }] })] };
  const view = only(resolveApps(input({ inventory, hosts }), store));
  expect(view.code[0]?.state).toBe('copies');
  expect(view.code[0]?.copies.filter((c) => c.primary).map((c) => c.hostId)).toEqual(['alpha']);
});

test('a folder that moves on its host is followed, with an event and an info finding for a day', () => {
  const store = new MemoryAppState();
  const inventory = { devices: [], applications: [app({ code: [dirLink] })] };
  resolveApps(input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }), store);
  const moved = [host('alpha', [{ path: '/home/dev/src/archive/shop', rootCommit: root }])];
  const result = resolveApps(input({ inventory, hosts: moved, now: now + 1000 }), store);
  const view = only(result);
  expect(view.code[0]).toMatchObject({
    state: 'moved',
    moved: { from: 'alpha:/home/dev/src/shop', to: 'alpha:/home/dev/src/archive/shop' },
    copies: [{ path: '/home/dev/src/archive/shop', primary: true }],
  });
  expect(view.events.map((e) => e.kind)).toEqual(['moved']);
  expect(result.findings.filter((f) => f.id.startsWith('app:'))).toEqual([
    expect.objectContaining({ id: 'app:moved:shop:0', severity: 'info', link: { page: 'application', id: 'shop' } }),
  ]);
  // Seen again: no second event. A day later: just ok.
  resolveApps(input({ inventory, hosts: moved, now: now + 2000 }), store);
  expect(store.events('shop')).toHaveLength(1);
  const later = resolveApps(
    input({
      inventory,
      hosts: [{ ...moved[0], seen: iso(now + movedForMs + 5000) } as HostInventory],
      now: now + movedForMs + 5000,
    }),
    store,
  );
  expect(only(later).code[0]?.state).toBe('ok');
  expect(later.findings.filter((f) => f.id.startsWith('app:'))).toEqual([]);
});

test('a folder found away from where it was written on first sight counts as moved', () => {
  const store = new MemoryAppState();
  const link = { ...dirLink, path: '/home/dev/old/shop', rootCommit: root };
  const inventory = { devices: [], applications: [app({ code: [link] })] };
  const view = only(
    resolveApps(
      input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }),
      store,
    ),
  );
  expect(view.code[0]).toMatchObject({ state: 'moved', moved: { from: 'alpha:/home/dev/old/shop' } });
});

test('a repo that moves to another host is followed across hosts', () => {
  const store = new MemoryAppState();
  const inventory = { devices: [], applications: [app({ code: [dirLink] })] };
  resolveApps(input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }), store);
  const hosts = [host('alpha', []), host('beta', [{ path: '/srv/shop', rootCommit: root }])];
  const view = only(resolveApps(input({ inventory, hosts, now: now + 1000 }), store));
  expect(view.code[0]).toMatchObject({ state: 'moved', moved: { to: 'beta:/srv/shop' } });
});

test('a T3 checkout the agent covers but no longer sees is found by its root commit instead', () => {
  const store = new MemoryAppState();
  const link = { role: 'source' as const, kind: 't3-project' as const, environmentId: 'env-a', projectId: 'p1' };
  const inventory = { devices: [], applications: [app({ code: [link] })] };
  const before = [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])];
  resolveApps(input({ inventory, hosts: before, t3Projects: [t3()], t3Environments: envs }), store);
  const after = [host('alpha', [{ path: '/home/dev/src/new/shop', rootCommit: root }])];
  const view = only(
    resolveApps(input({ inventory, hosts: after, t3Projects: [t3()], t3Environments: envs, now: now + 1 }), store),
  );
  expect(view.code[0]).toMatchObject({ state: 'moved', copies: [{ path: '/home/dev/src/new/shop' }] });
});

test('code gone for over an hour is missing (a warning), keeps its link, and coming back is an event', () => {
  const store = new MemoryAppState();
  const inventory = { devices: [], applications: [app({ code: [dirLink] })] };
  resolveApps(input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }), store);
  const empty = (at: number) => [host('alpha', [], { seen: iso(at) })];
  const soon = resolveApps(input({ inventory, hosts: empty(now + 1000), now: now + 1000 }), store);
  expect(only(soon).code[0]?.state).toBe('unknown');
  expect(soon.findings).toEqual([]);
  const late = now + 1000 + missingAfterMs + 1;
  const gone = resolveApps(input({ inventory, hosts: empty(late), now: late }), store);
  expect(only(gone).code[0]).toMatchObject({ state: 'missing', label: 'alpha:/home/dev/src/shop' });
  expect(gone.findings).toEqual([expect.objectContaining({ id: 'app:missing:shop:0', severity: 'warn' })]);
  const back = [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }], { seen: iso(late + 1) })];
  expect(only(resolveApps(input({ inventory, hosts: back, now: late + 1 }), store)).code[0]?.state).toBe('ok');
  expect(store.events('shop').map((e) => e.kind)).toEqual(['found', 'missing']);
});

test('code on a host whose agent is silent or does not scan there is unknown, never missing', () => {
  const store = new MemoryAppState();
  const inventory = { devices: [], applications: [app({ code: [{ ...dirLink, path: '/opt/shop' }] })] };
  const late = now + 3 * missingAfterMs;
  for (const at of [now, late])
    resolveApps(input({ inventory, hosts: [host('alpha', [], { seen: iso(at) })], now: at }), store);
  const view = only(
    resolveApps(input({ inventory, hosts: [host('alpha', [], { seen: iso(late) })], now: late }), store),
  );
  expect(view.code[0]?.state).toBe('unknown');
});

test('absence only counts from a complete scan that would have found the folder', () => {
  const late = now + 3 * missingAfterMs;
  const check = (path: string, extra: Partial<HostInventory> = {}, locations: Partial<HostLocation>[] = []) => {
    const store = new MemoryAppState();
    const link = { ...dirLink, path };
    const inventory = { devices: [], applications: [app({ code: [link] })] };
    resolveApps(input({ inventory, hosts: [host('alpha', [{ path, rootCommit: root }])] }), store);
    let view: FleetAppView | undefined;
    for (const at of [now + 1, late])
      view = only(
        resolveApps(
          input({ inventory, hosts: [host('alpha', locations, { seen: iso(at), ...extra })], now: at }),
          store,
        ),
      );
    return view?.code[0]?.state;
  };
  // A complete scan that would have found it: missing.
  expect(check('/home/dev/src/shop')).toBe('missing');
  // A cut-off scan, a skipped walk, or a scan with no locations at all says nothing.
  expect(check('/home/dev/src/shop', { truncated: true })).toBe('unknown');
  expect(check('/home/dev/src/shop', { skipped: [{ source: 'locations', reason: 'timeout' }] })).toBe('unknown');
  expect(check('/home/dev/src/shop', { locations: undefined })).toBe('unknown');
  // Deeper than the walk goes, or behind a hidden or skipped folder, or inside another repo: never looked.
  expect(check('/home/dev/src/a/b/shop')).toBe('unknown');
  expect(check('/home/dev/src/.cache/shop')).toBe('unknown');
  expect(check('/home/dev/src/node_modules/shop')).toBe('unknown');
  expect(check('/home/dev/src/mono/shop', {}, [{ path: '/home/dev/src/mono', rootCommit: 'c'.repeat(40) }])).toBe(
    'unknown',
  );
});

test('an offline host restarts the missing clock: only absence confirmed now ages a link', () => {
  const store = new MemoryAppState();
  const inventory = { devices: [], applications: [app({ code: [dirLink] })] };
  resolveApps(input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }), store);
  // Seen gone once, then the agent goes quiet for hours.
  resolveApps(input({ inventory, hosts: [host('alpha', [], { seen: iso(now + 1) })], now: now + 1 }), store);
  const quiet = now + 5 * missingAfterMs;
  const offline = only(
    resolveApps(input({ inventory, hosts: [host('alpha', [], { seen: iso(now + 1) })], now: quiet }), store),
  );
  expect(offline.code[0]?.state).toBe('unknown');
  expect(offline.code[0]?.goneSince).toBeUndefined();
  // Back online and still gone: the hour starts again, it is not missing at once.
  const back = only(
    resolveApps(input({ inventory, hosts: [host('alpha', [], { seen: iso(quiet + 1) })], now: quiet + 1 }), store),
  );
  expect(back.code[0]?.state).toBe('unknown');
  expect(back.code[0]?.goneSince).toBe(iso(quiet + 1));
});

test('a T3 link is missing only while its own environment is read in full by a working server', () => {
  const link = { role: 'source' as const, kind: 't3-project' as const, environmentId: 'env-c', projectId: 'p9' };
  const inventory = { devices: [], applications: [app({ code: [link] })] };
  const env = { server: 't3', environmentId: 'env-c', local: false, projects: 1 };
  const project = t3({ environmentId: 'env-c', projectId: 'p9', workspaceRoot: '/work/shop' });
  const late = now + 3 * missingAfterMs;
  const run = (environments: AppModelInput['t3Environments'], servers?: AppModelInput['t3Servers']) => {
    const store = new MemoryAppState();
    resolveApps(input({ inventory, t3Projects: [project], t3Environments: [env] }), store);
    let view: FleetAppView | undefined;
    for (const at of [now + 1, late])
      view = only(resolveApps(input({ inventory, t3Environments: environments, t3Servers: servers, now: at }), store));
    return view?.code[0]?.state;
  };
  expect(run([env])).toBe('missing');
  // Its environment unreachable (stale), gone from the read, or its server failing: unknown, however long.
  expect(run([{ ...env, stale: true }])).toBe('unknown');
  expect(run([{ ...envs[0], environmentId: 'env-a' } as AppModelInput['t3Environments'][number]])).toBe('unknown');
  expect(run([env], [{ id: 't3', readAt: iso(late), error: 'T3 Code unreachable' }])).toBe('unknown');
  // Another environment being stale doesn't matter.
  expect(run([env, { ...env, environmentId: 'env-d', stale: true }], [{ id: 't3', readAt: iso(late) }])).toBe(
    'missing',
  );
});

test('two environments with no known host keep their own checkouts, even at the same path', () => {
  const store = new MemoryAppState();
  const environments = [
    { server: 't3', environmentId: 'env-x', local: false, projects: 1 },
    { server: 't3', environmentId: 'env-y', local: false, projects: 1 },
  ];
  const projects = [
    t3({ environmentId: 'env-x', projectId: 'px', workspaceRoot: '/work/shop', title: 'shop-x' }),
    t3({
      environmentId: 'env-y',
      projectId: 'py',
      workspaceRoot: '/work/shop',
      title: 'shop-y',
      key: 'git.example.test/team/other',
    }),
  ];
  const link = (environmentId: string, projectId: string) => ({
    role: 'source' as const,
    kind: 't3-project' as const,
    environmentId,
    projectId,
  });
  const inventory = { devices: [], applications: [app({ code: [link('env-y', 'py'), link('env-x', 'px')] })] };
  const view = only(resolveApps(input({ inventory, t3Projects: projects, t3Environments: environments }), store));
  expect(view.code[1]?.copies).toEqual([
    expect.objectContaining({ t3: expect.objectContaining({ environmentId: 'env-x', projectId: 'px' }) }),
  ]);
  expect(view.code[0]?.copies).toEqual([
    expect.objectContaining({
      path: '/work/shop',
      t3: expect.objectContaining({ environmentId: 'env-y', projectId: 'py' }),
    }),
  ]);
});

test('a T3 key never follows a checkout the agent covers but no longer sees', () => {
  const store = new MemoryAppState();
  const link = { role: 'source' as const, kind: 't3-project' as const, key: 'git.example.test/team/shop' };
  const inventory = { devices: [], applications: [app({ code: [link] })] };
  // T3 Code still lists /home/dev/src/shop, but alpha's complete scan of that root doesn't have it.
  const hosts = [host('alpha', [{ path: '/home/dev/src/other', rootCommit: 'd'.repeat(40) }])];
  const view = only(resolveApps(input({ inventory, hosts, t3Projects: [t3()], t3Environments: envs }), store));
  expect(view.code[0]?.copies).toEqual([]);
  expect(view.code[0]?.state).not.toBe('ok');
});

test('a clone sharing only the root commit is suggested, not followed, and keeps the link from going missing', () => {
  const store = new MemoryAppState();
  const inventory = { devices: [], applications: [app({ code: [dirLink] })] };
  resolveApps(input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }), store);
  // The folder is gone from alpha; a template copy with the same first commit appears on beta, under another name.
  const hosts = (at: number) => [
    host('alpha', [], { seen: iso(at) }),
    host('beta', [{ path: '/srv/landing', rootCommit: root }], { seen: iso(at) }),
  ];
  let result = resolveApps(input({ inventory, hosts: hosts(now + 1), now: now + 1 }), store);
  const late = now + 3 * missingAfterMs;
  result = resolveApps(input({ inventory, hosts: hosts(late), now: late }), store);
  expect(only(result).code[0]).toMatchObject({ state: 'unknown', copies: [] });
  expect(result.findings).toEqual([]);
  expect(result.suggestions).toContainEqual(
    expect.objectContaining({
      kind: 'code',
      appId: 'shop',
      code: expect.objectContaining({ host: 'beta', path: '/srv/landing' }),
    }),
  );
  // The same name on another host still vouches for it (a move), and a matching remote always does.
  const moved = new MemoryAppState();
  resolveApps(input({ inventory, hosts: [host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }])] }), moved);
  const there = [host('alpha', []), host('beta', [{ path: '/srv/shop', rootCommit: root }])];
  expect(only(resolveApps(input({ inventory, hosts: there, now: now + 1 }), moved)).code[0]?.state).toBe('moved');
});

test('names match whole aliases at word boundaries, longest first; a tie joins neither and is suggested', () => {
  const store = new MemoryAppState();
  const hosts = [
    host('alpha', [], {
      units: [
        { name: 'site-builder-worker.timer', scope: 'system', state: 'active' },
        { name: 'site.service', scope: 'system', state: 'active' },
        { name: 'website.service', scope: 'system', state: 'active' },
        { name: 'notes-sync.service', scope: 'system', state: 'active' },
      ],
    }),
  ];
  const inventory = {
    devices: [],
    applications: [
      app({ id: 'site-builder', name: 'Site builder' }),
      app({ id: 'site', name: 'Site' }),
      app({ id: 'notes', name: 'Notes' }),
      app({ id: 'jotter', name: 'Jotter', aliases: ['notes'] }),
    ],
  };
  const result = resolveApps(input({ inventory, hosts }), store);
  const units = (id: string) =>
    only(result, id).deployments.flatMap((d) => d.hosts.flatMap((h) => h.components.map((c) => c.name)));
  expect(units('site-builder')).toEqual(['site-builder-worker.timer']);
  expect(units('site')).toEqual(['site.service']);
  expect(units('notes')).toEqual([]);
  expect(units('jotter')).toEqual([]);
  expect(result.unattributed[0]?.units).toEqual(['website.service', 'notes-sync.service']);
  expect(result.suggestions).toContainEqual(
    expect.objectContaining({
      kind: 'component',
      component: { kind: 'unit', host: 'alpha', name: 'notes-sync.service' },
    }),
  );
});

test('what an app excludes never joins it, by folder or by name', () => {
  const store = new MemoryAppState();
  const hosts = [
    host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }], {
      units: [
        { name: 'shop-dev.service', scope: 'system', state: 'active', workingDirectory: '/home/dev/src/shop' },
        { name: 'shop-worker.service', scope: 'system', state: 'active' },
      ],
    }),
  ];
  const services: ServiceSummary[] = [
    {
      id: 'alpha-db',
      hostId: 'alpha',
      name: 'db',
      composeProject: 'shop',
      composeDir: '/home/dev/src/shop',
      state: 'running',
      ports: [],
      source: 'agent',
    },
  ];
  const inventory = {
    devices: [],
    applications: [app({ code: [dirLink], exclude: ['shop-dev.service', 'shop-worker', 'shop'] })],
  };
  const view = only(resolveApps(input({ inventory, hosts, services }), store));
  expect(view.deployments.flatMap((d) => d.hosts.flatMap((h) => h.components))).toEqual([]);
});

test('units and containers join the app by folder and by name, on any host', () => {
  const store = new MemoryAppState();
  const hosts = [
    host('alpha', [{ path: '/home/dev/src/shop', rootCommit: root }], {
      units: [
        { name: 'shop-dev.service', scope: 'system', state: 'active', workingDirectory: '/home/dev/src/shop' },
        { name: 'unrelated.service', scope: 'system', state: 'active' },
      ],
    }),
    host('beta', [], { units: [{ name: 'shop-worker.timer', scope: 'system', state: 'active' }] }),
  ];
  const services: ServiceSummary[] = [
    { id: 'beta-db', hostId: 'beta', name: 'db', composeProject: 'shop', state: 'running', ports: [], source: 'agent' },
    {
      id: 'beta-web',
      hostId: 'beta',
      name: 'web',
      composeProject: 'other',
      composeDir: '/srv/shop-deploy',
      state: 'running',
      ports: [],
      source: 'agent',
    },
  ];
  const deployments = [
    { name: 'prod', components: [{ kind: 'deploy' as const, host: 'beta', path: '/srv/shop-deploy' }], endpoints: [] },
  ];
  const inventory = { devices: [], applications: [app({ code: [dirLink], deployments })] };
  const result = resolveApps(input({ inventory, hosts, services }), store);
  const view = only(result);
  const components = view.deployments.flatMap((d) =>
    d.hosts.flatMap((h) => h.components.map((c) => `${c.hostId}:${c.kind}:${c.name ?? c.path}:${c.match}`)),
  );
  expect(components.sort()).toEqual([
    'alpha:unit:shop-dev.service:path',
    'beta:compose:other:path',
    'beta:compose:shop:name',
    'beta:deploy:/srv/shop-deploy:authored',
    'beta:unit:shop-worker.timer:name',
  ]);
  expect(result.unattributed.find((u) => u.hostId === 'alpha')?.units).toEqual(['unrelated.service']);
});

test('authored components show live state, and endpoints carry their monitor', () => {
  const store = new MemoryAppState();
  const hosts = [host('alpha', [], { units: [{ name: 'shop.service', scope: 'system', state: 'failed' }] })];
  const deployments = [
    {
      name: 'prod',
      components: [
        { kind: 'unit' as const, host: 'alpha', name: 'shop' },
        { kind: 'unit' as const, host: 'alpha', name: 'gone.service' },
      ],
      endpoints: [{ url: 'https://shop.example.net', network: 'public' as const, monitor: 'm1' }],
    },
  ];
  const monitors = [{ id: 'm1', name: 'Shop site', status: 'down' }] as AppModelInput['monitors'];
  const inventory = { devices: [], applications: [app({ deployments })] };
  const view = only(resolveApps(input({ inventory, hosts, monitors }), store));
  expect(view.deployments[0]?.hosts[0]?.components.map((c) => c.state)).toEqual(['failed', 'missing']);
  expect(view.deployments[0]?.endpoints[0]).toMatchObject({ status: 'down', monitorName: 'Shop site' });
});

test('user units: a user unit matches only user units, of the user it names; a plain name prefers the system unit', () => {
  const store = new MemoryAppState();
  const units: HostInventory['units'] = [
    { name: 'pack.service', scope: 'system', state: 'failed' },
    { name: 'pack.service', scope: 'user', user: 'dev', state: 'active' },
    { name: 'pack.service', scope: 'user', user: 'ops', state: 'inactive' },
    { name: 'ocr.timer', scope: 'user', user: 'dev', state: 'active' },
  ];
  const hosts = [host('alpha', [], { units, unitUsers: ['dev', 'ops'] })];
  const unit = (name: string, user?: string) => ({
    kind: 'unit' as const,
    host: 'alpha',
    name,
    ...(user ? { user } : {}),
  });
  const deployments = [
    {
      name: 'prod',
      components: [
        unit('pack'),
        unit('pack', 'ops'),
        unit('user/pack.service'),
        unit('user/dev/pack.service'),
        unit('ocr.timer'),
        unit('gone.service', 'dev'),
        unit('gone.service', 'stranger'),
        unit('user/gone.service'),
      ],
      endpoints: [],
    },
  ];
  const inventory = { devices: [], applications: [app({ deployments })] };
  const result = resolveApps(input({ inventory, hosts }), store);
  const shown = only(result).deployments[0]?.hosts[0]?.components.map((c) => [c.name, c.scope, c.user, c.state]);
  expect(shown).toEqual([
    ['pack.service', 'system', undefined, 'failed'],
    ['pack.service', 'user', 'ops', 'inactive'],
    // Any user's: the first one reported.
    ['pack.service', 'user', 'dev', 'active'],
    ['pack.service', 'user', 'dev', 'active'],
    // A plain name with no system unit of that name finds any user's.
    ['ocr.timer', 'user', 'dev', 'active'],
    ['gone.service', 'user', 'dev', 'missing'],
    // Nobody read stranger's units: unknown, never missing.
    ['gone.service', 'user', 'stranger', undefined],
    ['gone.service', 'user', undefined, 'missing'],
  ]);
  // The same unit authored twice (by `user/` and by plain name) is one claim; every pack.service is claimed.
  expect(result.unattributed[0]?.units).toEqual([]);
});

test('parseUnitRef: user/<user>/<unit>, user/<unit> and a plain name; a bad user name leaves a plain name', () => {
  expect(parseUnitRef('nginx.service')).toEqual({ name: 'nginx.service' });
  expect(parseUnitRef('pack')).toEqual({ name: 'pack' });
  expect(parseUnitRef('user/pack.service')).toEqual({ name: 'pack.service', scope: 'user', user: undefined });
  expect(parseUnitRef('user/dev/pack.service')).toEqual({ name: 'pack.service', scope: 'user', user: 'dev' });
  expect(parseUnitRef('user/_svc-1/pack')).toEqual({ name: 'pack', scope: 'user', user: '_svc-1' });
  // A component's `user` field wins over a user written in the name, and makes a plain name a user unit.
  expect(parseUnitRef('pack.service', 'ops')).toEqual({ name: 'pack.service', scope: 'user', user: 'ops' });
  expect(parseUnitRef('user/dev/pack.service', 'ops')).toEqual({ name: 'pack.service', scope: 'user', user: 'ops' });
  // Not the user form: these stay whole plain names, which no unit is called (unit names never hold a `/`).
  for (const name of [
    'user/Dev/pack.service',
    'user/a;id/pack.service',
    'user/dev ops/pack.service',
    `user/${'a'.repeat(33)}/pack.service`,
    'user/dev/ops/pack.service',
    'user//pack.service',
    'user/',
    'users/pack.service',
  ])
    expect(parseUnitRef(name)).toEqual({ name });
});

test("an app's services list names units as components do: user/<user>/<unit> matches only that user's", () => {
  const store = new MemoryAppState();
  const units: HostInventory['units'] = [
    { name: 'pack.service', scope: 'system', state: 'failed' },
    { name: 'pack.service', scope: 'user', user: 'dev', state: 'active' },
    { name: 'pack.service', scope: 'user', user: 'ops', state: 'inactive' },
    { name: 'ocr.timer', scope: 'user', user: 'dev', state: 'active' },
  ];
  const hosts = [
    host('alpha', [], { units, unitUsers: ['dev', 'ops'] }),
    host('beta', [], { units: [{ name: 'pack.service', scope: 'user', user: 'ops', state: 'active' }] }),
  ];
  const services: ServiceSummary[] = [
    { id: 'alpha:web', hostId: 'alpha', name: 'web', state: 'running', ports: [], source: 'agent' },
  ];
  const view = (list: string[], extra: Partial<FleetApplication> = {}) => {
    const shop = app({ services: list, ...extra });
    const result = resolveApps(input({ inventory: { devices: [], applications: [shop] }, hosts, services }), store);
    return {
      shown: only(result).deployments.flatMap((d) =>
        d.hosts.flatMap((h) => h.components.map((c) => [c.kind, h.hostId, c.name, c.user, c.state, c.match])),
      ),
      unattributed: result.unattributed.find((u) => u.hostId === 'alpha')?.units,
    };
  };
  const ops = view(['user/ops/pack.service']);
  expect(ops.shown).toEqual([['unit', 'alpha', 'pack.service', 'ops', 'inactive', 'authored']]);
  // Only ops's unit is claimed: the system unit and dev's stay unattributed.
  expect(ops.unattributed).toEqual(['pack.service', 'user/dev/pack.service', 'user/dev/ocr.timer']);
  expect(view(['user/pack.service']).shown).toEqual([['unit', 'alpha', 'pack.service', 'dev', 'active', 'authored']]);
  // A plain name: the system unit first; a container name still names the container.
  expect(view(['pack', 'web']).shown).toEqual([
    ['unit', 'alpha', 'pack.service', undefined, 'failed', 'authored'],
    ['container', 'alpha', 'web', undefined, 'running', 'authored'],
  ]);
  // A user unit that isn't there: missing when that user's units were read in full, else unknown.
  expect(view(['user/ops/gone.service', 'user/stranger/gone.service', 'gone']).shown).toEqual([
    ['unit', 'alpha', 'gone.service', 'ops', 'missing', 'authored'],
    ['unit', 'alpha', 'gone.service', 'stranger', undefined, 'authored'],
  ]);
  // Listed by name, it joins even when exclude names it; and only on the app's own host.
  expect(view(['user/ops/pack.service'], { exclude: ['user/ops/pack.service'] }).shown).toEqual(ops.shown);
});

test('user units from older agents (no user, no unitUsers) still match, and are never missing', () => {
  const store = new MemoryAppState();
  const hosts = [host('alpha', [], { units: [{ name: 'notes.service', scope: 'user', state: 'active' }] })];
  const deployments = [
    {
      name: 'prod',
      components: [
        { kind: 'unit' as const, host: 'alpha', name: 'user/notes.service' },
        { kind: 'unit' as const, host: 'alpha', name: 'user/other.service' },
        { kind: 'unit' as const, host: 'alpha', name: 'other.service' },
      ],
      endpoints: [],
    },
  ];
  const inventory = { devices: [], applications: [app({ deployments })] };
  const view = only(resolveApps(input({ inventory, hosts }), store));
  expect(view.deployments[0]?.hosts[0]?.components.map((c) => [c.name, c.state])).toEqual([
    ['notes.service', 'active'],
    ['other.service', undefined],
    // A system unit stays missing as before: the agent reports system units.
    ['other.service', 'missing'],
  ]);
});

test('user units join apps by folder and by name, are suggested with their user, and can be excluded', () => {
  const store = new MemoryAppState();
  const units: HostInventory['units'] = [
    { name: 'shop-worker.service', scope: 'user', user: 'dev', state: 'active' },
    { name: 'indexer.service', scope: 'user', user: 'dev', state: 'active', workingDirectory: '/home/dev/src/shop' },
    { name: 'shop-cron.timer', scope: 'user', user: 'ops', state: 'active' },
    { name: 'tool.service', scope: 'user', user: 'dev', state: 'active', workingDirectory: '/home/dev/src/tool/bin' },
  ];
  const hosts = [host('alpha', [{ path: '/home/dev/src/shop' }, { path: '/home/dev/src/tool' }], { units })];
  const shop = app({ code: [dirLink], exclude: ['user/ops/shop-cron.timer'] });
  const result = resolveApps(input({ inventory: { devices: [], applications: [shop] }, hosts }), store);
  const comps = only(result).deployments.flatMap((d) => d.hosts.flatMap((h) => h.components));
  expect(comps.map((c) => [c.name, c.user, c.match])).toEqual([
    ['shop-worker.service', 'dev', 'name'],
    ['indexer.service', 'dev', 'path'],
  ]);
  expect(result.unattributed[0]?.units).toEqual(['user/ops/shop-cron.timer', 'user/dev/tool.service']);
  const tool = result.suggestions.find((s) => s.kind === 'component' && s.component.name === 'tool.service');
  expect(tool?.kind === 'component' && tool.component).toEqual({
    kind: 'unit',
    host: 'alpha',
    name: 'tool.service',
    user: 'dev',
  });
});

test('the schema takes a unit component with a user, and only a unit', () => {
  const doc = (component: object) => ({
    devices: [{ id: 'alpha', location: [], kind: 'host' }],
    applications: [
      { ...app(), deployments: [{ name: 'prod', components: [{ kind: 'unit', host: 'alpha', ...component }] }] },
    ],
  });
  expect(
    validateInventory(doc({ name: 'pack.service', user: 'dev' })).applications[0]?.deployments?.[0]?.components[0],
  ).toMatchObject({ user: 'dev' });
  expect(() => validateInventory(doc({ name: 'pack.service', user: 'Dev Ops' }))).toThrow();
  expect(() => validateInventory(doc({ kind: 'container', name: 'pack', user: 'dev' }))).toThrow();
});

test('suggestions: unclaimed units under known folders, and repos or T3 projects named like an app; ignored stay away', () => {
  const store = new MemoryAppState();
  const hosts = [
    host(
      'alpha',
      [
        { path: '/home/dev/src/tools', rootCommit: 'b'.repeat(40) },
        { path: '/home/dev/src/shop', rootCommit: root },
      ],
      {
        units: [
          { name: 'tools-sync.service', scope: 'system', state: 'active', workingDirectory: '/home/dev/src/tools/bin' },
        ],
      },
    ),
  ];
  const inventory = { devices: [], applications: [app()] };
  const first = resolveApps(input({ inventory, hosts, t3Projects: [t3()], t3Environments: envs }), store);
  expect(first.suggestions).toEqual([
    expect.objectContaining({
      kind: 'component',
      component: { kind: 'unit', host: 'alpha', name: 'tools-sync.service' },
    }),
    expect.objectContaining({
      kind: 'code',
      appId: 'shop',
      code: { role: 'source', kind: 't3-project', key: 'git.example.test/team/shop' },
    }),
  ]);
  const ignored = first.suggestions.map((s) => s.id);
  const again = resolveApps(
    input({ inventory: { ...inventory, ignored }, hosts, t3Projects: [t3()], t3Environments: envs }),
    store,
  );
  expect(again.suggestions).toEqual([]);
});

test('the schema takes aliases, deployments and code links, and refuses bad ones', () => {
  const devices = [{ id: 'alpha' }, { id: 'beta' }];
  const ok = validateInventory({
    devices,
    applications: [
      {
        ...app({ aliases: ['store'], description: 'Sells things.' }),
        deployments: [
          {
            name: 'prod',
            components: [{ kind: 'unit', host: 'alpha', name: 'shop.service' }],
            endpoints: [{ host: 'alpha', port: 8080, network: 'lan' }],
          },
          { name: 'dev', components: [{ kind: 'data', host: 'beta', path: '/srv/shop-data' }] },
        ],
        code: [dirLink, { role: 'source', kind: 't3-project', key: 'git.example.test/team/shop' }],
      },
    ],
  });
  expect(ok.applications[0]?.deployments?.[1]?.endpoints).toEqual([]);
  const bad = (patch: Partial<FleetApplication> | Record<string, unknown>) => () =>
    validateInventory({ devices, applications: [{ ...app(), ...patch }] });
  expect(bad({ code: [{ ...dirLink, path: '/srv/../etc' }] })).toThrow();
  expect(bad({ code: [{ ...dirLink, path: 'relative' }] })).toThrow();
  expect(bad({ code: [{ role: 'source', kind: 't3-project' }] })).toThrow();
  expect(bad({ deployments: [{ name: 'a', components: [{ kind: 'deploy', host: 'alpha' }] }] })).toThrow();
  expect(bad({ deployments: [{ name: 'a', endpoints: [{ network: 'lan' }] }] })).toThrow();
  expect(bad({ deployments: [{ name: 'a' }, { name: 'a' }] })).toThrow();
});

test('InventoryStore keeps link state and events', () => {
  const store = new InventoryStore(join(dir, 'inventory.db'));
  try {
    store.setLinkState('shop', 'k', { hostId: 'alpha', path: '/x' });
    store.setLinkState('shop', 'k', { hostId: 'beta', path: '/y' });
    expect(store.linkState('shop', 'k')).toEqual({ hostId: 'beta', path: '/y' });
    store.addEvent({ at: iso(Date.now()), appId: 'shop', kind: 'moved', text: 'source moved' });
    expect(store.events('shop')).toHaveLength(1);
    expect(store.events('other')).toEqual([]);
    store.setLinkState('gone', 'k', { hostId: 'alpha', path: '/z' });
    store.pruneLinks([{ app: 'shop', link: 'k' }]);
    expect(store.linkState('gone', 'k')).toBeUndefined();
    expect(store.linkState('shop', 'k')).toBeDefined();
  } finally {
    store.close();
  }
});

test('the demo serves apps over /api/fleet/apps, one app spanning two hosts', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    const api = createApi(watch);
    const all = (await (await api.request('/api/fleet/apps')).json()) as FleetAppsState;
    const builder = all.apps.find((a) => a.id === 'site-builder');
    expect(builder?.deployments.map((d) => d.name)).toEqual(['prod', 'dev']);
    expect(new Set(builder?.deployments.flatMap((d) => d.hosts.map((h) => h.hostId))).size).toBeGreaterThan(1);
    expect(all.apps.find((a) => a.id === 'field-notes')?.code[0]?.state).toBe('moved');
    // The edge box's root agent reads the lingering `deploy` user's units.
    const feed = all.apps.find((a) => a.id === 'status-feed')?.deployments[0]?.hosts[0]?.components ?? [];
    expect(feed.map((c) => [c.name, c.scope, c.user, c.state])).toContainEqual([
      'status-feed-digest.timer',
      'user',
      'deploy',
      'active',
    ]);
    const edge = (await (await api.request('/api/hosts/edge/inventory')).json()) as HostInventory;
    expect(edge.unitUsers).toEqual(['deploy']);
    expect(edge.units?.filter((u) => u.user === 'deploy').length).toBe(2);
    const one = await api.request('/api/fleet/apps/site-builder');
    expect(one.status).toBe(200);
    expect((await api.request('/api/fleet/apps/nothing')).status).toBe(404);
  } finally {
    await watch.close();
  }
});

test('fleet.editor_url takes an editor URL with {path} and reaches the app state', async () => {
  expect(parseConfig('fleet: { editor_url: "zed://ssh/{host}{path}" }').fleet.editor_url).toBe(
    'zed://ssh/{host}{path}',
  );
  expect(() => parseConfig('fleet: { editor_url: "javascript:alert({path})" }')).toThrow();
  expect(() => parseConfig('fleet: { editor_url: "vscode://no-path" }')).toThrow();
  const watch = new Keepwatch(parseConfig('fleet: { editor_url: "cursor://file{path}" }'), { memory: true });
  try {
    expect(watch.read().fleetApps.editorUrl).toBe('cursor://file{path}');
  } finally {
    await watch.close();
  }
});
