import { expect, test } from 'bun:test';
import type { InventoryState } from '@keepwatch/shared';
import { changes } from '../components/inventory/Comparison';
import { machines } from './fleet';
import { documentOf, mergeDevices } from './inventory';

const state: InventoryState = {
  revision: 1,
  editable: true,
  observations: [],
  history: [],
  workloads: [],
  warnings: [],
  devices: [
    { id: 'x', kind: 'device', location: ['R'] },
    { id: 'y', kind: 'device', location: [], via: 'x' },
    { id: 'z', kind: 'host', location: [], planned: true },
  ],
  applications: [{ id: 'web', name: 'Site', host: 'x', services: [], dependsOn: [], moveTo: 'z' }],
  links: [],
  serviceNames: { foo: 'Foo' },
};
test('merges preserve references and aliases without observations', () => {
  const next = mergeDevices(state, 'x', 'y');
  expect(next.devices[0]?.via).toBeUndefined();
  expect(next.devices[0]?.sources).toEqual(['x']);
  expect(next.applications[0]?.host).toBe('y');
  expect(documentOf(state)).not.toHaveProperty('observations');
  expect(next.serviceNames?.foo).toBe('Foo');
});
test('planned comparison includes additions and moves without mutating live data', () => {
  const diff = changes(machines(state, [], [], [], 'Physical'), machines(state, [], [], [], 'Planned'), state);
  expect(diff.map((d) => d.name)).toEqual(['z', 'Site']);
  expect(state.applications[0]?.host).toBe('x');
});
