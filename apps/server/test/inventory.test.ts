import { expect, test } from 'bun:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../src/api';
import { parseConfig } from '../src/config';
import { InventoryConflict, InventoryStore } from '../src/store/inventory';
import { Keepwatch } from '../src/store/snapshot';

test('saves are revision-checked, validated, deduplicated and kept as history', async () => {
  const store = new InventoryStore('', true);
  try {
    const device = { id: 'office', sources: ['proxmox:office'] };
    expect(store.save(0, { devices: [device] }, 'create', 'owner')).toBe(1);
    expect(() => store.save(0, {}, 'stale', 'owner')).toThrow(InventoryConflict);
    expect(() => store.save(1, { devices: [device, { ...device, id: 'other' }] }, 'duplicate', 'owner')).toThrow();
    expect(store.save(1, { devices: [device] }, 'same again', 'owner')).toBe(1);
    expect(store.save(1, {}, 'remove', 'owner')).toBe(2);
    expect(store.version(1)?.devices[0]?.id).toBe('office');
    expect(store.version(2)?.devices).toHaveLength(0);
    const state = await store.state(true);
    expect(state.history.map((h) => [h.revision, h.message])).toEqual([
      [2, 'remove'],
      [1, 'create'],
    ]);
    expect(state.history[0]?.at).toMatch(/^\d{4}-\d\d-\d\dT/);
  } finally {
    store.close();
  }
});

test('only the last 100 revisions are kept', () => {
  const store = new InventoryStore('', true);
  try {
    for (let i = 0; i < 105; i++) store.save(i, { devices: [{ id: `d${i}` }] }, `save ${i}`, 'owner');
    expect(store.version(5)).toBeUndefined();
    expect(store.version(6)?.devices[0]?.id).toBe('d5');
    expect(store.revision()).toBe(105);
  } finally {
    store.close();
  }
});

test('the seed file is imported as revision 1 on first read, and the database is private', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-inventory-'));
  const seed = join(dir, 'inventory.yaml');
  await writeFile(seed, 'devices: [{id: seeded}]');
  const store = new InventoryStore(dir, false, { seed });
  try {
    const first = await store.state(true);
    expect(first.devices.map((d) => d.id)).toEqual(['seeded']);
    expect(first.revision).toBe(1);
    expect(first.history.map((h) => [h.revision, h.author])).toEqual([[1, 'seed']]);
    // A seed edited after the import can't change what an editor that opened revision 1 saves over.
    await writeFile(seed, 'devices: [{id: changed}]');
    expect((await store.state(true)).devices.map((d) => d.id)).toEqual(['seeded']);
    expect(() => store.save(0, { devices: [{ id: 'saved' }] }, 'stale', 'owner')).toThrow(InventoryConflict);
    store.save(1, { devices: [{ id: 'saved' }] }, 'first save', 'owner');
    expect((await store.state(true)).devices.map((d) => d.id)).toEqual(['saved']);
    expect((await stat(join(dir, 'inventory.db'))).mode & 0o777).toBe(0o600);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable seed is not imported, and a revision-0 save waits for a readable one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-inventory-'));
  const seed = join(dir, 'inventory.yaml');
  const store = new InventoryStore(dir, false, { seed });
  try {
    expect(await store.state(true)).toMatchObject({
      revision: 0,
      warnings: ['Inventory file unavailable or invalid.'],
    });
    await writeFile(seed, 'devices: [{id: seeded}]');
    // The API imports the seed before any save, so a stale revision-0 save conflicts instead of replacing it.
    await store.seed();
    expect(() => store.save(0, { devices: [] }, 'blind', 'owner')).toThrow(InventoryConflict);
    expect(store.revision()).toBe(1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the demo document is revision 1', async () => {
  const store = new InventoryStore('', true, {
    demo: { devices: [{ id: 'demo', location: [], kind: 'host' }], applications: [] },
  });
  try {
    expect(await store.state(false)).toMatchObject({ revision: 1, devices: [{ id: 'demo' }] });
  } finally {
    store.close();
  }
});

test('the editor API validates imports, detects concurrent edits and serves old revisions', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    const api = createApi(watch);
    const post = (body: unknown) =>
      api.request('/api/inventory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    // Demo mode imports the demo document as revision 1 on first read, so revision 0 is already stale.
    const stale = { revision: 0, message: 'Map switch', inventory: { devices: [{ id: 'switch' }] } };
    expect((await post(stale)).status).toBe(409);
    const edit = { ...stale, revision: 1 };
    const saved = await post(edit);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ revision: 2, devices: [{ id: 'switch' }] });
    expect((await post(edit)).status).toBe(409);
    expect((await post({ ...edit, revision: 2, inventory: { devices: [{ id: 'a', via: 'a' }] } })).status).toBe(400);
    expect((await post({ revision: 2, inventory: {} })).status).toBe(400);
    expect((await api.request('/api/inventory/history/1')).status).toBe(200);
    expect((await api.request('/api/inventory/history/nope')).status).toBe(404);
    const preview = await api.request('/api/inventory/import', { method: 'POST', body: 'devices: [{id: new}]' });
    expect(await preview.json()).toMatchObject({ devices: [{ id: 'new' }] });
    expect((await api.request('/api/inventory/import', { method: 'POST', body: '{' })).status).toBe(400);
    expect(watch.inventory.revision()).toBe(2);
  } finally {
    await watch.close();
  }
});

test('in live mode without an owner password the inventory is read-only', async () => {
  const watch = new Keepwatch(parseConfig('mode: live'), { memory: true });
  try {
    const api = createApi(watch);
    expect(await (await api.request('/api/inventory')).json()).toMatchObject({ editable: false, devices: [] });
    const body = JSON.stringify({ revision: 0, message: 'x', inventory: { devices: [] } });
    const saved = await api.request('/api/inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(saved.status).toBe(403);
    expect((await api.request('/api/inventory/import', { method: 'POST', body: 'devices: []' })).status).toBe(403);
  } finally {
    await watch.close();
  }
});

test('a Deco access point association lapses when it expires or a later poll leaves the client out', () => {
  const store = new InventoryStore('', true);
  try {
    const now = 1_000_000;
    const client = { source: 'Deco', medium: 'Wi-Fi', via: 'deco:ap' };
    store.observe(
      [
        { ...client, id: 'lan:fresh', seen: now, expires: now + 60_000 },
        { ...client, id: 'lan:gone', seen: now - 600_000, expires: now + 60_000 },
        { ...client, id: 'lan:expired', seen: now, expires: now - 1 },
        { id: 'deco:ap2', source: 'Deco', via: 'deco:ap', seen: now, expires: now + 60_000 },
      ],
      now,
      { source: 'Deco', at: now },
    );
    const via = Object.fromEntries(store.observations(now).map((o) => [o.id, o.via]));
    expect(via).toEqual({
      'lan:fresh': 'deco:ap',
      'lan:gone': undefined,
      'lan:expired': undefined,
      'deco:ap2': 'deco:ap',
    });
  } finally {
    store.close();
  }
});

test('an empty Deco poll clears every association and mesh link before it', () => {
  const store = new InventoryStore('', true);
  try {
    const now = 1_000_000;
    store.observe(
      [
        { id: 'lan:a', source: 'Deco', via: 'deco:ap', seen: now, expires: now + 600_000 },
        { id: 'deco:ap2', source: 'Deco', via: 'deco:ap', seen: now, expires: now + 600_000 },
      ],
      now,
      { source: 'Deco', at: now },
    );
    expect(store.observations(now).filter((o) => o.via)).toHaveLength(2);
    store.observe([], now + 1000, { source: 'Deco', at: now + 1000 });
    expect(store.observations(now + 1000).filter((o) => o.via)).toEqual([]);
    // A mesh link with no later poll still lapses on its own.
    const other = new InventoryStore('', true);
    try {
      other.observe([{ id: 'deco:ap3', source: 'Deco', via: 'deco:ap', seen: now, expires: now + 1 }], now);
      expect(other.observations(now + 2)[0]?.via).toBeUndefined();
    } finally {
      other.close();
    }
  } finally {
    store.close();
  }
});

test('demo mode never reads the live inventory files, even with every path set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-demo-feeds-'));
  const updated = new Date().toISOString();
  const files = {
    inventory: [join(dir, 'inventory.yaml'), 'devices: [{id: live-seed}]'],
    discovery: [
      join(dir, 'discovery.json'),
      JSON.stringify({
        updated,
        observations: [{ id: 'mdns:live', source: 'mdns', seen: Date.now() }],
        services: [],
        apps: [],
      }),
    ],
    development: [
      join(dir, 'development.json'),
      JSON.stringify({ updated, workloads: [{ id: 'live-run', host: 'h', name: 'Live', state: 'running' }] }),
    ],
    wyze: [
      join(dir, 'wyze.json'),
      JSON.stringify({ updated: Date.now(), devices: [{ mac: 'AA:BB:00:00:00:77', name: 'live-lamp' }] }),
    ],
  } as const;
  for (const [path, body] of Object.values(files)) await writeFile(path, body);
  const paths = Object.entries(files)
    .map(([key, [path]]) => `${key}: ${path}`)
    .join(', ');
  const watch = new Keepwatch(parseConfig(`mode: demo\nserver: {data_dir: ${dir}}\nfleet: {${paths}}`));
  try {
    const state = await watch.inventory.state(true);
    const text = JSON.stringify(state);
    expect(text).not.toContain('live-seed');
    expect(text).not.toContain('mdns:live');
    expect(text).not.toContain('live-run');
    expect(text).not.toContain('live-lamp');
    expect(state.workloads.length).toBeGreaterThan(0);
    expect(state.warnings).toEqual([]);
  } finally {
    await watch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unchanged development feed is not parsed again, and still goes stale', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-dev-'));
  const file = join(dir, 'development.json');
  const store = new InventoryStore('', true, { development: file });
  try {
    const at = Date.now();
    const workloads = [{ id: 'run', host: 'h', name: 'Run', state: 'running' }];
    await writeFile(file, JSON.stringify({ updated: new Date(at).toISOString(), workloads }));
    expect((await store.state(true, at)).workloads).toEqual(workloads);
    expect((await store.state(true, at + 1000)).workloads).toEqual(workloads);
    expect(await store.state(true, at + 4 * 60_000)).toMatchObject({
      workloads: [],
      warnings: ['Development feed is stale. Workloads hidden.'],
    });
    await writeFile(file, '{');
    expect((await store.state(true, at)).warnings).toEqual(['Development feed unavailable or invalid.']);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
