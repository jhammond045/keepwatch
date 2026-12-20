import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActionRoutes, ApiRoutes } from '@keepwatch/shared';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serveStatic } from 'hono/bun';
import { getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import metadata from '../package.json';
import { ActionError, NO_OWNER } from './actions/engine';
import { runbookIdSchema } from './actions/types';
import {
  bearerName,
  credentialHash,
  isCredential,
  isLoopback,
  loginLimiter,
  maxPasswordLength,
  newCredential,
  readPasswordHash,
  sessionCookie,
  sessionSeconds,
} from './auth';
import { handleAgentReport } from './collectors/agent';
import { appInput, appPatch } from './config';
import { parseFleet } from './fleet';
import { inventoryReviews } from './inventory-reviews';
import { handleMcpHttp } from './mcp';
import { muteInput } from './mutes';
import { scheduleInput } from './schedules';
import { InventoryConflict } from './store/inventory';
import type { Keepwatch } from './store/snapshot';

const devOrigins = ['http://localhost:8763', 'http://127.0.0.1:8763', 'http://[::1]:8763'];
const demoInput = z.object({ set: z.enum(['typical', 'incident']) });
const planInput = z.object({
  runbookId: runbookIdSchema,
  hostId: z.string().min(1).max(200),
  params: z
    .record(z.string(), z.union([z.string().max(2000), z.number(), z.array(z.string().max(200)).max(50)]))
    .default({}),
});
const logsQuery = z.object({
  q: z.string().max(200).optional(),
  host: z.string().max(200).optional(),
  level: z.enum(['info', 'warn', 'error']).optional(),
  before: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const metricsQuery = z.object({
  id: z.string().min(1).max(200),
  metric: z.enum(['cpu', 'memoryPct', 'diskPct', 'latencyMs', 'hostsUp']),
  range: z.enum(['24h', '7d', '30d', '90d', '1y']).default('24h'),
});
const loginInput = z.object({ password: z.string().min(1).max(maxPasswordLength) });
const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const authority = /^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i;
const notFound = { error: 'Not found' };
const invalid = { error: 'Invalid request body' };
const unauthorized = { error: 'Authentication required' };
const wrongPassword = { error: 'Incorrect password' };

type RequestEnv = {
  Bindings: { clientIp?: string };
  Variables: { secure: boolean; clientIp: string; sessionHash?: string; mcpClient?: string };
};

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/** HTTPS reverse proxies Keepwatch trusts: one on this machine, or one listed in `server.trusted_proxies`. */
export interface ProxyTrust {
  proxies: string[];
  /** Host names a remote proxy may forward (`server.allowed_hosts`). */
  hosts: string[];
}

function requestOrigin(
  request: Request,
  bindHost: string,
  clientIp: string,
  configured: boolean,
  trust: ProxyTrust = { proxies: [], hosts: [] },
) {
  const url = new URL(request.url);
  const host = request.headers.get('host') ?? url.host;
  if (!authority.test(host) || URL.parse(`${url.protocol}//${host}`)?.host !== url.host) return;
  const name = hostname(url);
  // A remote proxy is trusted only from its listed address and only for the listed host names.
  const remoteProxy = trust.proxies.includes(clientIp) && trust.hosts.includes(name.toLowerCase());
  const proxyHttps =
    configured && (isLoopback(clientIp) || remoteProxy) && request.headers.get('x-forwarded-proto') === 'https';
  if (!isLoopback(name) && name !== bindHost && !proxyHttps) {
    const wild = bindHost === '0.0.0.0' || bindHost === '::';
    if (
      !wild ||
      !Object.values(networkInterfaces()).some((interfaces) => interfaces?.some(({ address }) => address === name))
    )
      return;
  }
  const ownOrigin = proxyHttps ? URL.parse(`https://${host}`)?.origin : url.origin;
  const origin = request.headers.get('origin');
  if (origin && origin !== ownOrigin && !(isLoopback(name) && devOrigins.includes(origin))) return;
  const forwardedIp = proxyHttps ? request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() : undefined;
  return {
    secure: proxyHttps || url.protocol === 'https:',
    clientIp: forwardedIp && isIP(forwardedIp) ? forwardedIp : clientIp,
  };
}

/**
 * Hashed build assets never change, so browsers keep them for a year. Everything else (index.html, sw.js, the web app
 * manifest, icons) is revalidated on each use so a new build and its service worker show up at once.
 */
export function staticCache(path: string) {
  return path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
}

async function json(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return;
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

/** The agent-only listener (`collectors.keepwatch_agent.listen`): the report route and nothing else. */
export function createAgentApi(watch: Keepwatch, now = Date.now) {
  return (request: Request) => {
    const settings = watch.config.collectors.keepwatch_agent;
    const path = new URL(request.url).pathname;
    if (watch.config.mode !== 'live' || !settings.enabled || request.method !== 'POST' || path !== '/api/agent/report')
      return Response.json(notFound, { status: 404 });
    return handleAgentReport(request, { inbox: watch.agentInbox, tokensFile: settings.tokens_file, now: now() });
  };
}

export function createApi(watch: Keepwatch, dist = webRoot, now = Date.now) {
  const api = new Hono<RequestEnv>();
  const passwordHash = readPasswordHash(watch.config);
  const configured = passwordHash !== undefined;
  const host = watch.config.server.host;
  const bindHost = host.includes(':') ? hostname(new URL(`http://[${host}]`)) : host.toLowerCase();
  const proxyTrust: ProxyTrust = {
    proxies: watch.config.server.trusted_proxies,
    hosts: watch.config.server.allowed_hosts.map((h) => h.toLowerCase()),
  };
  const takeLoginAttempt = loginLimiter();
  const cookie = { httpOnly: true, sameSite: 'Strict' as const, path: '/', maxAge: sessionSeconds };
  const sessionHash = (credential: string | undefined) =>
    credential && isCredential(credential) ? credentialHash(credential) : undefined;
  const expiresAt = (at: number) => at + sessionSeconds * 1000;
  const authAction = (method: string, path: string) =>
    method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/logout');

  // keepwatch-agent pushes with a per-host bearer token and no cookies, so this route sits before the origin and
  // session checks. The handler caps the body at 256 KB and rate-limits each host itself.
  api.post('/api/agent/report', (c) => {
    const settings = watch.config.collectors.keepwatch_agent;
    if (watch.config.mode !== 'live' || !settings.enabled) return c.json(notFound, 404);
    return handleAgentReport(c.req.raw, { inbox: watch.agentInbox, tokensFile: settings.tokens_file, now: now() });
  });
  api.use(
    '/api/*',
    cors({ origin: devOrigins, credentials: true, allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'] }),
  );
  api.use('/api/*', async (c, next) => {
    const source = requestOrigin(c.req.raw, bindHost, c.env?.clientIp ?? '', configured, proxyTrust);
    if (!source) return c.json({ error: 'Request origin is not allowed' }, 403);
    c.set('secure', source.secure);
    c.set('clientIp', source.clientIp);
    c.header('Cache-Control', 'no-store');
    if (configured && !authAction(c.req.method, c.req.path)) {
      const credential = getCookie(c, sessionCookie);
      const hash = sessionHash(credential);
      const at = now();
      if (!credential || !hash || !watch.sessions.renewSession(hash, at, expiresAt(at)))
        return c.json(unauthorized, 401);
      c.set('sessionHash', hash);
      setCookie(c, sessionCookie, credential, { ...cookie, secure: source.secure });
    }
    await next();
    c.header('Cache-Control', 'no-store');
  });
  api.use('/api/*', bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: 'Request is too large' }, 413) }));

  api.post('/api/auth/login', async (c) => {
    if (!passwordHash) return c.json({ error: 'Owner login is disabled' }, 404);
    const retryAfter = takeLoginAttempt(c.get('clientIp'), now());
    if (retryAfter) {
      c.header('Retry-After', String(retryAfter));
      return c.json({ error: 'Too many sign-in attempts' }, 429);
    }
    const body = loginInput.safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    if (!(await Bun.password.verify(body.data.password, passwordHash, 'argon2id'))) return c.json(wrongPassword, 401);

    const credential = newCredential();
    const at = now();
    watch.sessions.createSession(
      credentialHash(credential),
      at,
      expiresAt(at),
      c.req.header('user-agent')?.slice(0, 1024) ?? '',
      sessionHash(getCookie(c, sessionCookie)),
    );
    setCookie(c, sessionCookie, credential, { ...cookie, secure: c.get('secure') });
    return c.json({ ok: true } satisfies ApiRoutes['POST /api/auth/login']);
  });
  api.post('/api/auth/logout', (c) => {
    const hash = sessionHash(getCookie(c, sessionCookie));
    if (hash) watch.sessions.deleteSession(hash);
    setCookie(c, sessionCookie, '', { ...cookie, maxAge: 0, secure: c.get('secure') });
    return c.json({ ok: true } satisfies ApiRoutes['POST /api/auth/logout']);
  });
  api.get('/api/auth/me', (c) => c.json({ configured, authenticated: true } satisfies ApiRoutes['GET /api/auth/me']));

  api.get('/api/health', (c) =>
    c.json({
      ok: true,
      version: metadata.version,
      mode: watch.config.mode,
      ...(watch.config.mode === 'demo' ? { set: watch.demoSet() } : {}),
    } satisfies ApiRoutes['GET /api/health']),
  );
  api.get('/api/overview', (c) => c.json(watch.read().overview));
  api.get('/api/hosts', (c) => c.json(watch.read().hosts));
  api.get('/api/hosts/:id', (c) => {
    const host = watch.host(c.req.param('id'));
    return host ? c.json(host) : c.json(notFound, 404);
  });
  // Paths and unit names: shown only behind the owner login, like the rest of the API.
  api.get('/api/hosts/:id/inventory', (c) => {
    const inventory = watch.hostInventory(c.req.param('id'));
    return inventory ? c.json(inventory satisfies ApiRoutes['GET /api/hosts/:id/inventory']) : c.json(notFound, 404);
  });
  // Apps with their code, deployments and suggestions (app-model.ts). Paths need the owner login like the rest.
  api.get('/api/fleet/apps', (c) => c.json(watch.read().fleetApps satisfies ApiRoutes['GET /api/fleet/apps']));
  api.get('/api/fleet/apps/:id', (c) => {
    const app = watch.read().fleetApps.apps.find((a) => a.id === c.req.param('id'));
    return app ? c.json(app satisfies ApiRoutes['GET /api/fleet/apps/:id']) : c.json(notFound, 404);
  });
  // Projects not in git or without a remote (app-model.ts `findUnversioned`). Paths need the owner login.
  api.get('/api/code/unversioned', (c) =>
    c.json(watch.read().fleetApps.unversioned satisfies ApiRoutes['GET /api/code/unversioned']),
  );
  // T3 Code inventory: environments and projects only, never threads.
  api.get('/api/t3/environments', (c) =>
    c.json({
      servers: watch.t3.serverStatus(),
      environments: watch.t3.environments(watch.read().details),
    } satisfies ApiRoutes['GET /api/t3/environments']),
  );
  api.get('/api/t3/projects', (c) => {
    const env = c.req.query('environment');
    const projects = watch.t3
      .logical()
      .map((p) => ({ ...p, checkouts: p.checkouts.filter((x) => !env || x.environmentId === env) }))
      .filter((p) => p.checkouts.length);
    return c.json({ projects } satisfies ApiRoutes['GET /api/t3/projects']);
  });
  api.get('/api/services', (c) => c.json(watch.read().services));
  api.get('/api/apps', (c) => c.json(watch.read().apps));
  api.post('/api/apps', async (c) => {
    const body = appInput.safeParse(await json(c.req.raw));
    return body.success ? c.json(watch.addApp(body.data), 201) : c.json(invalid, 400);
  });
  api.patch('/api/apps/:id', async (c) => {
    const body = appPatch.safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    const app = watch.patchApp(c.req.param('id'), body.data);
    return app ? c.json(app) : c.json(notFound, 404);
  });
  api.post('/api/apps/suggestions/:id/accept', (c) => {
    const app = watch.accept(c.req.param('id'));
    return app ? c.json(app) : c.json(notFound, 404);
  });
  api.post('/api/apps/suggestions/:id/ignore', (c) =>
    watch.ignore(c.req.param('id'))
      ? c.json({ ok: true } satisfies ApiRoutes['POST /api/apps/suggestions/:id/ignore'])
      : c.json(notFound, 404),
  );
  api.post('/api/demo', async (c) => {
    if (watch.config.mode !== 'demo') return c.json(notFound, 404);
    const body = demoInput.safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    watch.switchDemo(body.data.set);
    return c.json({ ok: true, set: body.data.set });
  });
  api.get('/api/monitors', (c) => c.json(watch.read().monitors));
  api.get('/api/metrics', (c) => {
    const query = metricsQuery.safeParse(c.req.query());
    if (!query.success) return c.json(invalid, 400);
    const { id, metric, range } = query.data;
    return c.json(watch.metricsRange(id, metric, range) satisfies ApiRoutes['GET /api/metrics']);
  });
  api.get('/api/backups', (c) => c.json(watch.read().backups));
  api.get('/api/security', (c) => c.json(watch.security()));
  api.post('/api/security/scan', (c) => {
    if (watch.config.mode === 'live' && !configured)
      return c.json({ error: 'Set an owner password before running a manual scan' }, 403);
    return c.json({ started: watch.scanNow() });
  });
  api.get('/api/findings', (c) => c.json(watch.read().findings));
  // Live actions, mutes and notify tests need an owner login: without one, any loopback client could change the lab.
  const ownerless = watch.config.mode === 'live' && !configured;
  const noMuteOwner = (c: Context) => c.json({ error: 'Set an owner password before muting' }, 403);
  const inConfig = (id: string) => watch.read().mutes.mutes.some((mute) => mute.id === id && mute.config);
  const setInConfig = (c: Context) => c.json({ error: 'Set in keepwatch.yaml' }, 409);
  api.get('/api/mutes', (c) => c.json(watch.read().mutes satisfies ApiRoutes['GET /api/mutes']));
  api.post('/api/mutes', async (c) => {
    if (ownerless) return noMuteOwner(c);
    const body = muteInput.safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    if (body.data.until && Date.parse(body.data.until) <= now()) return c.json(invalid, 400);
    if (watch.configMuteFor(body.data)) return setInConfig(c);
    const mute = watch.mute(body.data);
    return mute ? c.json(mute satisfies ApiRoutes['POST /api/mutes'], 201) : c.json(notFound, 404);
  });
  api.delete('/api/mutes/:id', (c) => {
    if (ownerless) return noMuteOwner(c);
    const id = c.req.param('id');
    if (inConfig(id)) return setInConfig(c);
    return watch.unmute(id) ? c.json({ ok: true } satisfies ApiRoutes['DELETE /api/mutes/:id']) : c.json(notFound, 404);
  });
  api.get('/api/collectors', (c) => c.json(watch.read().collectors));
  // Fleet map. Reads are open like the rest of the API; edits need an owner login in live mode.
  const noInventoryOwner = (c: Context) => c.json({ error: 'Set an owner password to edit the inventory' }, 403);
  api.get('/api/inventory', async (c) =>
    c.json((await watch.inventory.state(!ownerless)) satisfies ApiRoutes['GET /api/inventory']),
  );
  api.get('/api/inventory/history/:revision', (c) => {
    const version = watch.inventory.version(Number(c.req.param('revision')));
    return version
      ? c.json(version satisfies ApiRoutes['GET /api/inventory/history/:revision'])
      : c.json(notFound, 404);
  });
  // Validates a file for the import preview. Saves nothing.
  api.post('/api/inventory/import', async (c) => {
    if (ownerless) return noInventoryOwner(c);
    try {
      return c.json(parseFleet(await c.req.text()) satisfies ApiRoutes['POST /api/inventory/import']);
    } catch {
      return c.json({ error: 'Invalid inventory. Check IDs, references and uplinks.' }, 400);
    }
  });
  api.route('/api/inventory/proposals', inventoryReviews(watch, !ownerless));
  const inventorySave = z.strictObject({
    revision: z.number().int().nonnegative(),
    message: z.string().trim().min(1).max(180),
    inventory: z.unknown(),
  });
  api.post('/api/inventory', async (c) => {
    if (ownerless) return noInventoryOwner(c);
    const input = inventorySave.safeParse(await json(c.req.raw));
    if (!input.success) return c.json(invalid, 400);
    try {
      // A save against revision 0 must not slip under a seed nobody has read yet.
      await watch.inventory.seed();
      watch.inventory.save(input.data.revision, input.data.inventory, input.data.message, 'owner');
      watch.inventoryChanged();
    } catch (e) {
      if (e instanceof InventoryConflict) return c.json({ error: e.message }, 409);
      if (e instanceof z.ZodError)
        return c.json(
          {
            error: e.issues
              .slice(0, 3)
              .map((i) => `${i.path.join('.')} ${i.message}`)
              .join(', '),
          },
          400,
        );
      return c.json({ error: 'Cannot save. Check duplicate IDs, references and circular uplinks.' }, 400);
    }
    return c.json((await watch.inventory.state(true)) satisfies ApiRoutes['POST /api/inventory']);
  });
  api.get('/api/network', (c) => c.json(watch.network()));
  api.post('/api/network/probe', (c) => c.json({ started: watch.probeNow() }));
  const actionError = (c: Context, error: unknown) =>
    error instanceof ActionError
      ? c.json({ error: error.message }, error.status)
      : c.json({ error: 'Action failed' }, 500);
  const noOwner = (c: Context) => c.json({ error: NO_OWNER }, 403);
  api.get('/api/actions', (c) => {
    try {
      return c.json({ ...watch.actions.view(), schedules: watch.schedules.list() });
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.post('/api/actions/plan', async (c) => {
    if (ownerless) return noOwner(c);
    const body = planInput.safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    try {
      return c.json(await watch.actions.plan(body.data, 'owner'));
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.post('/api/actions/run', async (c) => {
    if (ownerless) return noOwner(c);
    const body = z.object({ planId: z.string().min(1).max(200) }).safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    try {
      return c.json(await watch.actions.run(body.data.planId, 'owner'));
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.get('/api/actions/runs/:id', (c) => {
    const run = watch.actions.get(c.req.param('id'));
    return run ? c.json(run) : c.json(notFound, 404);
  });
  for (const verb of ['rollback', 'cancel', 'release'] as const) {
    api.post(`/api/actions/runs/:id/${verb}`, async (c) => {
      if (ownerless) return noOwner(c);
      try {
        return c.json(await watch.actions[verb](c.req.param('id')));
      } catch (error) {
        return actionError(c, error);
      }
    });
  }
  api.get('/api/approvals', (c) => c.json(watch.actions.approvals()));
  api.post('/api/approvals/:id', async (c) => {
    if (ownerless) return noOwner(c);
    const body = z.object({ decision: z.enum(['approve', 'deny']) }).safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    try {
      return c.json(await watch.actions.decide(c.req.param('id'), body.data.decision));
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.get('/api/schedules', (c) => c.json(watch.schedules.list()));
  api.post('/api/schedules', async (c) => {
    if (ownerless) return noOwner(c);
    const body = scheduleInput.safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    const { hostId, ...params } = body.data;
    try {
      return c.json(await watch.actions.plan({ runbookId: 'power-schedule', hostId, params }, 'owner'));
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.patch('/api/schedules/:id', async (c) => {
    if (ownerless) return noOwner(c);
    const body = z.object({ active: z.boolean() }).safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    try {
      const schedule = watch.schedules.setActive(c.req.param('id'), body.data.active);
      watch.changed('actions');
      return c.json(schedule);
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.delete('/api/schedules/:id', (c) => {
    if (ownerless) return noOwner(c);
    try {
      watch.schedules.remove(c.req.param('id'));
      watch.changed('actions');
      return c.json({ ok: true } satisfies ActionRoutes['DELETE /api/schedules/:id']);
    } catch (error) {
      return actionError(c, error);
    }
  });
  api.get('/api/notify', (c) => c.json(watch.notifier.view()));
  api.post('/api/notify/test', async (c) => {
    if (ownerless) return c.json({ error: 'Set an owner password before sending tests' }, 403);
    return c.json(await watch.notifier.test());
  });
  api.get('/api/assistant', (c) => c.json(watch.assistant()));
  api.patch('/api/assistant/tools/:name', async (c) => {
    const body = z.object({ enabled: z.boolean() }).safeParse(await json(c.req.raw));
    if (!body.success) return c.json(invalid, 400);
    const tool = watch.assistantStore.setTool(c.req.param('name'), body.data.enabled, watch.demoSet());
    if (!tool) return c.json(notFound, 404);
    watch.changed('assistant');
    return c.json(tool);
  });
  api.get('/api/agents', (c) => c.json(watch.agents()));
  api.get('/api/logs', (c) => {
    const query = logsQuery.safeParse(c.req.query());
    if (!query.success) return c.json(invalid, 400);
    return c.json(watch.logs(query.data));
  });
  api.get('/api/events', (c) => {
    c.header('X-Accel-Buffering', 'no');
    const hash = c.get('sessionHash');
    return streamSSE(c, async (stream) => {
      const stillSignedIn = () => {
        if (!hash || watch.sessions.hasSession(hash, now())) return true;
        stream.abort();
        return false;
      };
      const unsubscribe = watch.subscribe((event) => {
        if (stillSignedIn()) void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => stream.abort());
      });
      const heartbeat = setInterval(() => {
        if (stillSignedIn()) void stream.write(': keepalive\n\n').catch(() => stream.abort());
      }, 15_000);
      try {
        await new Promise<void>((resolve) => {
          stream.onAbort(resolve);
          void stream.write(': connected\n\n').catch(() => stream.abort());
        });
      } finally {
        clearInterval(heartbeat);
        unsubscribe();
      }
    });
  });
  api.all('/api/*', (c) => c.json(notFound, 404));
  api.use(watch.config.mcp.http_path, async (c, next) => {
    if (!watch.config.mcp.enabled) return c.json(notFound, 404);
    if (!requestOrigin(c.req.raw, bindHost, c.env?.clientIp ?? '', configured, proxyTrust))
      return c.json({ error: 'Request origin is not allowed' }, 403);
    const client = configured ? bearerName(watch.config.mcp.tokens_file, c.req.header('authorization')) : undefined;
    if (configured && !client) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json(unauthorized, 401);
    }
    c.set('mcpClient', client);
    await next();
  });
  api.all(watch.config.mcp.http_path, bodyLimit({ maxSize: 256 * 1024 }), (c) =>
    handleMcpHttp(watch, c.req.raw, {
      assistant: watch.assistantStore,
      // Proposals wait for the owner, so without one nobody could review them.
      inventoryReadOnly: watch.config.mode === 'live' && !configured,
      client: c.get('mcpClient') ?? 'http',
      onCall: () => watch.changed('assistant'),
    }),
  );
  if (existsSync(join(dist, 'index.html'))) {
    api.get(
      '*',
      serveStatic({ root: dist, onFound: (_path, c) => c.header('Cache-Control', staticCache(c.req.path)) }),
    );
    api.get('*', async (c) => {
      if (c.req.header('accept')?.includes('text/html')) {
        c.header('Cache-Control', 'no-cache');
        return c.html(await Bun.file(join(dist, 'index.html')).text());
      }
      return c.notFound();
    });
  }
  api.onError((_error, c) => c.json({ error: 'Keepwatch request failed' }, 500));
  return api;
}
