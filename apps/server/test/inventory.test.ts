import { expect, test } from 'bun:test';
import { InventoryConflict, InventoryStore } from '../src/store/inventory';

test('transactional edits, history, source uniqueness and observations stay separate', async () => {
  const store = new InventoryStore('', true);
  try {
    const device = { id: 'office', sources: ['deco:abc'] };
    expect(store.save(0, { devices: [device] }, 'create', 'owner')).toBe(1);
    expect(() => store.save(0, {}, 'stale', 'owner')).toThrow(InventoryConflict);
    expect(() => store.save(1, { devices: [device, { ...device, id: 'other' }] }, 'duplicate', 'owner')).toThrow();
    store.observe([{ id: 'deco:abc', source: 'Deco', name: 'Router', seen: Date.now() }]);
    store.save(1, {}, 'remove', 'owner');
    expect(store.version(1)?.devices[0]?.id).toBe('office');
    expect((await store.state(true)).observations).toHaveLength(1);
    expect(store.version(2)?.devices).toHaveLength(0);
  } finally {
    store.close();
  }
});
test('authenticated editor contract validates imports, detects concurrent edits and retains previous versions', async () => {
  const { createApi } = await import('../src/api');
  const { Keepwatch } = await import('../src/store/snapshot');
  const { parseConfig } = await import('../src/config');
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    const api = createApi(watch);
    const post = (body: unknown) =>
      api.request('/api/inventory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const edit = { revision: 0, message: 'Map switch', inventory: { devices: [{ id: 'switch' }] } };
    expect((await post(edit)).status).toBe(200);
    expect((await post(edit)).status).toBe(409);
    expect((await post({ ...edit, revision: 1, inventory: { devices: [{ id: 'a', via: 'a' }] } })).status).toBe(400);
    expect((await api.request('/api/inventory/history/1')).status).toBe(200);
    expect((await api.request('/api/inventory/import', { method: 'POST', body: 'devices: [{id: new}]' })).status).toBe(
      200,
    );
    expect((await api.request('/api/inventory')).status).toBe(200);
  } finally {
    await watch.close();
  }
});
