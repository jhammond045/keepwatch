import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../../agent/src/collect';
import { scanInventory } from '../../agent/src/inventory';
import { fakeRun } from '../../agent/test/fakes';
import { addAgentToken } from '../src/agent-tokens';
import { createApi } from '../src/api';
import { AgentInbox, agentReport, handleAgentReport, mapAgentReports } from '../src/collectors/agent';
import { parseConfig } from '../src/config';
import { InventoryStore } from '../src/store/inventory';
import { Keepwatch } from '../src/store/snapshot';

const dir = mkdtempSync(join(tmpdir(), 'kw-agent-inventory-'));
const tokensFile = join(dir, 'agent-tokens.json');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const inventory = {
  at: '2026-01-01T10:00:00.000Z',
  hash: 'abcdef0123456789abcdef0123456789',
  roots: ['/srv'],
  units: [
    {
      name: 'tasks-web.service',
      scope: 'system' as const,
      state: 'active',
      workingDirectory: '/srv/tasks',
      exec: '/srv/tasks/bin/web',
    },
  ],
  locations: [
    {
      path: '/srv/tasks',
      root: '/srv',
      git: true,
      rootCommit: 'a'.repeat(40),
      remote: 'git.example.test/lab/tasks',
      branch: 'main',
      lastCommit: '2026-01-01T09:00:00.000Z',
      dirty: false,
    },
  ],
};
const base = { hostId: 'web-01', at: '2026-01-01T10:00:00.000Z', agent: '0.1.0', intervalSeconds: 60 };

test('a scanned inventory from the agent passes the server contract', async () => {
  const run = fakeRun({
    'systemctl list-units': { ok: true, code: 0, stdout: 'tasks-web.service loaded active running Tasks\n' },
    'systemctl show': {
      ok: true,
      code: 0,
      stdout: 'Id=tasks-web.service\nActiveState=active\nWorkingDirectory=/srv\n',
    },
  });
  const scanned = await scanInventory({
    run,
    config: { units: true, composeDirs: false, roots: [dir] },
    platform: 'linux',
    uid: 0,
  });
  const report = await collect(run, {
    ...base,
    since: new Date(0),
    now: new Date(0),
    inventory: scanned,
    interfaces: () => [],
  });
  expect(agentReport.parse(report).inventory).toEqual(scanned);
});

test('the contract refuses paths with .., markers that escape and remote URLs', () => {
  const parse = (patch: object) => agentReport.safeParse({ ...base, inventory: { ...inventory, ...patch } }).success;
  expect(parse({})).toBe(true);
  expect(parse({ roots: ['srv'] })).toBe(false);
  expect(parse({ locations: [{ ...inventory.locations[0], path: '/srv/../etc' }] })).toBe(false);
  expect(parse({ locations: [{ ...inventory.locations[0], marker: '../x' }] })).toBe(false);
  expect(parse({ locations: [{ ...inventory.locations[0], remote: 'https://u:p@git.example.test/x' }] })).toBe(false);
  expect(parse({ units: [{ ...inventory.units[0], name: 'tasks; rm.service' }] })).toBe(false);
  expect(parse({ hash: 'not-hex' })).toBe(false);
  const container = { id: 'c1', name: 'tasks', state: 'running', ports: [], composeDir: '/srv/tasks' };
  expect(agentReport.parse({ ...base, containers: [container] }).containers?.[0]?.composeDir).toBe('/srv/tasks');
});

test('user units carry their user, and unitUsers says whose were read; older agents send neither', () => {
  const parse = (patch: object) => agentReport.safeParse({ ...base, inventory: { ...inventory, ...patch } });
  const userUnit = { name: 'history-pack.service', scope: 'user', user: 'dev', state: 'inactive' };
  const parsed = parse({ units: [userUnit], unitUsers: ['dev'] });
  expect(parsed.success && parsed.data.inventory?.units?.[0]?.user).toBe('dev');
  expect(parsed.success && parsed.data.inventory?.unitUsers).toEqual(['dev']);
  // An older agent: user units without a user, no unitUsers.
  const old = parse({ units: [{ ...userUnit, user: undefined }] });
  expect(old.success && old.data.inventory?.unitUsers).toBeUndefined();
  for (const bad of ['Dev', 'dev;x', '../dev', 'a'.repeat(33)]) {
    expect(parse({ units: [{ ...userUnit, user: bad }] }).success).toBe(false);
    expect(parse({ unitUsers: [bad] }).success).toBe(false);
  }
  expect(parse({ unitUsers: Array.from({ length: 33 }, (_, i) => `u${i}`) }).success).toBe(false);
});

test('the inventory store keeps the latest whole inventory and confirms hash-only ones', () => {
  const store = new InventoryStore(dir, true);
  try {
    expect(store.recordHostInventory('web-01', { at: inventory.at, hash: inventory.hash }, 1000)).toBe('unknown');
    expect(store.recordHostInventory('web-01', inventory, 1000)).toBe('stored');
    expect(store.recordHostInventory('web-01', { at: '2026-01-01T10:10:00.000Z', hash: inventory.hash }, 2000)).toBe(
      'unchanged',
    );
    expect(store.recordHostInventory('web-01', { at: inventory.at, hash: 'f'.repeat(32) }, 3000)).toBe('unknown');
    const [kept] = store.hostInventories('web-01');
    expect(kept).toMatchObject({
      hostId: 'web-01',
      hash: inventory.hash,
      units: inventory.units,
      locations: inventory.locations,
      receivedAt: new Date(1000).toISOString(),
      seen: new Date(2000).toISOString(),
    });
    expect(store.hostInventories('other')).toEqual([]);
    // Two full reports may share a clock tick. The second must replace the cached body.
    store.recordHostInventory('web-01', { ...inventory, locations: [] }, 1000);
    expect(store.hostInventories('web-01')[0]?.locations).toEqual([]);
    // A month without any report drops it.
    store.recordHostInventory('db-01', inventory, 31 * 24 * 3600_000 + 3000);
    expect(store.hostInventories().map((h) => h.hostId)).toEqual(['db-01']);
  } finally {
    store.close();
  }
});

test('reports hand their inventory to the store and ask for a resend when the hash is unknown', async () => {
  const store = new InventoryStore(dir, true);
  try {
    const inbox = new AgentInbox(0, (host, inv, at) => store.recordHostInventory(host, inv, at));
    const token = addAgentToken(tokensFile, 'web-01');
    const post = (body: object, now: number) =>
      handleAgentReport(
        new Request('http://keepwatch.example.test/api/agent/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }),
        { inbox, tokensFile, now },
      );
    const hashOnly = await post({ ...base, inventory: { at: inventory.at, hash: inventory.hash } }, 1000);
    expect(hashOnly.status).toBe(204);
    expect(hashOnly.headers.get('keepwatch-inventory')).toBe('resend');
    const whole = await post({ ...base, inventory }, 2000);
    expect(whole.headers.get('keepwatch-inventory')).toBeNull();
    expect(store.hostInventories('web-01')[0]?.locations).toEqual(inventory.locations);
    // The inbox keeps the report without its inventory.
    expect(inbox.latest()[0]?.report).not.toHaveProperty('inventory');
    const confirmed = await post({ ...base, inventory: { at: inventory.at, hash: inventory.hash } }, 3000);
    expect(confirmed.headers.get('keepwatch-inventory')).toBeNull();
  } finally {
    store.close();
  }
});

test('a container keeps its Compose folder as a service', () => {
  const report = agentReport.parse({
    ...base,
    containers: [{ id: 'c1', name: 'tasks', state: 'running', ports: [], composeDir: '/srv/tasks' }],
  });
  const part = mapAgentReports([{ report, receivedAt: Date.parse(base.at) }], [], Date.parse(base.at));
  expect(part.services?.[0]).toMatchObject({ name: 'tasks', composeDir: '/srv/tasks' });
});

test('GET /api/hosts/:id/inventory serves a host inventory, and the demo has some', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    const api = createApi(watch);
    const demo = await api.request('/api/hosts/edge/inventory');
    expect(demo.status).toBe(200);
    expect(await demo.json()).toMatchObject({ hostId: 'edge', units: expect.any(Array), locations: expect.any(Array) });
    expect((await api.request('/api/hosts/nobody/inventory')).status).toBe(404);
  } finally {
    await watch.close();
  }
});
