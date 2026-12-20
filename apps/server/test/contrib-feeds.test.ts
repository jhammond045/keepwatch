import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentReport } from '../src/collectors/agent';
import { parseFeed } from '../src/store/discovery';
import { parseWyze, withWyze } from '../src/store/wyze';

// The contrib producers' tests check that they write exactly these files; here the server checks it reads them.
const contrib = join(import.meta.dir, '../../../contrib');
const read = (path: string): unknown => JSON.parse(readFileSync(join(contrib, path), 'utf8'));

test('the discovery producer writes a feed the server reads in full', () => {
  const input = read('discovery/testdata/feed.json') as { observations: unknown[]; services: unknown[] };
  const feed = parseFeed(input);
  expect(feed.updated).toBe(Date.parse('2026-01-01T12:00:00Z'));
  expect(feed.observations.map((o) => o.source)).toEqual(['interface', 'tailscale', 'mdns']);
  expect(feed.observations).toEqual(input.observations as typeof feed.observations);
  expect(feed.services).toEqual(input.services as typeof feed.services);
  expect(feed.apps[0]).toMatchObject({ name: 'wiki.example.test', urls: [{ kind: 'lan' }] });
});

test('the Wyze exporter writes an inventory the server joins by MAC', () => {
  const input = read('wyze/testdata/inventory.json');
  expect(parseWyze(input).devices).toHaveLength(2);
  const lan = { id: 'lan:02:00:5e:10:00:61', source: 'lan', mac: '02:00:5E:10:00:61', seen: 1 };
  const joined = withWyze([lan], input, Date.parse('2026-01-01T12:05:00Z'));
  expect(joined.find((o) => o.id === lan.id)?.wyze).toMatchObject({ name: 'Garage camera', status: 'online' });
  expect(joined.find((o) => o.id.startsWith('wyze:'))).toMatchObject({ source: 'Wyze', name: 'Side door lock' });
});

test('the SSH pull posts a report the agent schema accepts', () => {
  const report = agentReport.parse(read('pull/testdata/report.json'));
  expect(report).toMatchObject({ hostId: 'box', intervalSeconds: 60, metrics: { cpuPct: 100 } });
  expect(report.containers?.[0]).toMatchObject({ name: 'web', ports: [] });
});
