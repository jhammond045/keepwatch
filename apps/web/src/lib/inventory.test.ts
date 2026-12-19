import { expect, test } from 'bun:test';
import type { InventoryState } from '@keepwatch/shared';
import { changes } from '../components/inventory/Comparison';
import { machines } from './fleet';
import {
  assignService,
  documentDiff,
  documentOf,
  maxUndo,
  mergeDevices,
  pushStep,
  randomId,
  unassigned,
} from './inventory';

const state: InventoryState = {
  revision: 1,
  editable: true,
  history: [],
  warnings: [],
  observations: [],
  workloads: [],
  devices: [
    { id: 'x', kind: 'device', location: ['R'] },
    { id: 'y', kind: 'device', location: [], via: 'x' },
    { id: 'z', kind: 'host', location: [], planned: true },
  ],
  applications: [{ id: 'web', name: 'Site', host: 'x', services: [], dependsOn: [], moveTo: 'z' }],
  links: [],
  serviceNames: { foo: 'Foo' },
};
test('a document copy carries only the document fields', () => {
  expect(Object.keys(documentOf(state)).sort()).toEqual([
    'applications',
    'devices',
    'ignored',
    'links',
    'locations',
    'serviceNames',
  ]);
});
test('assigning a service moves it between groups and excludes it from a Compose project', () => {
  const service = { id: 's', hostId: 'x', name: 'api', state: 'running' as const, ports: [], source: 'agent' as const };
  const withGroups = {
    ...state,
    applications: [
      { id: 'one', name: 'One', host: 'x', project: 'p', services: [], dependsOn: [] },
      { id: 'two', name: 'Two', host: 'x', services: [], dependsOn: [] },
    ],
  };
  const m = machines(withGroups, [], [{ ...service, composeProject: 'p' }], [], 'Physical')[0];
  if (!m) throw Error('no device');
  const next = assignService(withGroups, m, m.groups[0]?.members[0] ?? service, 'two');
  expect(next.applications.find((a) => a.id === 'two')?.services).toEqual(['api']);
  expect(next.applications.find((a) => a.id === 'one')?.exclude).toEqual(['api']);
});
test('planned comparison includes additions and moves without mutating live data', () => {
  const diff = changes(machines(state, [], [], [], 'Physical'), machines(state, [], [], [], 'Planned'), state);
  expect(diff.map((d) => d.name)).toEqual(['z', 'Site']);
  expect(state.applications[0]?.host).toBe('x');
});

test('the document diff reports changed items and reordered lists', () => {
  const before = documentOf(state);
  expect(documentDiff(before, before)).toBe('No changes');
  const reordered = { ...before, devices: [...before.devices].reverse() };
  expect(documentDiff(before, reordered)).toBe('devices order → z, y, x');
  const edited = {
    ...before,
    devices: [...before.devices.slice(0, 2), { id: 'w', kind: 'host' as const, location: [] }],
  };
  const diff = documentDiff(before, edited);
  expect(diff).toContain('devices\nz\n- ');
  expect(diff).toContain('devices\nw\n+ ');
  expect(diff).not.toContain('order');
});

test('undo keeps the last 50 steps', () => {
  const stack: number[] = [];
  for (let i = 0; i < 60; i++) pushStep(stack, i);
  expect(stack).toHaveLength(maxUndo);
  expect(stack[0]).toBe(10);
});

test('IDs work without crypto.randomUUID (plain HTTP origins)', () => {
  const original = crypto.randomUUID;
  try {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    expect(randomId()).toMatch(/^[0-9a-f]{32}$/);
  } finally {
    Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
  }
});
test('merges preserve references and aliases without observations', () => {
  const next = mergeDevices(state, 'x', 'y');
  expect(next.devices[0]?.via).toBeUndefined();
  expect(next.devices[0]?.sources).toEqual(['x']);
  expect(next.applications[0]?.host).toBe('y');
  expect(documentOf(state)).not.toHaveProperty('observations');
  expect(next.serviceNames?.foo).toBe('Foo');
});
test('the inbox leaves out claimed and ignored observations', () => {
  const seen = (id: string) => ({ id, source: 'mdns', seen: 1 });
  const inbox = unassigned({
    ...state,
    devices: [{ id: 'x', kind: 'device', location: [], sources: ['a'] }],
    ignored: ['b'],
    observations: [seen('a'), seen('b'), seen('c'), seen('x')],
  });
  expect(inbox.map((o) => o.id)).toEqual(['c']);
});
