import { expect, test } from 'bun:test';
import { withWyze } from '../src/store/discovery';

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
