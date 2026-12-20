import { expect, test } from 'bun:test';
import { branches, type Wire } from './branches';

const leaves: Wire[] = Array.from({ length: 12 }, (_, i) => ({
  from: 'hub',
  to: String(i),
  label: 'Wireless',
  target: { type: 'device', id: String(i) },
}));
test('a large branch has one route and retains every editable endpoint', () => {
  const { routes, groups } = branches(leaves);
  expect(routes).toHaveLength(1);
  expect(groups.get(routes[0]?.to ?? '')).toEqual(leaves);
  expect(branches(leaves.slice(0, 5)).routes).toEqual(leaves.slice(0, 5));
});
test('keep transit, planned, different media and cross-linked endpoints distinct', () => {
  const first = leaves[0];
  if (!first) throw Error('Missing test device');
  const wires: Wire[] = [
    ...leaves,
    { from: '0', to: 'extra', label: 'Ethernet', target: { type: 'device', id: 'extra' } },
    { from: 'hub', to: '1', label: 'Backup', target: { type: 'link', id: 'backup' } },
    { ...first, to: 'future', planned: true },
    { ...first, to: 'wired', label: 'Ethernet' },
  ];
  const { routes, groups } = branches(wires);
  expect([...groups.values()]).toEqual([leaves.slice(2)]);
  expect(routes).toHaveLength(7);
});
