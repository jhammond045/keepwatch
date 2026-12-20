import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionRoutes, ApiRoutes, KeepwatchEvent } from '@keepwatch/shared';
import { createApi } from '../src/api';
import { parseConfig } from '../src/config';
import { Keepwatch } from '../src/store/snapshot';

const payload = (method: string, data: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});

type Routes = ApiRoutes & ActionRoutes;

async function get<T extends keyof Routes & `GET ${string}`>(api: ReturnType<typeof createApi>, route: T) {
  const response = await api.request(route.slice(4));
  expect(response.status).toBe(200);
  return (await response.json()) as Routes[T];
}

test('serves every typed GET route, with ISO timestamps and CORS for web dev', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const api = createApi(watch);
  try {
    const overview = await get(api, 'GET /api/overview');
    const hosts = await get(api, 'GET /api/hosts');
    const services = await get(api, 'GET /api/services');
    const apps = await get(api, 'GET /api/apps');
    const monitors = await get(api, 'GET /api/monitors');
    const backups = await get(api, 'GET /api/backups');
    const findings = await get(api, 'GET /api/findings');
    const collectors = await get(api, 'GET /api/collectors');
    const health = await get(api, 'GET /api/health');
    const inventory = await get(api, 'GET /api/inventory');
    // The demo inventory is imported as revision 1 on first read.
    expect(inventory).toMatchObject({ revision: 1, editable: true, warnings: [] });
    expect(inventory.devices.length).toBeGreaterThan(0);
    expect(overview).toMatchObject({ mode: 'demo', hostSummaries: hosts, findings });
    expect(hosts[0]).toMatchObject({ id: expect.any(String), kind: expect.any(String), status: expect.any(String) });
    expect(services[0]).toMatchObject({ hostId: expect.any(String), ports: expect.any(Array) });
    expect(apps.suggestions[0]).toMatchObject({ source: expect.any(String), why: expect.any(String) });
    expect(monitors.monitors[0]?.days).toMatch(/^[udx-]{90}$/);
    expect(backups.items[0]?.lastGood).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(backups.jobs.every(({ time }) => Number.isFinite(Date.parse(time)))).toBe(true);
    expect(collectors[0]).toMatchObject({ intervalSeconds: expect.any(Number) });
    expect(health).toMatchObject({ mode: 'demo', ok: true, version: expect.any(String) });

    const guest = hosts.find(({ kind }) => kind === 'vm');
    const response = await api.request(`/api/hosts/${guest?.id}`, { headers: { Origin: 'http://localhost:8763' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:8763');
    expect(await response.json()).toMatchObject({ ...guest, pending: expect.any(Array) });
    expect((await api.request('/api/hosts/missing')).status).toBe(404);
    expect((await api.request('/api/health', { headers: { Origin: 'https://untrusted.example.test' } })).status).toBe(
      403,
    );
  } finally {
    await watch.close();
  }
});

test('serves metric history over a chosen range, and rejects unknown ranges and metrics', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const api = createApi(watch);
  const metrics = async (query: string) => {
    const response = await api.request(`/api/metrics?${query}`);
    expect(response.status).toBe(200);
    return (await response.json()) as ApiRoutes['GET /api/metrics'];
  };
  try {
    const host = watch.read().details.find(({ history }) => history?.cpu);
    const monitor = watch.read().monitors.monitors[0];
    if (!host || !monitor) throw new Error('Demo lab has no host history or monitor');
    const day = await metrics(`id=${host.id}&metric=cpu`);
    expect(day).toMatchObject({ range: '24h', stepSeconds: 300 });
    expect(day.values).toHaveLength(288);
    for (const range of ['7d', '30d', '90d', '1y'] as const) {
      const series = await metrics(`id=${host.id}&metric=memoryPct&range=${range}`);
      expect(series.range).toBe(range);
      expect(series.values.length).toBeLessThanOrEqual(400);
      expect(series.min).toHaveLength(series.values.length);
      expect(series.values.at(-1)).toBe(host.history?.memoryPct?.values.at(-1) ?? null);
      const ordered = series.values.every(
        (v, i) => v === null || ((series.min[i] ?? v) <= v && v <= (series.max[i] ?? v)),
      );
      expect(ordered).toBe(true);
    }
    const latency = await metrics(`id=${monitor.id}&metric=latencyMs&range=7d`);
    expect(latency.values.some((v) => v !== null)).toBe(true);
    const up = await metrics('id=lab&metric=hostsUp&range=30d');
    expect(up.values.every((v) => v !== null)).toBe(true);
    expect(up.values.at(-1)).toBe(watch.read().overview.hosts.up);
    // Ids that name Object.prototype members are unknown hosts, not a crash.
    for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      for (const metric of ['cpu', 'memoryPct', 'diskPct', 'latencyMs', 'hostsUp']) {
        const series = await metrics(`id=${id}&metric=${metric}&range=90d`);
        expect(series.values.every((v) => v === null)).toBe(true);
      }
    }
    expect((await api.request(`/api/metrics?id=${host.id}&metric=cpu&range=5y`)).status).toBe(400);
    expect((await api.request(`/api/metrics?id=${host.id}&metric=secrets`)).status).toBe(400);
  } finally {
    await watch.close();
  }
});

test('saves launcher edits and suggestion decisions across restarts, and switches demo sets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-apps-'));
  const config = parseConfig(`server: {data_dir: ${dir}}`);
  const watch = new Keepwatch(config);
  const api = createApi(watch);
  try {
    const response = await api.request(
      '/api/apps',
      payload('POST', {
        name: 'Synthetic portal',
        pinned: true,
        urls: [{ kind: 'lan', url: 'https://portal.example.test' }],
      }),
    );
    expect(response.status).toBe(201);
    const created = (await response.json()) as ApiRoutes['POST /api/apps'];
    expect(created).toMatchObject({ name: 'Synthetic portal', pinned: true, source: 'config' });
    const edited = await api.request(`/api/apps/${created.id}`, payload('PATCH', { name: 'Renamed portal' }));
    expect(await edited.json()).toMatchObject({ name: 'Renamed portal', pinned: true });
    expect(
      (await api.request('/api/apps', payload('POST', { name: 'Invalid', urls: [{ kind: 'lan', url: 'invalid' }] })))
        .status,
    ).toBe(400);
    const model = await get(api, 'GET /api/apps');
    const [accept, ignore] = model.suggestions;
    const accepted = await api.request(`/api/apps/suggestions/${accept?.id}/accept`, { method: 'POST' });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ name: accept?.name, source: accept?.source });
    expect((await api.request(`/api/apps/suggestions/${accept?.id}/accept`, { method: 'POST' })).status).toBe(200);
    const ignored = await api.request(`/api/apps/suggestions/${ignore?.id}/ignore`, { method: 'POST' });
    expect(await ignored.json()).toEqual({ ok: true });

    expect((await api.request('/api/demo', payload('POST', { set: 'incident' }))).status).toBe(200);
    const other = await get(api, 'GET /api/findings');
    expect(other.some((finding) => finding.severity === 'crit')).toBe(true);
    expect((await api.request('/api/demo', payload('POST', { set: 'bad-input' }))).status).toBe(400);

    const restored = new Keepwatch(config);
    try {
      expect(restored.read().apps.apps.find(({ id }) => id === created.id)).toMatchObject({
        name: 'Renamed portal',
        pinned: true,
      });
      expect(restored.read().apps.apps.some(({ id }) => id === `accepted-${accept?.id}`)).toBe(true);
      expect(restored.read().apps.suggestions.map(({ id }) => id)).not.toContain(ignore?.id);
    } finally {
      await restored.close();
    }
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

test('rejects demo switching in live mode and serves built SPA routes when present', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-spa-'));
  const watch = new Keepwatch(parseConfig('mode: live\ncollectors: {checks: {enabled: false}}'), { memory: true });
  try {
    await writeFile(join(dir, 'index.html'), '<html>Keepwatch UI</html>');
    await writeFile(join(dir, 'test.js'), 'console.log("test")');
    const api = createApi(watch, dir);
    expect((await api.request('/api/demo', payload('POST', { set: 'incident' }))).status).toBe(404);
    expect((await api.request('/api/hosts')).status).toBe(200);
    expect(await (await api.request('/')).text()).toContain('Keepwatch UI');
    expect(await (await api.request('/hosts/node', { headers: { Accept: 'text/html' } })).text()).toContain(
      'Keepwatch UI',
    );
    expect(await (await api.request('/test.js')).text()).toContain('console.log');
    expect((await api.request('/api/missing', { headers: { Accept: 'text/html' } })).status).toBe(404);
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

test('serves the installable web app: manifest and worker types, cache headers, API untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-pwa-'));
  const watch = new Keepwatch(parseConfig('mode: live\ncollectors: {checks: {enabled: false}}'), { memory: true });
  try {
    await mkdir(join(dir, 'assets'));
    await writeFile(join(dir, 'index.html'), '<html>Keepwatch UI</html>');
    await writeFile(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
    await writeFile(join(dir, 'manifest.webmanifest'), '{"name":"Keepwatch"}');
    await writeFile(join(dir, 'offline.html'), '<html>Offline</html>');
    await writeFile(join(dir, 'assets', 'index-AbC123.js'), 'console.log(1)');
    const api = createApi(watch, dir);
    const headers = async (path: string, init?: RequestInit) => {
      const response = await api.request(path, init);
      expect(response.status).toBe(200);
      return [response.headers.get('content-type'), response.headers.get('cache-control')];
    };
    expect(await headers('/manifest.webmanifest')).toEqual(['application/manifest+json', 'no-cache']);
    expect((await headers('/sw.js'))[0]).toMatch(/^text\/javascript/);
    expect((await headers('/sw.js'))[1]).toBe('no-cache');
    expect((await headers('/offline.html'))[1]).toBe('no-cache');
    expect((await headers('/'))[1]).toBe('no-cache');
    expect((await headers('/hosts/node', { headers: { Accept: 'text/html' } }))[1]).toBe('no-cache');
    expect(await headers('/assets/index-AbC123.js')).toEqual([
      'text/javascript; charset=utf-8',
      'public, max-age=31536000, immutable',
    ]);
    const hosts = await api.request('/api/hosts');
    expect(hosts.headers.get('cache-control')).toBe('no-store');
    const foreign = await api.request('/api/hosts', { headers: { Origin: 'https://evil.example.test' } });
    expect(foreign.status).toBe(403);
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

test('streams snapshot changes over SSE', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const api = createApi(watch);
  const response = await api.request('/api/events');
  const reader = response.body?.getReader();
  try {
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(reader).toBeDefined();
    await reader?.read();
    await api.request('/api/demo', payload('POST', { set: 'incident' }));
    const chunk = await reader?.read();
    const line = new TextDecoder().decode(chunk?.value).trim();
    const event = JSON.parse(line.slice('data: '.length)) as KeepwatchEvent;
    expect(event).toMatchObject({ type: 'snapshot', changed: expect.arrayContaining(['hosts', 'findings']) });
  } finally {
    await reader?.cancel();
    await watch.close();
  }
});

test('serves the phase 3–4 routes from fixtures in demo mode and refuses unbuilt writes', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const api = createApi(watch);
  try {
    const actions = await get(api, 'GET /api/actions');
    expect(actions.runbooks.length).toBeGreaterThan(0);
    expect((await get(api, 'GET /api/assistant')).tools.length).toBeGreaterThan(0);
    expect((await get(api, 'GET /api/agents')).secrets.every((s) => !('value' in s))).toBe(true);
    expect((await get(api, 'GET /api/approvals')).map((a) => a.kind)).toEqual(['mcp-tool']);
    const plan = await api.request(
      '/api/actions/plan',
      payload('POST', { runbookId: 'free-space', hostId: 'devbox', params: {} }),
    );
    expect(plan.status).toBe(200);
    expect(await plan.json()).toMatchObject({ runbookId: 'free-space', hostId: 'devbox', steps: expect.any(Array) });
    expect((await api.request('/api/actions/plan', payload('POST', { runbookId: 'rm-rf', hostId: 'x' }))).status).toBe(
      400,
    );
    expect((await api.request('/api/actions/run', payload('POST', { planId: 'plan-x' }))).status).toBe(404);
    expect((await api.request('/api/actions/runs/missing')).status).toBe(404);

    const [tool] = (await get(api, 'GET /api/assistant')).tools;
    const patch = (name: string, data: unknown) =>
      api.request(`/api/assistant/tools/${encodeURIComponent(name)}`, payload('PATCH', data));
    const flipped = await patch(tool?.name ?? '', { enabled: !tool?.enabled });
    expect(flipped.status).toBe(200);
    expect(await flipped.json()).toMatchObject({ name: tool?.name, enabled: !tool?.enabled });
    expect((await get(api, 'GET /api/assistant')).tools[0]?.enabled).toBe(!tool?.enabled);
    expect((await patch('no.such.tool', { enabled: true })).status).toBe(404);
    expect((await patch(tool?.name ?? '', { enabled: 'yes' })).status).toBe(400);
  } finally {
    await watch.close();
  }
});
