import { expect, test } from 'bun:test';
import type { FleetApplication, HostInventory, HostLocation, T3Project, UnversionedState } from '@keepwatch/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApi } from '../src/api';
import { type AppModelInput, MemoryAppState, resolveApps } from '../src/app-model';
import { parseConfig } from '../src/config';
import { validateInventory } from '../src/fleet';
import { inventoryDocument } from '../src/inventory-reviews';
import { createMcp } from '../src/mcp';
import { Keepwatch } from '../src/store/snapshot';

const now = Date.parse('2026-03-01T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

const host = (
  hostId: string,
  locations: Partial<HostLocation>[],
  extra: Partial<HostInventory> = {},
): HostInventory => ({
  hostId,
  at: iso(now),
  receivedAt: iso(now),
  seen: iso(now - 60_000),
  hash: `h-${hostId}`,
  roots: ['/home/dev/src', '/srv'],
  units: [],
  locations: locations.map((l) => ({ path: '/', root: '/home/dev/src', git: true, ...l })),
  ...extra,
});

const t3 = (root: string, extra: Partial<T3Project> = {}): T3Project => ({
  server: 't3',
  environmentId: 'env-a',
  projectId: root,
  title: root.split('/').pop() ?? root,
  workspaceRoot: root,
  key: `env-a:${root}`,
  link: `https://t3.example.test/projects/${encodeURIComponent(`env-a:${root}`)}`,
  checkoutLink: 'https://t3.example.test/settings/projects?project=x',
  ...extra,
});
const repo = (key: string) => ({ repository: { canonicalKey: key }, key });

const app = (id: string, code: FleetApplication['code']): FleetApplication => ({
  id,
  name: id,
  host: 'alpha',
  services: [],
  dependsOn: [],
  code,
});

const resolve = (extra: Partial<AppModelInput>) =>
  resolveApps(
    {
      inventory: { devices: [], applications: [] },
      hosts: [],
      services: [],
      t3Projects: [],
      t3Environments: [
        { server: 't3', environmentId: 'env-a', local: true, hostId: 'alpha', projects: 1 },
        { server: 't3', environmentId: 'env-x', local: false, projects: 1 },
      ],
      t3Servers: [{ id: 't3', readAt: iso(now - 120_000) }],
      apps: [],
      monitors: [],
      now,
      ...extra,
    },
    new MemoryAppState(),
  );

const shape = (list: { hostId?: string; environmentId?: string; path: string; reason: string; appId?: string }[]) =>
  list.map((i) => [i.hostId ?? i.environmentId, i.path, i.reason, i.appId]);

test('T3 Code projects: not-git where a covering scan found no repo, no-remote from the agent, unknown elsewhere', () => {
  const hosts = [
    host('alpha', [
      { path: '/home/dev/src/local-only', rootCommit: 'a'.repeat(40) },
      { path: '/home/dev/src/pushed', rootCommit: 'b'.repeat(40), remote: 'git.example.test/lab/pushed' },
    ]),
  ];
  const t3Projects = [
    t3('/home/dev/src/scratch'), // covered, no repo found: not git
    t3('/home/dev/src/local-only'), // the agent sees a repo without a remote
    t3('/home/dev/src/pushed', repo('git.example.test/lab/pushed')),
    t3('/home/dev/src/repo-elsewhere', repo('git.example.test/lab/elsewhere')), // T3 knows its remote: fine
    t3('/home/dev/.t3/projects/notes'), // hidden: no scan covers it
    t3('/work/a/b/c/deep'), // outside the roots
    t3('/home/dev/src/old', { archived: true }),
    t3('/srv/thing', { environmentId: 'env-x', key: 'env-x:/srv/thing' }), // environment with no host
  ];
  const { unversioned, findings } = resolve({ hosts, t3Projects });
  expect(shape(unversioned.items)).toEqual([
    ['alpha', '/home/dev/src/local-only', 'no-remote', undefined],
    ['alpha', '/home/dev/src/scratch', 'not-git', undefined],
  ]);
  expect(shape(unversioned.unknown)).toEqual([
    ['alpha', '/home/dev/.t3/projects/notes', 'unknown', undefined],
    ['alpha', '/work/a/b/c/deep', 'unknown', undefined],
    ['env-x', '/srv/thing', 'unknown', undefined],
  ]);
  expect(unversioned.items[1]).toMatchObject({
    t3: { title: 'scratch', link: expect.stringContaining('/projects/') },
    lastSeen: iso(now - 60_000),
  });
  // Unknown T3-only items are dated by the T3 read.
  expect(unversioned.unknown[0]?.lastSeen).toBe(iso(now - 120_000));
  const info = findings.filter((f) => f.id === 'code:unversioned');
  expect(info).toEqual([
    expect.objectContaining({
      severity: 'info',
      title: "2 projects aren't in git or have no remote",
      link: { page: 'unversioned' },
    }),
  ]);
});

test('app source code: a marker folder is not-git, a remote-less repo no-remote; deploy and data never count', () => {
  const hosts = [
    host('alpha', [
      { path: '/srv/tool', root: '/srv', git: false, marker: 'tool' },
      { path: '/srv/tool-deploy', root: '/srv', git: false, marker: 'tool' },
      { path: '/srv/tool-data', root: '/srv', git: false, marker: 'tool-data' },
      { path: '/srv/stray', root: '/srv', git: false, marker: 'nobody' }, // a marker no app or T3 project uses
      { path: '/home/dev/src/shop', rootCommit: 'c'.repeat(40) },
    ]),
  ];
  const applications = [
    app('tool', [
      { role: 'source', kind: 'directory', host: 'alpha', path: '/srv/tool' },
      { role: 'deploy', kind: 'directory', host: 'alpha', path: '/srv/tool-deploy' },
      { role: 'data', kind: 'directory', host: 'alpha', path: '/srv/tool-data' },
    ]),
    app('shop', [{ role: 'source', kind: 'directory', host: 'alpha', path: '/home/dev/src/shop' }]),
    // Written where no scan reaches, and not found: unknown.
    app('far', [{ role: 'source', kind: 'directory', host: 'beta', path: '/opt/far' }]),
  ];
  // The shop repo is also a T3 project: one item, with both.
  const t3Projects = [t3('/home/dev/src/shop')];
  const { unversioned } = resolve({
    hosts,
    t3Projects,
    inventory: { devices: [], applications },
  });
  expect(shape(unversioned.items)).toEqual([
    ['alpha', '/home/dev/src/shop', 'no-remote', 'shop'],
    ['alpha', '/srv/tool', 'not-git', 'tool'],
  ]);
  expect(unversioned.items[0]?.t3?.title).toBe('shop');
  expect(shape(unversioned.unknown)).toEqual([['beta', '/opt/far', 'unknown', 'far']]);
});

test('unversionedIgnore moves a folder to ignored with its note, and nothing ignored makes a finding', () => {
  const hosts = [host('alpha', [])];
  const t3Projects = [
    t3('/home/dev/src/scratch'),
    t3('/srv/thing', { environmentId: 'env-x', key: 'env-x:/srv/thing' }),
  ];
  const unversionedIgnore = [
    { host: 'alpha', path: '/home/dev/src/scratch', note: 'Throwaway' },
    { host: 'env-x', path: '/srv/thing' },
  ];
  const { unversioned, findings } = resolve({
    hosts,
    t3Projects,
    inventory: { devices: [], applications: [], unversionedIgnore },
  });
  expect(unversioned.items).toEqual([]);
  expect(unversioned.unknown).toEqual([]);
  expect(unversioned.ignored.map((i) => [i.path, i.reason, i.note])).toEqual([
    ['/home/dev/src/scratch', 'not-git', 'Throwaway'],
    ['/srv/thing', 'unknown', undefined],
  ]);
  expect(findings.some((f) => f.id === 'code:unversioned')).toBe(false);
});

test('one finding for many folders, never one each', () => {
  const t3Projects = ['a', 'b', 'c', 'd', 'e'].map((n) => t3(`/home/dev/src/${n}`));
  const { findings } = resolve({ hosts: [host('alpha', [])], t3Projects });
  const info = findings.filter((f) => f.id.startsWith('code:'));
  expect(info).toHaveLength(1);
  expect(info[0]?.basedOn).toEqual([
    'alpha:/home/dev/src/a (not-git)',
    'alpha:/home/dev/src/b (not-git)',
    'alpha:/home/dev/src/c (not-git)',
    'and 2 more',
  ]);
});

test('an incomplete scan never calls a folder not-git: unknown instead', () => {
  const t3Projects = [t3('/home/dev/src/scratch')];
  const truncated = resolve({ hosts: [host('alpha', [], { truncated: true })], t3Projects }).unversioned;
  expect(shape(truncated.unknown)).toEqual([['alpha', '/home/dev/src/scratch', 'unknown', undefined]]);
  const stale = resolve({ hosts: [host('alpha', [], { seen: iso(now - 3600_000) })], t3Projects }).unversioned;
  expect(stale.items).toEqual([]);
});

test('the document keeps unversionedIgnore through validation and document copies, and refuses bad entries', () => {
  const doc = (unversionedIgnore: unknown) => validateInventory({ devices: [], applications: [], unversionedIgnore });
  const kept = doc([{ host: 'alpha', path: '/srv/x', note: 'Generated' }]);
  expect(inventoryDocument(kept).unversionedIgnore).toEqual([{ host: 'alpha', path: '/srv/x', note: 'Generated' }]);
  for (const bad of [
    [{ host: 'alpha', path: 'relative' }],
    [{ host: 'alpha', path: '/a/../b' }],
    [{ path: '/x' }],
    [{ host: 'a', path: '/x', extra: 1 }],
  ])
    expect(() => doc(bad)).toThrow();
});

async function demoMcp(
  run: (call: (args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>) => Promise<void>,
) {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const client = new Client({ name: 'test', version: '1' });
  try {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createMcp(watch).connect(st);
    await client.connect(ct);
    await run(async (args) => {
      const r = await client.callTool({ name: 'code.unversioned', arguments: args });
      return { text: (r.content as { text: string }[])[0]?.text ?? '', isError: r.isError === true };
    });
  } finally {
    await client.close();
    await watch.close();
  }
}

test('MCP code.unversioned: items with folders, counts of unknown and ignored, and a host filter', async () => {
  await demoMcp(async (call) => {
    const r = await call({});
    expect(r.isError).toBe(false);
    const out = JSON.parse(r.text);
    expect(Object.keys(out).sort()).toEqual(['ignoredCount', 'items', 'unknownCount']);
    expect(out.items.map((i: { path: string; reason: string }) => [i.path, i.reason])).toEqual([
      ['/home/dev/code/field-notes', 'no-remote'],
      ['/home/dev/src/label-printer', 'not-git'],
    ]);
    expect(out.items[1]).toMatchObject({ hostId: 'devbox', t3: { title: 'label-printer' } });
    expect(out.items[0]).toMatchObject({ appId: 'field-notes' });
    expect(out).toMatchObject({ unknownCount: 1, ignoredCount: 1 });
    const all = JSON.parse((await call({ unknown: true })).text);
    expect(all.unknown.map((i: { path: string }) => i.path)).toEqual(['/home/dev/.t3/projects/field-notes']);
    expect(JSON.parse((await call({ host: 'edge' })).text)).toEqual({ items: [], unknownCount: 0, ignoredCount: 1 });
    expect((await call({ host: 'devbox', extra: 1 })).isError).toBe(true);
  });
});

test('GET /api/code/unversioned serves the demo list', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    const res = await createApi(watch).request('/api/code/unversioned');
    expect(res.status).toBe(200);
    const body = (await res.json()) as UnversionedState;
    expect(body.items).toHaveLength(2);
    expect(body.ignored[0]).toMatchObject({ hostId: 'edge', path: '/opt/edge-config', reason: 'not-git' });
  } finally {
    await watch.close();
  }
});
