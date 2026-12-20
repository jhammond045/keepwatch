import { expect, test } from 'bun:test';
import type { FleetInventory, InventoryState } from '@keepwatch/shared';
import { documentOf } from '../../lib/inventory';
import { changeLocation, removeDevice, withAnchors } from './edits';

const base: FleetInventory = {
  devices: [
    { id: 'a', kind: 'device', location: ['Office', 'Desk'], plan: { location: ['Office', 'Shelf'] } },
    { id: 'b', kind: 'host', location: ['Office 2'], via: 'a' },
  ],
  applications: [],
  locations: [['Office', 'Storage']],
};
test('renaming a room moves descendants, including future locations', () => {
  const edited = changeLocation(base, ['Office'], ['Home', 'Lab']);
  expect(edited.devices[0]?.location).toEqual(['Home', 'Lab', 'Desk']);
  expect(edited.devices[0]?.plan?.location).toEqual(['Home', 'Lab', 'Shelf']);
  expect(edited.locations).toEqual([['Home', 'Lab', 'Storage']]);
  expect(edited.devices[1]?.location).toEqual(['Office 2']);
  expect(base.devices[0]?.location).toEqual(['Office', 'Desk']);
});
test('protect referenced devices and populated locations', () => {
  expect(() => removeDevice(base, 'a')).toThrow();
  expect(() => changeLocation(base, ['Office'], [])).toThrow();
  expect(() => changeLocation(base, ['Office'], ['Office 2'])).toThrow();
});
test('save only authored fields and minimal identity anchors', () => {
  const next = documentOf({
    ...base,
    revision: 5,
    history: [],
    workloads: [],
    warnings: [],
    editable: true,
    observations: [{ id: 'x', source: 'router', seen: 1, name: 'automatic' }],
  } as InventoryState);
  expect(next).not.toHaveProperty('observations');
  expect(withAnchors(next, ['x', 'x', 'a']).devices).toEqual([
    ...base.devices,
    { id: 'x', location: [], kind: 'host' },
  ]);
});
