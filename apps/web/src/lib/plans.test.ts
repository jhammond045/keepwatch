import { expect, test } from 'bun:test';
import type { FleetInventory } from '@keepwatch/shared';
import { machines } from './fleet';
import { applyPlan, changesOnly } from './plans';

const state: FleetInventory = {
  devices: [
    { id: 'old', kind: 'host', location: [] },
    { id: 'new', kind: 'host', location: [], planned: true, via: 'switch' },
    { id: 'switch', kind: 'switch', location: [], planned: true },
    { id: 'extra', kind: 'host', location: ['Old'], plan: { location: ['New'], note: 'Move' } },
    { id: 'untouched', kind: 'device', location: [] },
  ],
  applications: [
    { id: 'db', host: 'new', planned: true, name: 'DB', services: [], dependsOn: [] },
    { id: 'app', name: 'App', host: 'old', moveTo: 'new', services: ['service'], dependsOn: ['db'] },
  ],
  links: [{ id: 'backup', from: 'new', to: 'old', label: 'Backup', planned: true }],
};
test('apply one move with required endpoints and dependencies, preserve other proposals', () => {
  const { keys, next } = applyPlan(state, [{ type: 'app', id: 'app' }]);
  expect(keys.size).toBe(4);
  expect(next.devices.filter((d) => d.planned)).toHaveLength(0);
  expect(next.applications[1]).toEqual({
    id: 'app',
    host: 'new',
    name: 'App',
    services: ['service'],
    dependsOn: ['db'],
  });
  expect(next.links?.[0]?.planned).toBe(true);
  expect(next.devices[3]?.plan).toBeDefined();
  expect(state.applications[1]?.host).toBe('old');
});
test('selected links and device overrides do not promote unrelated apps', () => {
  const { next } = applyPlan(state, [
    { type: 'link', id: 'backup' },
    { type: 'device', id: 'extra' },
  ]);
  expect(next.devices[3]).toEqual({ id: 'extra', kind: 'host', location: ['New'], note: 'Move' });
  expect(next.links?.[0]?.planned).toBeUndefined();
  expect(next.applications).toEqual(state.applications);
});
test('isolate only planned changes and direct context', () => {
  const list = machines({ ...state, workloads: [], warnings: [] }, [], [], [], 'Planned');
  expect(changesOnly(list, state).map((d) => d.id)).toEqual(['old', 'new', 'switch', 'extra']);
});
