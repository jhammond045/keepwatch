import { expect, test } from 'bun:test';
import type { CollectorStatus } from '@keepwatch/shared';
import { z } from 'zod';
import { visibleSuggestions } from '../src/apps';
import { beszelCollector } from '../src/collectors/beszel';
import { checksCollector, nextCheckState } from '../src/collectors/checks';
import { type Fetch, requestFailure, sourceJson } from '../src/collectors/http';
import { parseNginx } from '../src/collectors/nginx';
import { Scheduler } from '../src/collectors/scheduler';
import type { CollectorContext } from '../src/collectors/types';
import { parseConfig } from '../src/config';

const context = () =>
  ({
    now: new Date('2026-10-15T11:00:00Z'),
    signal: new AbortController().signal,
    hosts: () => [],
    apps: () => [],
  }) satisfies CollectorContext;

test('nginx discovery prefers TLS and matches a named upstream to its host and port', () => {
  const result = parseNginx(`
    upstream atlas { server 192.0.2.14:7443; server 192.0.2.15:7443 backup; }
    server { listen 80; server_name atlas.example.test; return 301 https://\${host}$request_uri; }
    server {
      listen [::]:443 ssl;
      server_name "atlas.example.test" *.example.test;
      location / { proxy_pass http://atlas; }
    }
    # server { server_name ignored.example.test; }
    server { listen 8088; server_name static.example.test; root /srv/synthetic; }
  `);
  expect(result).toHaveLength(2);
  const suggestions = visibleSuggestions(
    result,
    [],
    new Set(),
    [
      {
        id: 'atlas',
        name: 'Synthetic atlas',
        kind: 'vm',
        status: 'ok',
        ip: '192.0.2.14',
      },
    ],
    [],
  );
  expect(suggestions[0]).toMatchObject({
    hostId: 'atlas',
    url: 'https://atlas.example.test',
    port: 7443,
    source: 'nginx',
  });
  expect(suggestions[1]?.url).toBe('http://static.example.test:8088');
});

test('Beszel authenticates through PocketBase and reads metrics and container bindings', async () => {
  const { beszel } = parseConfig(`
    collectors:
      beszel:
        enabled: true
        url: https://agent.example.test
        credentials_file: env:KEEPWATCH_FAKE_BESZEL
  `).collectors;
  if (!beszel.enabled) throw new Error('Invalid fixture config');
  process.env.KEEPWATCH_FAKE_BESZEL = JSON.stringify({ email: 'reader@example.test', password: 'fixture-placeholder' });
  const fetcher: Fetch = async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/auth-with-password')) {
      expect(options?.method).toBe('POST');
      expect(JSON.parse(String(options?.body))).toMatchObject({ identity: 'reader@example.test' });
      return Response.json({ token: 'synthetic-auth-token' });
    }
    expect(options?.method ?? 'GET').toBe('GET');
    expect(new Headers(options?.headers).get('Authorization')).toBe('synthetic-auth-token');
    const collection = pathname.split('/').at(-2);
    const responses: Record<string, unknown[]> = {
      systems: [{ id: 'alpha', name: 'Synthetic agent', host: '192.0.2.78', status: 'up', info: { u: 900 } }],
      system_stats: [{ stats: { cpu: 23, mem: [900, 450], du: 20, d: 40 } }],
      containers: [
        {
          id: 'worker',
          system: 'alpha',
          name: 'worker-old',
          status: 'running',
          cpu: 5,
          memory: 2,
          ports: '0.0.0.0:8080->80/tcp, [::]:1443->443/tcp, 0.0.0.0:53->53/udp, 9000/tcp',
        },
      ],
    };
    if (!collection || !responses[collection]) throw new Error('Unexpected synthetic Beszel request');
    return Response.json({ items: responses[collection], totalPages: 1 });
  };
  try {
    const result = await beszelCollector(beszel, fetcher).run(context());
    expect(result.hosts?.[0]).toMatchObject({ status: 'ok', cpuPct: 23, memory: { used: 450, total: 900 } });
    expect(result.metrics?.find(({ metric }) => metric === 'diskPct')?.value).toBe(50);
    expect(result.services?.[0]).toMatchObject({
      hostId: 'beszel:alpha',
      source: 'beszel',
      state: 'running',
      memoryBytes: 2 * 1024 * 1024,
      ports: [
        { port: 8080, protocol: 'tcp' },
        { port: 1443, protocol: 'tcp' },
        { port: 53, protocol: 'udp' },
      ],
    });
  } finally {
    delete process.env.KEEPWATCH_FAKE_BESZEL;
  }
});

test('probes HTTP and TCP on loopback and records degradation', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      expect(request.method).toBe('GET');
      return new Response(null, { status: request.url.endsWith('/missing') ? 404 : 204 });
    },
  });
  try {
    const checks = parseConfig('').collectors.checks;
    checks.extra.push({ name: 'Synthetic TCP', kind: 'tcp', target: `127.0.0.1:${server.port}` });
    const result = await checksCollector(checks, 'UTC').run({
      ...context(),
      apps: () => [
        {
          id: 'portal',
          name: 'Synthetic app',
          group: 'Test',
          status: 'unknown',
          auth: 'unknown',
          pinned: false,
          source: 'config',
          urls: [
            { kind: 'lan', url: `${server.url.origin}/missing` },
            { kind: 'lan', url: server.url.origin },
          ],
        },
      ],
    });
    expect(result.checks?.map(({ status }) => status)).toEqual(['warn', 'ok', 'ok']);
    expect(result.checkSamples?.map(({ state }) => state)).toEqual(['d', 'u', 'u']);
    // Latency for each check; the first confirmed status of each (degraded counts as up) for the flapping rule.
    expect(result.metrics?.filter(({ metric }) => metric === 'latencyMs')).toHaveLength(3);
    expect(result.checkChanges?.map(({ up }) => up)).toEqual([true, true, true]);
  } finally {
    await server.stop(true);
  }
});

test('a failed probe counts as down only after down_after in a row', () => {
  const run = (probes: Parameters<typeof nextCheckState>[1][], downAfter: number) => {
    let state: ReturnType<typeof nextCheckState> | undefined;
    return probes.map((probe) => {
      state = nextCheckState(state, probe, downAfter);
      return state.status;
    });
  };
  expect(run(['ok', 'down', 'ok'], 1)).toEqual(['ok', 'down', 'ok']);
  expect(run(['ok', 'down', 'ok', 'down', 'down', 'down', 'ok'], 3)).toEqual([
    'ok',
    'ok',
    'ok',
    'ok',
    'ok',
    'down',
    'ok',
  ]);
  // A pending failure keeps a degraded status; with no status yet it is unknown.
  expect(run(['warn', 'down'], 2)).toEqual(['warn', 'warn']);
  expect(run(['down', 'down'], 2)).toEqual(['unknown', 'down']);
});

test('down_after holds the status; daily uptime keeps every failed probe', async () => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(null, { status: 204 }) });
  const target = `127.0.0.1:${server.port}`;
  const checks = parseConfig('').collectors.checks;
  checks.extra.push({ name: 'Default', kind: 'tcp', target }, { name: 'Patient', kind: 'tcp', target, down_after: 3 });
  const collector = checksCollector(checks, 'UTC', 2);
  const run = async () => {
    const result = await collector.run(context());
    result.saved?.();
    return {
      status: result.checks?.map(({ status }) => status),
      days: result.checkSamples?.map(({ state }) => state),
      changes: result.checkChanges?.map(({ up }) => up),
    };
  };
  try {
    // The first known status is saved as a baseline.
    expect(await run()).toEqual({ status: ['ok', 'ok'], days: ['u', 'u'], changes: [true, true] });
  } finally {
    await server.stop(true);
  }
  expect(await run()).toEqual({ status: ['ok', 'ok'], days: ['x', 'x'], changes: [] });
  expect(await run()).toEqual({ status: ['down', 'ok'], days: ['x', 'x'], changes: [false] });
  expect(await run()).toEqual({ status: ['down', 'down'], days: ['x', 'x'], changes: [false] });
});

test('a check restored as down stays down on its next failure', async () => {
  const checks = parseConfig('').collectors.checks;
  checks.extra.push({ name: 'Closed', kind: 'tcp', target: '127.0.0.1:1' });
  const [check] = (await checksCollector(checks, 'UTC').run(context())).checks ?? [];
  const restored = checksCollector(checks, 'UTC', 5, new Map([[check?.id ?? '', false]]));
  const result = await restored.run(context());
  expect(result.checks?.map(({ status }) => status)).toEqual(['down']);
  expect(result.checkChanges).toEqual([]);
});

test('scheduler waits for each run before retrying and reports a sanitized failure', async () => {
  let calls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const seen: CollectorStatus[] = [];
  let ready: () => void = () => {};
  const twoResults = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const scheduler = new Scheduler(
    [
      {
        id: 'sample',
        name: 'Synthetic collector',
        kind: 'test',
        intervalSeconds: 0.005,
        async run() {
          calls++;
          maxConcurrent = Math.max(maxConcurrent, ++concurrent);
          await Bun.sleep(15);
          concurrent--;
          if (calls === 1) return { items: 'synthetic host' };
          throw new Error('fixture-placeholder');
        },
      },
    ],
    context(),
    (status) => {
      seen.push(status);
      if (seen.length === 2) ready();
    },
  );
  try {
    scheduler.start();
    scheduler.start();
    await twoResults;
    expect(maxConcurrent).toBe(1);
    expect(seen.map(({ status }) => status)).toEqual(['ok', 'error']);
    expect(seen[1]?.error).toBe('Collection failed');
  } finally {
    await scheduler.stop();
  }
});

/** Shaped like what Bun's fetch throws: a TypeError with a `code`, or a DOMException. */
const fetchError = (code: string) =>
  Object.assign(new TypeError(`${code}: http://192.0.2.1/api secret detail`), { code });

test('request failures map to a short reason', () => {
  expect(requestFailure(fetchError('ECONNREFUSED'))).toBe('refused');
  expect(requestFailure(fetchError('ECONNRESET'))).toBe('reset');
  expect(requestFailure(fetchError('ETIMEDOUT'))).toBe('timeout');
  expect(requestFailure(new DOMException('The operation timed out.', 'TimeoutError'))).toBe('timeout');
  expect(requestFailure(new DOMException('The operation was aborted.', 'AbortError'))).toBe('cancelled');
  expect(requestFailure(fetchError('EHOSTUNREACH'))).toBe('unreachable');
  expect(requestFailure(fetchError('ENETUNREACH'))).toBe('unreachable');
  expect(requestFailure(fetchError('ENOTFOUND'))).toBe('dns');
  expect(requestFailure(fetchError('EAI_AGAIN'))).toBe('dns');
  expect(requestFailure(fetchError('UnexpectedRedirect'))).toBe('redirect');
  expect(requestFailure(fetchError('EPROTO'))).toBe('tls');
  expect(requestFailure(fetchError('DEPTH_ZERO_SELF_SIGNED_CERT'))).toBe('tls');
  // Node's fetch wraps the socket error in `cause`.
  expect(requestFailure(new TypeError('fetch failed', { cause: fetchError('ECONNREFUSED') }))).toBe('refused');
  expect(requestFailure(new Error('something else'))).toBe('failed');
  expect(requestFailure('not an error')).toBe('failed');
});

test('sourceJson names the source and the reason, never the url, body or client message', async () => {
  const read = (fetcher: Fetch) =>
    sourceJson(
      'Example',
      fetcher,
      'http://192.0.2.1/api',
      z.object({ ok: z.boolean() }),
      new AbortController().signal,
    ).then(
      () => 'no error',
      (e: unknown) => (e instanceof Error ? e.message : 'not an Error'),
    );
  const failing =
    (error: unknown): Fetch =>
    async () => {
      throw error;
    };
  expect(await read(failing(fetchError('ECONNREFUSED')))).toBe('Example refused the connection');
  expect(await read(failing(fetchError('ECONNRESET')))).toBe('Example closed the connection');
  expect(await read(failing(new DOMException('The operation timed out.', 'TimeoutError')))).toBe('Example timed out');
  expect(await read(failing(fetchError('EHOSTUNREACH')))).toBe('Example is unreachable');
  expect(await read(failing(fetchError('ENOTFOUND')))).toBe('Example host name not found');
  expect(await read(failing(fetchError('UnexpectedRedirect')))).toBe('Example answered with a redirect');
  expect(await read(failing(fetchError('DEPTH_ZERO_SELF_SIGNED_CERT')))).toBe('Example TLS handshake failed');
  expect(await read(failing(new Error('anything else')))).toBe('Example request failed');
  expect(await read(async () => new Response('<html>Login</html>'))).toBe('Example returned unexpected data');
  expect(await read(async () => Response.json({ ok: 'yes' }))).toBe('Example returned unexpected data');
  expect(await read(async () => new Response('secret page body', { status: 403 }))).toBe('Example returned HTTP 403');
  expect(await read(async () => Response.json({ ok: true }))).toBe('no error');
});
