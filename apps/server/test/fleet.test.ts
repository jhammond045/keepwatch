import { expect, test } from 'bun:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleet as demoFleet } from '@keepwatch/fixtures/fleet';
import { developmentMaxAgeMs, parseFleet, readDevelopment, readSeed, validateInventory } from '../src/fleet';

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
    'devices: [{id: a, sources: [b]}, {id: b}]',
    'devices: [{id: a}, {id: b, planned: true}, {id: c, via: b}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, moveTo: b}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, dependsOn: [missing]}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, url: "javascript:alert(1)"}]',
    'devices: [{id: a}]\napplications: [{id: x, name: X, host: a, url: "https://user:pw@example.test"}]',
    'devices: [{id: a}, {id: b}]\nlinks: [{id: l, from: a, to: a, label: Loop}]',
  ])
    expect(() => parseFleet(source)).toThrow();
});

test('invalid proposed uplinks are rejected independently of current wiring', () => {
  expect(() => parseFleet('devices: [{id: a, plan: {via: b}}, {id: b, via: a}]')).toThrow();
  expect(() => parseFleet('devices: [{id: a, plan: {via: missing}}]')).toThrow();
});

test('a plan inherits the current location unless it clears it', () => {
  const { devices } = parseFleet(
    'devices: [{id: a, location: [Site], plan: {medium: Ethernet}}, {id: b, plan: {location: []}}]',
  );
  expect(devices[0]?.plan).toEqual({ medium: 'Ethernet' });
  expect(devices[1]?.plan?.location).toEqual([]);
});

test('a seed file that is missing or invalid gives a warning without its path', async () => {
  const missing = await readSeed('/nonexistent/private-file');
  expect(missing).toEqual({ warnings: ['Inventory file unavailable or invalid.'] });
  const dir = await mkdtemp(join(tmpdir(), 'kw-fleet-'));
  try {
    const file = join(dir, 'inventory.yaml');
    await writeFile(file, 'devices: [{id: a, via: a}]');
    expect(JSON.stringify(await readSeed(file))).not.toContain(dir);
    await writeFile(file, 'devices: [{id: a}]');
    expect((await readSeed(file)).inventory?.devices[0]?.id).toBe('a');
    expect(await readSeed()).toEqual({ warnings: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the seed is read bounded, from a regular file, never through a symlink', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-fleet-'));
  try {
    const file = join(dir, 'inventory.yaml');
    await writeFile(file, `# ${'x'.repeat(600 * 1024)}\ndevices: []`);
    expect(await readSeed(file)).toEqual({ warnings: ['Inventory file unavailable or invalid.'] });
    await writeFile(file, 'devices: [{id: a}]');
    const link = join(dir, 'link.yaml');
    await symlink(file, link);
    expect((await readSeed(link)).inventory).toBeUndefined();
    expect((await readSeed(dir)).inventory).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the development feed hides stale or invalid data and never names its path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-dev-'));
  try {
    const file = join(dir, 'development.json');
    const now = Date.parse('2026-12-01T12:00:00Z');
    const workloads = [{ id: 'run-42', host: 'studio', name: 'Docs preview', state: 'running' }];
    await writeFile(file, JSON.stringify({ updated: '2026-12-01T11:59:00Z', workloads }));
    expect(await readDevelopment(file, now)).toEqual({ workloads });
    expect(await readDevelopment(file, now + developmentMaxAgeMs)).toMatchObject({
      workloads: [],
      warning: expect.any(String),
    });
    await writeFile(
      file,
      JSON.stringify({ updated: '2026-12-01T11:59:00Z', workloads: [{ ...workloads[0], env: 'X=1' }] }),
    );
    const invalid = await readDevelopment(file, now);
    expect(invalid.workloads).toEqual([]);
    expect(JSON.stringify(await readDevelopment(join(dir, 'missing.json'), now))).not.toContain(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the demo inventory is valid, so demo edits can be saved', () => {
  expect(() => validateInventory(demoFleet)).not.toThrow();
});
