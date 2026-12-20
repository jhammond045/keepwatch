import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFeed } from '../src/store/discovery';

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
