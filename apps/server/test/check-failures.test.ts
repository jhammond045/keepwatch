import { afterEach, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checksCollector } from '../src/collectors/checks';
import type { Collector } from '../src/collectors/types';
import { parseConfig } from '../src/config';
import { createNotifier, notifySchema } from '../src/notify/index';
import { ruleFindings } from '../src/rules';
import { driftFindings } from '../src/rules-drift';
import { History } from '../src/store/db';
import { DAY, epoch } from '../src/time';

/** A loopback HTTP check whose answer the test flips: 204 up, 500 down. Nothing leaves the machine. */
let failing = false;
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: () => new Response(null, { status: failing ? 500 : 204 }),
});
// Several tests probe the loopback server a hundred times; slow machines need more than the default 5 s.
setDefaultTimeout(30_000);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function checksConfig(downAfter: number, interval: string) {
  const config = parseConfig(
    `collectors: {checks: {interval: ${interval}}}\nrules: {checks: {down_after: ${downAfter}}}`,
  );
  config.collectors.checks.extra.push({ name: 'Site', kind: 'http', target: `http://127.0.0.1:${server.port}/` });
  return config;
}

/** One probe at `now`, recorded the way the server records it. With `lost`, the history write fails. */
async function probe(collector: Collector, history: History, now: Date, fail: boolean, lost = false) {
  failing = fail;
  const result = await collector.run({ now, signal: new AbortController().signal, hosts: () => [], apps: () => [] });
  if (!lost) {
    history.record(result.metrics ?? [], [], result.checkSamples ?? [], result.checkChanges ?? []);
    result.saved?.();
  }
  const [check] = result.checks ?? [];
  if (!check) throw new Error('no check');
  return check;
}

test('flapping counts confirmed changes, not minute buckets, with probes every 30 s', async () => {
  const config = checksConfig(2, '30s');
  const history = new History('', true);
  const collector = checksCollector(config.collectors.checks, 'UTC', config.rules.checks.down_after);
  const start = Date.parse('2026-12-11T12:00:00Z');
  let n = 0;
  const next = (fail: boolean) => probe(collector, history, new Date(start + 30_000 * n++), fail);
  const flapping = (id: string) => {
    const at = epoch(new Date(start + 30_000 * n));
    return driftFindings({
      now: new Date(at * 1000),
      hosts: [],
      checks: [{ id, name: 'Site', flips: history.checkChanges(id, at - DAY) }],
      backups: [],
      backupEvery: {},
      series: () => ({ stepSeconds: 60, values: [] }),
    }).map(({ basedOn }) => basedOn[1]);
  };

  // Two bursts of isolated failures, each on the half minute and followed by a success. Every minute bucket's last
  // probe failed, which read back as minutes of downtime; no two failures were ever in a row.
  let check = await next(false);
  for (let burst = 0; burst < 2; burst++) {
    for (let i = 0; i < 6; i++) {
      check = await next(true);
      expect(check.status).toBe('ok');
      check = await next(false);
    }
    for (let i = 0; i < 4; i++) await next(false);
  }
  expect(history.checkChanges(check.id, 0)).toBe(0);
  expect(flapping(check.id)).toEqual([]);
  // Daily uptime still counts every probe: 12 failures out of 33.
  expect(history.checks(check.id, ['2026-12-11']).uptime30d).toBeCloseTo((21 / 33) * 100);

  // Three real outages, each confirmed on its second failure and over within the same minute it began.
  for (let i = 0; i < 3; i++) {
    await next(true);
    expect((await next(true)).status).toBe('down');
    expect((await next(false)).status).toBe('ok');
    await next(false);
  }
  expect(history.checkChanges(check.id, 0)).toBe(6);
  expect(flapping(check.id)).toEqual(['6 up/down changes in 24 h']);
  history.close();
});

test('a restart keeps an ongoing outage down instead of resolving it', async () => {
  const config = checksConfig(30, '60s');
  const dataDir = mkdtempSync(join(tmpdir(), 'kw-checks-'));
  dirs.push(dataDir);
  let at = Date.parse('2026-12-11T12:00:00Z');
  const sent: string[] = [];
  const channel = { kind: 'ntfy', url: 'https://ntfy.example.test', topic: 'invented-topic' } as const;
  const notifier = createNotifier(notifySchema.parse({ enabled: true, resolved: true, channels: [channel] }), {
    dataDir: '',
    memory: true,
    timezone: 'UTC',
    now: () => new Date(at),
    log: () => {},
    fetch: async (_url, init) => {
      sent.push(String((JSON.parse(String(init.body)) as { title: unknown }).title));
      return new Response('ok');
    },
  });
  const minute = async (collector: Collector, history: History) => {
    const check = await probe(collector, history, new Date(at), true);
    await notifier.onSnapshot(ruleFindings([], [check], []), []);
    at += 60_000;
    return check.status;
  };

  let history = new History(dataDir);
  let collector = checksCollector(config.collectors.checks, 'UTC', 30, history.lastCheckStatus());
  await probe(collector, history, new Date(at), false);
  const before: string[] = [];
  for (let i = 0; i < 30; i++) before.push(await minute(collector, history));
  expect(before.at(-1)).toBe('down');
  expect(sent).toEqual(['Site down']);

  // Restart: new collector, history reopened. The check is still down from its first probe.
  history.close();
  history = new History(dataDir);
  collector = checksCollector(config.collectors.checks, 'UTC', 30, history.lastCheckStatus());
  const after: string[] = [];
  for (let i = 0; i < 30; i++) after.push(await minute(collector, history));
  expect(new Set(after)).toEqual(new Set(['down']));
  expect(sent).toEqual(['Site down']);

  // Without the saved status the check would wait 30 probes again and the notifier would call it resolved.
  const forgetful = checksCollector(config.collectors.checks, 'UTC', 30);
  for (let i = 0; i < 20; i++) await minute(forgetful, history);
  expect(sent).toEqual(['Site down', 'Resolved: Site down']);

  // A probe that succeeds ends the outage, and the next restart starts up.
  const { id } = await probe(collector, history, new Date(at), false);
  expect(history.lastCheckStatus().get(id)).toBe(true);
  history.close();
  notifier.close();
});

test('old confirmed changes age out, but each check keeps its latest for the next restart', () => {
  const history = new History('', true);
  const now = epoch(new Date('2026-12-11T12:00:00Z'));
  const old = now - 3 * DAY;
  history.record(
    [],
    [],
    [],
    [
      { id: 'a', ts: old, up: true },
      { id: 'a', ts: old + 60, up: false },
      { id: 'b', ts: old, up: true },
      { id: 'b', ts: now - 60, up: false },
    ],
  );
  history.maintain(now, '2026-01-01');
  expect(history.lastCheckStatus()).toEqual(
    new Map([
      ['a', false],
      ['b', false],
    ]),
  );
  // a keeps only its latest row. b keeps its old baseline, so its recent change still counts.
  expect(history.checkChanges('a', 0)).toBe(0);
  expect(history.checkChanges('b', now - DAY)).toBe(1);
  history.close();
});

test('maintenance keeps the baseline for changes inside the flapping window', () => {
  const history = new History('', true);
  const now = epoch(new Date('2026-12-11T12:00:00Z'));
  const hours = (n: number) => now - n * 3600;
  history.record(
    [],
    [],
    [],
    [
      { id: 'c', ts: hours(72), up: true },
      { id: 'c', ts: hours(60), up: false },
      { id: 'c', ts: hours(50), up: true },
      { id: 'c', ts: hours(3), up: false },
      { id: 'c', ts: hours(2), up: true },
      { id: 'c', ts: hours(1), up: false },
    ],
  );
  expect(history.checkChanges('c', now - DAY)).toBe(3);
  history.maintain(now, '2026-01-01');
  expect(history.checkChanges('c', now - DAY)).toBe(3);
  // Only the rows older than the newest one before the 48 h cutoff went.
  expect(history.checkChanges('c', 0)).toBe(3);
  expect(history.lastCheckStatus().get('c')).toBe(false);
  history.close();
});

test('a confirmed outage stays down while ping is unavailable', async () => {
  const config = parseConfig('collectors: {checks: {interval: 60s}}');
  config.collectors.checks.extra.push({ name: 'Router', kind: 'ping', target: '192.0.2.1' });
  const which = spyOn(Bun, 'which').mockReturnValue(null);
  let at = Date.parse('2026-12-11T12:00:00Z');
  const sent: string[] = [];
  const channel = { kind: 'ntfy', url: 'https://ntfy.example.test', topic: 'invented-topic' } as const;
  const notifier = createNotifier(notifySchema.parse({ enabled: true, resolved: true, channels: [channel] }), {
    dataDir: '',
    memory: true,
    timezone: 'UTC',
    now: () => new Date(at),
    log: () => {},
    fetch: async (_url, init) => {
      sent.push(String((JSON.parse(String(init.body)) as { title: unknown }).title));
      return new Response('ok');
    },
  });
  try {
    const run = (collector: Collector) =>
      collector.run({ now: new Date(at), signal: new AbortController().signal, hosts: () => [], apps: () => [] });
    // Never seen down: an inconclusive probe is just unknown.
    const first = await run(checksCollector(config.collectors.checks, 'UTC'));
    const id = first.checks?.[0]?.id ?? '';
    expect(first.checks?.[0]?.status).toBe('unknown');

    // Down when Keepwatch stopped; after the restart ping is missing.
    const collector = checksCollector(config.collectors.checks, 'UTC', 1, new Map([[id, false]]));
    for (let i = 0; i < 30; i++) {
      const result = await run(collector);
      expect(result.checks?.map(({ status }) => status)).toEqual(['down']);
      expect(result.warning).toBe('Ping is unavailable');
      expect(result.checkSamples).toEqual([]);
      expect(result.checkChanges).toEqual([]);
      await notifier.onSnapshot(ruleFindings([], result.checks ?? [], []), []);
      at += 60_000;
    }
    expect(sent).toEqual(['Router down']);
  } finally {
    which.mockRestore();
    notifier.close();
  }
});

test('a confirmed change survives a failed history write', async () => {
  const config = checksConfig(1, '60s');
  const dataDir = mkdtempSync(join(tmpdir(), 'kw-checks-'));
  dirs.push(dataDir);
  const at = Date.parse('2026-12-11T12:00:00Z');
  let history = new History(dataDir);
  const collector = checksCollector(config.collectors.checks, 'UTC', 1, history.lastCheckStatus());
  const { id } = await probe(collector, history, new Date(at), false);
  expect(history.lastCheckStatus().get(id)).toBe(true);

  // The outage is confirmed, but saving it fails. The next failed probe changes nothing new, yet the change is sent
  // again and saved with its original time.
  expect((await probe(collector, history, new Date(at + 60_000), true, true)).status).toBe('down');
  expect((await probe(collector, history, new Date(at + 120_000), true)).status).toBe('down');
  expect(history.lastCheckStatus().get(id)).toBe(false);
  expect(history.checkChanges(id, epoch(new Date(at + 60_000)))).toBe(1);
  expect(history.checkChanges(id, epoch(new Date(at + 61_000)))).toBe(0);

  // Restart: still down. Once saved, a change is not sent again.
  history.close();
  history = new History(dataDir);
  const restarted = checksCollector(config.collectors.checks, 'UTC', 1, history.lastCheckStatus());
  expect((await probe(restarted, history, new Date(at + 180_000), true)).status).toBe('down');
  failing = true;
  const again = await collector.run({
    now: new Date(at + 240_000),
    signal: new AbortController().signal,
    hosts: () => [],
    apps: () => [],
  });
  expect(again.checkChanges).toEqual([]);
  history.close();
});
