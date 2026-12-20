import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InventoryStore } from '../src/store/inventory';
import { withWyze } from '../src/store/wyze';

const updated = Date.now();
const device = { mac: 'AA:BB:00:00:00:12', name: 'Lamp', firmware: '1.0', status: 'offline', enr: 'SECRET' };
const feed = { updated, devices: [device] };
test('Wyze enriches an exact Deco identity without modifying router data', () => {
  const lan = { id: 'lan:aa:bb:00:00:00:12', mac: device.mac, name: 'LWIP', source: 'Deco', seen: 1 };
  const result = withWyze([lan], feed);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    ...lan,
    wyze: { name: 'Lamp', status: 'offline', firmware: '1.0', seen: updated },
  });
  expect(JSON.stringify(result)).not.toContain('SECRET');
  expect(lan).not.toHaveProperty('wyze');
});
test('different MACs with the same suffix stay separate and stale feeds fail closed', () => {
  const result = withWyze([{ id: 'lan:aa:cc:00:00:00:12', source: 'Deco', seen: 1 }], feed);
  expect(result).toHaveLength(2);
  expect(result[1]).toMatchObject({ source: 'Wyze', id: 'lan:aa:bb:00:00:00:12' });
  expect(() => withWyze([], feed, updated + 1200001)).toThrow();
  expect(() => withWyze([], { updated, devices: [device, device] })).toThrow();
});

test('the store joins the Wyze file on read and warns, without its path, when it is unusable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-wyze-'));
  const file = join(dir, 'inventory.json');
  const store = new InventoryStore('', true, { wyze: file });
  try {
    store.observe([{ id: 'lan:aa:bb:00:00:00:12', mac: device.mac, source: 'Deco', seen: Date.now() }]);
    await writeFile(file, JSON.stringify({ updated: Date.now(), devices: [device] }));
    const joined = await store.state(true);
    expect(joined.observations).toHaveLength(1);
    expect(joined.observations[0]?.wyze?.name).toBe('Lamp');
    await writeFile(file, JSON.stringify({ updated: Date.now() - 21 * 60_000, devices: [device] }));
    const stale = await store.state(true);
    expect(stale.observations[0]?.wyze).toBeUndefined();
    expect(stale.warnings).toEqual(['Wyze inventory missing, invalid or over 20 minutes old.']);
    expect(JSON.stringify(stale)).not.toContain(dir);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wyze joins by MAC, whatever the observation ID', () => {
  const nic = { id: 'interface:studio:eth0', mac: 'aa-bb-00-00-00-12', source: 'interface', seen: 1 };
  const result = withWyze([nic], feed);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ id: 'interface:studio:eth0', wyze: { name: 'Lamp' } });
  // An ID collision with another MAC is not the same device.
  const other = withWyze([{ id: 'lan:aa:bb:00:00:00:12', mac: 'AA:BB:00:00:00:99', source: 'Deco', seen: 1 }], feed);
  expect(other).toHaveLength(1);
  expect(other[0]?.wyze).toBeUndefined();
  // A Wyze-only observation carries only observation fields at the top.
  const only = withWyze([], feed)[0];
  expect(only).not.toHaveProperty('firmware');
  expect(only).not.toHaveProperty('status');
});
