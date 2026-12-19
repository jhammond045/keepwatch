import { expect, test } from 'bun:test';
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maxFeedBytes, parseDiscovery, readDiscovery } from '../src/store/discovery';
import { InventoryStore } from '../src/store/inventory';

const now = Date.parse('2026-12-01T12:00:00Z');
const feed = (extra: Record<string, unknown> = {}) => ({
  updated: '2026-12-01T11:58:00Z',
  observations: [
    { id: 'mdns:printer', source: 'mdns', name: 'Printer', kind: 'device', ip: '192.0.2.40', seen: now - 60_000 },
  ],
  services: [{ id: 'u1', name: 'user/sync.service', hostId: 'box', state: 'running', ports: [], source: 'config' }],
  apps: [
    {
      id: 'a1',
      name: 'wiki.example.test',
      group: 'Caddy',
      hostId: 'box',
      urls: [{ kind: 'lan', url: 'https://wiki.example.test' }],
      source: 'config',
    },
  ],
  ...extra,
});

test('a feed keeps observation kinds and drops unknown fields', () => {
  const parsed = parseDiscovery({ ...feed(), secret: 'x' }, now);
  expect(parsed.observations[0]).toMatchObject({ kind: 'device', name: 'Printer' });
  expect(parsed.apps[0]).toMatchObject({ status: 'unknown', auth: 'unknown', pinned: false });
  expect(JSON.stringify(parsed)).not.toContain('secret');
});

test('stale feeds, credentials in URLs and bad kinds fail closed', () => {
  expect(() => parseDiscovery(feed(), now + 11 * 60_000)).toThrow();
  const app = feed().apps[0];
  expect(() =>
    parseDiscovery(feed({ apps: [{ ...app, urls: [{ kind: 'lan', url: 'https://u:p@example.test' }] }] }), now),
  ).toThrow();
  expect(() =>
    parseDiscovery(feed({ observations: [{ id: 'x', source: 's', kind: 'toaster', seen: 1 }] }), now),
  ).toThrow();
});

test('an oversized feed file is refused unread', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-discovery-'));
  try {
    const file = join(dir, 'discovery.json');
    await writeFile(file, ' '.repeat(maxFeedBytes + 1));
    await expect(readDiscovery(file, now)).rejects.toThrow('File too large');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the store records feed observations, keeps the newest sighting and warns about a broken feed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-discovery-'));
  const file = join(dir, 'discovery.json');
  const store = new InventoryStore('', true, { discovery: file });
  try {
    await writeFile(file, JSON.stringify({ ...feed(), updated: new Date().toISOString() }));
    const state = await store.state(true);
    expect(state.observations.map((o) => o.id)).toEqual(['mdns:printer']);
    expect(state.discoveredServices?.[0]?.name).toBe('user/sync.service');
    store.observe([{ id: 'mdns:printer', source: 'mdns', name: 'Older', seen: 1 }]);
    expect(store.observations()[0]?.name).toBe('Printer');
    await writeFile(file, '{');
    const broken = await store.state(true);
    expect(broken.warnings).toEqual(['Discovery feed missing, invalid or over ten minutes old.']);
    expect(broken.observations).toHaveLength(1);
    expect(JSON.stringify(broken.warnings)).not.toContain(dir);
    store.observe([], Date.now() + 91 * 24 * 3600 * 1000);
    expect(store.observations()).toEqual([]);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('claiming or ignoring an observation is part of the document', () => {
  const store = new InventoryStore('', true);
  try {
    expect(store.save(0, { devices: [{ id: 'p', sources: ['mdns:printer'] }], ignored: ['mdns:tv'] }, 'x', 'o')).toBe(
      1,
    );
    expect(store.version(1)?.ignored).toEqual(['mdns:tv']);
  } finally {
    store.close();
  }
});

test('an unchanged feed is not parsed or recorded again, so reading the map writes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-discovery-'));
  const file = join(dir, 'discovery.json');
  const store = new InventoryStore('', true, { discovery: file });
  try {
    const at = Date.now();
    await writeFile(file, JSON.stringify({ ...feed(), updated: new Date(at).toISOString() }));
    await store.state(true, at);
    let writes = 0;
    const observe = store.observe.bind(store);
    store.observe = (items, now) => {
      writes++;
      observe(items, now);
    };
    await store.state(true, at + 1000);
    await store.state(true, at + 2000);
    expect(writes).toBe(0);
    // An atomic replace is a new file, and is read again.
    await writeFile(`${file}.tmp`, JSON.stringify({ ...feed(), updated: new Date(at).toISOString() }));
    await rename(`${file}.tmp`, file);
    await store.state(true, at + 3000);
    expect(writes).toBe(1);
    // The cached feed still ages out.
    expect((await store.state(true, at + 11 * 60_000)).warnings).toHaveLength(1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a symlinked or non-regular feed is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-discovery-'));
  try {
    const file = join(dir, 'discovery.json');
    await writeFile(file, JSON.stringify({ ...feed(), updated: new Date().toISOString() }));
    await symlink(file, join(dir, 'link.json'));
    await expect(readDiscovery(join(dir, 'link.json'))).rejects.toThrow();
    await expect(readDiscovery(dir)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('expired observations are hidden on read, before any prune', () => {
  const store = new InventoryStore('', true);
  try {
    const now = Date.now();
    store.observe([{ id: 'old', source: 'mdns', seen: now - 89 * 24 * 3600 * 1000 }], now);
    expect(store.observations(now).map((o) => o.id)).toEqual(['old']);
    expect(store.observations(now + 2 * 24 * 3600 * 1000)).toEqual([]);
  } finally {
    store.close();
  }
});

test('observations are capped at ingest, and sightings from the future are refused', () => {
  const store = new InventoryStore('', true);
  try {
    const now = Date.now();
    store.observe([{ id: 'future', source: 'mdns', seen: now + 3600 * 1000 }], now);
    expect(store.observations(now)).toEqual([]);
    const many = Array.from({ length: 5100 }, (_, i) => ({ id: `o${i}`, source: 'mdns', seen: now - i }));
    store.observe(many, now);
    const kept = store.observations(now);
    expect(kept).toHaveLength(5000);
    expect(kept.at(-1)?.id).toBe('o4999');
  } finally {
    store.close();
  }
});

test('observation IDs fit the inventory labels that claim them', () => {
  const long = 'x'.repeat(181);
  expect(() => parseDiscovery(feed({ observations: [{ id: long, source: 's', seen: 1 }] }), now)).toThrow();
  const id = 'x'.repeat(180);
  expect(parseDiscovery(feed({ observations: [{ id, source: 's', seen: 1 }] }), now).observations[0]?.id).toBe(id);
});
