import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
