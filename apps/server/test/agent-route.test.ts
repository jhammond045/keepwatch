import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../../agent/src/collect';
import { fakeMetrics, fakeRun, fullOutputs } from '../../agent/test/fakes';
import { addAgentToken } from '../src/agent-tokens';
import { createAgentApi, createApi } from '../src/api';
import { newCredential, writePrivate } from '../src/auth';
import { parseConfig } from '../src/config';
import { Keepwatch } from '../src/store/snapshot';
import { MINUTE } from '../src/time';

const dir = mkdtempSync(join(tmpdir(), 'kw-agent-route-'));
const tokensFile = join(dir, 'agent-tokens.json');
const passwordFile = join(dir, 'password.hash');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const start = Date.parse('2026-10-15T11:00:00Z');
const sample = (hostId: string) => {
  const run = fakeRun(fullOutputs);
  return collect(run, {
    hostId,
    hostname: `${hostId}.example.test`,
    intervalSeconds: 30,
    since: new Date(start - 3600_000),
    now: new Date(start),
    metrics: fakeMetrics(run),
  });
};

const report = (body: string, token?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body,
});
const url = 'http://keepwatch.example.test/api/agent/report';

test('the report route is 404 unless keepwatch_agent is enabled in live mode', async () => {
  const body = JSON.stringify(await sample('web-01'));
  for (const source of [
    '',
    `collectors: { keepwatch_agent: { enabled: true, tokens_file: ${tokensFile} } }`,
    `mode: live\ncollectors: { checks: { enabled: false } }`,
  ]) {
    const watch = new Keepwatch(parseConfig(source), { memory: true });
    try {
      expect((await createApi(watch).request(url, report(body))).status).toBe(404);
    } finally {
      await watch.close();
    }
  }
});

test('bearer per host, size cap and rate limit, without a session; a valid report reaches the collector', async () => {
  writePrivate(
    passwordFile,
    await Bun.password.hash(newCredential(), { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const token = addAgentToken(tokensFile, 'web-01');
  const other = addAgentToken(tokensFile, 'nas-01');
  const watch = new Keepwatch(
    parseConfig(`
      mode: live
      auth: { password_hash_file: ${passwordFile} }
      collectors:
        checks: { enabled: false }
        keepwatch_agent: { enabled: true, interval: 5s, tokens_file: ${tokensFile} }
    `),
    { memory: true },
  );
  // Real time, so the collector (which reads the wall clock) sees a fresh report. A minute back, so the usage history
  // the report records falls in a finished minute.
  let clock = Date.now() - 60_000;
  const api = createApi(watch, undefined, () => clock);
  const body = JSON.stringify(await sample('web-01'));
  try {
    // The rest of /api checks origin and session; the agent route, posted to a non-local host name, needs only its token.
    expect((await api.request('http://keepwatch.example.test/api/overview')).status).toBe(403);
    expect((await api.request('http://localhost:8762/api/overview')).status).toBe(401);

    const missing = await api.request(url, report(body));
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');
    expect((await api.request(url, report(body, 'B'.repeat(43)))).status).toBe(401);
    expect((await api.request(url, report(body, other))).status).toBe(403);

    const big = JSON.stringify({ ...(await sample('web-01')), hostname: 'x'.repeat(300 * 1024) });
    expect((await api.request(url, report(big, token))).status).toBe(413);
    expect(watch.agentInbox.latest()).toEqual([]);

    // One report per half interval (2.5 s here), counted from the last attempt.
    clock += 3000;
    expect((await api.request(url, report(body, token))).status).toBe(204);
    clock += 1000;
    const limited = await api.request(url, report(body, token));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('2');
    clock += 2000;
    expect((await api.request(url, report(body, token))).status).toBe(204);
    expect(watch.agentInbox.latest().map(({ report }) => report.hostId)).toEqual(['web-01']);

    const { promise: collected, resolve } = Promise.withResolvers<void>();
    const unsubscribe = watch.subscribe((event) => {
      if (event.type === 'collector' && event.status.id === 'agent' && event.status.lastRunAt) resolve();
    });
    try {
      watch.start();
      const timeout = AbortSignal.timeout(2500);
      await Promise.race([
        collected,
        new Promise<never>((_, reject) =>
          timeout.addEventListener('abort', () => reject(timeout.reason), { once: true }),
        ),
      ]);
    } finally {
      unsubscribe();
    }
    expect(watch.read().collectors.find(({ id }) => id === 'agent')).toMatchObject({
      name: 'Keepwatch agents',
      intervalSeconds: 5,
      status: 'ok',
    });
    expect(watch.host('web-01')).toMatchObject({ kind: 'device', name: 'web-01.example.test', status: 'ok' });
    expect(watch.host('web-01')?.disks?.map(({ id }) => id)).toEqual(['sda', 'nvme0']);
    // A host only the agent reports counts as up in the overview and in the recorded lab history alike.
    expect(watch.read().overview.hosts).toEqual({ up: 1, total: 1 });
    expect(watch.metrics('lab', 'hostsUp', MINUTE, 2).values).toContain(1);
    // An agent-only host gets its usage and history from the agent.
    expect(watch.host('web-01')).toMatchObject({ cpuPct: 40, uptimeSeconds: 123456 });
    expect(watch.metrics('web-01', 'cpu', 60, 5).values).toContain(40);
    expect(
      watch
        .read()
        .services.filter(({ hostId }) => hostId === 'web-01')
        .map(({ name }) => name),
    ).toContain('tasks-web');
  } finally {
    await watch.close();
  }
});

test('a host enrolled as agent:web-01 never shares history with the agent usage of web-01', async () => {
  const file = join(dir, 'agent-tokens-ids.json');
  const tokens = { 'web-01': addAgentToken(file, 'web-01'), 'agent:web-01': addAgentToken(file, 'agent:web-01') };
  const watch = new Keepwatch(
    parseConfig(`
      mode: live
      collectors:
        checks: { enabled: false }
        keepwatch_agent: { enabled: true, interval: 5s, tokens_file: ${file} }
    `),
    { memory: true },
  );
  const api = createApi(watch, undefined, () => Date.now() - 60_000);
  try {
    const plain = await sample('web-01');
    const lookalike = { ...(await sample('agent:web-01')), metrics: { cpuPct: 7 } };
    expect((await api.request(url, report(JSON.stringify(plain), tokens['web-01']))).status).toBe(204);
    expect((await api.request(url, report(JSON.stringify(lookalike), tokens['agent:web-01']))).status).toBe(204);
    const { promise: collected, resolve } = Promise.withResolvers<void>();
    const unsubscribe = watch.subscribe((event) => {
      if (event.type === 'collector' && event.status.id === 'agent' && event.status.lastRunAt) resolve();
    });
    try {
      watch.start();
      await Promise.race([collected, Bun.sleep(2500).then(() => Promise.reject(new Error('no collector run')))]);
    } finally {
      unsubscribe();
    }
    const cpu = (id: string) => watch.metrics(id, 'cpu', 60, 5).values.filter((value) => value !== null);
    expect(cpu('web-01')).toEqual([40]);
    expect(cpu('agent:web-01')).toEqual([7]);
    // Range queries read the same history: an agent-only host's range is its agent/<id> series.
    const range = (id: string) => watch.metricsRange(id, 'cpu', '24h');
    expect(range('web-01').values.filter((value) => value !== null)).toEqual([40]);
    expect(range('web-01')).toEqual(range('agent/web-01'));
    expect(range('agent:web-01').values.filter((value) => value !== null)).toEqual([7]);
  } finally {
    await watch.close();
  }
});

test('the agent-only listener serves the report route and nothing else', async () => {
  const watch = new Keepwatch(
    parseConfig(`
      mode: live
      collectors:
        checks: { enabled: false }
        keepwatch_agent: { enabled: true, tokens_file: ${tokensFile}, listen: { host: 127.0.0.1, port: 18999 } }
    `),
    { memory: true },
  );
  try {
    const handle = createAgentApi(watch);
    const base = 'http://192.0.2.10:18999';
    expect((await handle(new Request(`${base}/`))).status).toBe(404);
    expect((await handle(new Request(`${base}/api/health`))).status).toBe(404);
    expect((await handle(new Request(`${base}/api/agent/report`))).status).toBe(404);
    const unsigned = await handle(
      new Request(`${base}/api/agent/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    );
    expect(unsigned.status).toBe(401);
  } finally {
    await watch.close();
  }
});
