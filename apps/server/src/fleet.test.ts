import { expect, test } from 'bun:test';
import { parseFleet, readFleet } from './fleet';

test('unmanaged equipment, paths and moves need no collector', () => {
  const config = parseFleet(`devices:
 - {id: sw, location: [Home, Upstairs], kind: switch}
 - {id: host, via: sw}
 - {id: next, planned: true}
applications:
 - {id: app, host: host, name: App, moveTo: next}`);
  expect(config.devices[0]?.location).toEqual(['Home', 'Upstairs']);
  expect(config.applications[0]?.services).toEqual([]);
});
test('invalid inventories fail closed', () => {
  for (const source of [
    'devices: [{id: a}, {id: a}]',
    'devices: [{id: a, via: b}, {id: b, via: a}]',
    'devices: [{id: a, via: x}]',
    'devices: [{id: a, token: abc}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, moveTo: b}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, dependsOn: [missing]}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, url: "javascript:alert(1)"}]',
  ])
    expect(() => parseFleet(source)).toThrow();
});
test('missing files do not reveal filesystem paths or break discovery', async () => {
  const result = await readFleet({ inventory: '/nonexistent/private-file', development: '/nonexistent/private-file' });
  expect(result.warnings).toHaveLength(2);
  expect(JSON.stringify(result)).not.toContain('private-file');
});
test('invalid proposed uplinks are rejected independently of current wiring', () => {
  expect(() => parseFleet('devices: [{id: a, plan: {via: b}}, {id: b, via: a}]')).toThrow();
  expect(() => parseFleet('devices: [{id: a, plan: {via: missing}}]')).toThrow();
});

test('a planned uplink inherits the current location unless explicitly cleared', () => {
  const { devices } = parseFleet(
    'devices: [{id: a, location: [Site], plan: {medium: Ethernet}}, {id: b, plan: {location: []}}]',
  );
  expect(devices[0]?.plan).toEqual({ medium: 'Ethernet' });
  expect(devices[1]?.plan?.location).toEqual([]);
});
