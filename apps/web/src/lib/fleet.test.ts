import { expect, test } from 'bun:test';
import type { FleetInventory, ServiceSummary } from '@keepwatch/shared';
import { impact, machines } from './fleet';

const sample: FleetInventory = {
  devices: [
    { id: 'sw', kind: 'switch', location: ['Site', 'A'] },
    { id: 'a', kind: 'host', via: 'sw', location: ['Site', 'A'] },
    { id: 'b', kind: 'host', location: ['Site', 'B'], planned: true },
  ],
  applications: [
    { id: 'api', host: 'a', name: 'API', services: ['http'], dependsOn: ['db'], moveTo: 'b' },
    { id: 'db', host: 'a', name: 'Database', services: [], dependsOn: [] },
    { id: 'web', host: 'a', name: 'Web', services: [], dependsOn: ['api'] },
  ],
};
const service: ServiceSummary = { hostId: 'a', name: 'http', id: '1', source: 'agent', state: 'running', ports: [] };
test('match by host and name; keep unmatched and unmanaged devices', () => {
  const list = machines(sample, [], [service, { ...service, hostId: 'sw' }], [], 'Physical');
  expect(list.map((d) => d.id)).toEqual(['sw', 'a']);
  expect(list[0]?.loose.length).toBe(1);
  expect(list[1]?.groups[0]?.members).toEqual([service]);
  expect(impact(list, 'db').map((g) => g.id)).toEqual(['api', 'web']);
  expect(list[1]?.via).toBe('sw');
});
test('proposed moves do not duplicate services or mutate current inventory', () => {
  const list = machines(sample, [], [service], [], 'Planned');
  expect(list[2]?.groups[0]?.moved).toBe(true);
  expect(list[1]?.loose).toHaveLength(0);
  expect(sample.applications[0]?.host).toBe('a');
});
test('proposed wiring leaves the physical view untouched', () => {
  const inventory = {
    ...sample,
    devices: sample.devices.map((d) => (d.id === 'a' ? { ...d, plan: { via: 'b', medium: 'Ethernet' } } : d)),
  };
  expect(machines(inventory, [], [], [], 'Planned')[1]).toMatchObject({ via: 'b', medium: 'Ethernet' });
  expect(machines(inventory, [], [], [], 'Physical')[1]?.via).toBe('sw');
});
test('automatic groups follow project labels and respect exceptions and host identities', () => {
  const members = [
    { ...service, composeProject: 'photos', hostId: 'old' },
    { ...service, composeProject: 'photos', hostId: 'old', id: 'j', name: 'job' },
  ];
  const state = {
    ...sample,
    devices: sample.devices.map((d) => (d.id === 'a' ? { ...d, sources: ['old'] } : d)),
    applications: [],
  };
  const list = machines(state, [], members, [], 'Physical');
  expect(list).toHaveLength(2);
  expect(list[1]?.groups[0]?.members).toHaveLength(2);
  expect(list[1]?.label).toBe('a');
  const app = {
    id: 'app',
    host: 'a',
    name: 'Photos',
    services: [],
    project: 'photos',
    exclude: ['job'],
    dependsOn: [],
  };
  const edited = machines({ ...state, applications: [app] }, [], members, [], 'Physical');
  expect(edited[1]?.loose.map((s) => s.name)).toEqual(['job']);
});

test('a reported host joins its entry, and a reported guest hangs off its hypervisor', () => {
  const host = { id: 'old', name: 'Old name', kind: 'vm' as const, status: 'ok' as const, parentId: 'sw' };
  const list = machines(
    { ...sample, devices: [{ id: 'a', kind: 'host', location: [], sources: ['old'] }] },
    [host],
    [],
    [],
    'Physical',
  );
  expect(list.map((d) => [d.id, d.label])).toEqual([['a', 'Old name']]);
  const guest = machines({ devices: [], applications: [] }, [{ ...host, id: 'vm' }], [], [], 'Physical');
  expect(guest[0]).toMatchObject({ id: 'vm', via: 'sw', medium: 'Guest' });
});

test('a claimed observation names the device and fills in its link', () => {
  const state = {
    devices: [{ id: 'a', kind: 'host' as const, location: [], sources: ['lan:device'] }],
    applications: [],
    observations: [{ id: 'lan:device', name: 'Router client', source: 'mdns', medium: 'LAN', seen: 10 }],
  };
  expect(machines(state, [], [], [], 'Physical')[0]).toMatchObject({ label: 'Router client', medium: 'LAN' });
});

test('the Development view keeps development applications and devices with workloads', () => {
  const state = {
    ...sample,
    applications: sample.applications.map((a) => (a.id === 'db' ? { ...a, development: true } : a)),
    workloads: [{ id: 'preview', host: 'sw', name: 'Preview', state: 'running' }],
  };
  const list = machines(state, [], [service], [], 'Development');
  expect(list.map((d) => [d.id, d.groups.map((g) => g.id), d.jobs.length, d.loose.length])).toEqual([
    ['sw', [], 1, 0],
    ['a', ['db'], 0, 0],
  ]);
});

test('a Wyze name wins over the LAN name of the same device', () => {
  const state = {
    devices: [{ id: 'cam', kind: 'device' as const, location: [], sources: ['lan:aa'] }],
    applications: [],
    observations: [{ id: 'lan:aa', name: 'WYZEC3', source: 'Deco', seen: 1, wyze: { name: 'Garage camera', seen: 1 } }],
  };
  expect(machines(state, [], [], [], 'Physical')[0]?.label).toBe('Garage camera');
});
