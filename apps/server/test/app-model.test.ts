import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  FleetApplication,
  FleetAppsState,
  FleetAppView,
  HostInventory,
  HostLocation,
  ServiceSummary,
  T3Project,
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
  expect(result.findings).toEqual([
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
  expect(later.findings).toEqual([]);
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
