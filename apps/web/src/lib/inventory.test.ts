import { expect, test } from 'bun:test';
import type { InventoryState } from '@keepwatch/shared';
import { changes } from '../components/inventory/Comparison';
import { machines } from './fleet';
import { assignService, documentOf } from './inventory';

const state: InventoryState = {
  revision: 1,
  editable: true,
  history: [],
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
test('a document copy carries only the document fields', () => {
  expect(Object.keys(documentOf(state)).sort()).toEqual([
    'applications',
    'devices',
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
