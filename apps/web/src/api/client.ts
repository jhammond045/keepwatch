import type { DemoSet } from '@keepwatch/fixtures';
import { metricRange as demoMetricRange, security as demoSecurity } from '@keepwatch/fixtures/api';
import { hostInventories as demoHostInventories } from '@keepwatch/fixtures/fleet';
import type { ApiRoutes, HistoryMetric, HistoryRange, MuteInput } from '@keepwatch/shared';
import {
  acceptDemoSuggestion,
  type CreateAppInput,
  createDemoApp,
  getDemoApps,
  getDemoBackups,
  getDemoCollectors,
  getDemoFindings,
  getDemoHostDetail,
  getDemoHosts,
  getDemoMonitors,
  getDemoMutes,
  getDemoOverview,
  getDemoServices,
  ignoreDemoSuggestion,
  muteDemo,
  type PatchAppInput,
  patchDemoApp,
  unmuteDemo,
} from './demoStore';

export type RuntimeMode = 'live' | 'demo';
/** Where demo data comes from: the server's own demo mode, or fixtures in the browser when no server answers. */
export type DemoSource = 'server' | 'browser';

const FORCE_DEMO = import.meta.env.VITE_DEMO === '1';
const DEMO_SETS: readonly DemoSet[] = ['typical', 'incident'];

let fallbackDemo = FORCE_DEMO;
/** The mode the server reported on /api/health; null until a server has answered. */
let serverMode: RuntimeMode | null = null;
let authConfigured = false;
let redirecting = false;
let currentDemoSet: DemoSet = 'typical';
const listeners = new Set<() => void>();

function notifyModeChange(): void {
  for (const fn of listeners) fn();
}

export function subscribeMode(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getRuntimeMode(): RuntimeMode {
  return fallbackDemo || serverMode === 'demo' ? 'demo' : 'live';
}

export function getDemoSource(): DemoSource | null {
  if (fallbackDemo) return 'browser';
  return serverMode === 'demo' ? 'server' : null;
}

/** True when data comes from browser fixtures rather than any server. */
export function isBrowserDemo(): boolean {
  return fallbackDemo;
}

export function getDemoSet(): DemoSet {
  return currentDemoSet;
}

/** Switches the demo scenario: on the server when it runs in demo mode, otherwise in the browser. */
export async function setDemoSet(set: DemoSet): Promise<void> {
  if (!fallbackDemo && serverMode === 'demo') {
    await fetchJson<{ ok: true; set: DemoSet }>('/api/demo', { method: 'POST', body: JSON.stringify({ set }) });
  }
  if (currentDemoSet === set) return;
  currentDemoSet = set;
  notifyModeChange();
}

export function isForcedDemo(): boolean {
  return FORCE_DEMO;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    url: string,
    /** The server answered with JSON, so a Keepwatch server is there (not a proxy or static host). */
    readonly fromServer = false,
    /** The server's short `error` text, when it sent one. */
    readonly detail?: string,
  ) {
    super(`API ${status} for ${url}`);
  }
}

/** The login page under the app's base path (`/login`, or `/keepwatch/login` on a sub-path install). */
// `|| '/'`: tests run outside Vite, where BASE_URL is unset.
export const basePath: string = import.meta.env.BASE_URL || '/';
export const loginPath = `${basePath}login`;
export const isLoginPath = (pathname: string) => pathname.replace(/\/+$/, '').toLowerCase() === loginPath.toLowerCase();

export function redirectToLogin(remember = true) {
  if (redirecting || isLoginPath(window.location.pathname)) return;
  redirecting = true;
  const { pathname, search, hash } = window.location;
  const next = remember ? `?next=${encodeURIComponent(pathname + search + hash)}` : '';
  window.location.replace(`${loginPath}${next}`);
}

function errorText(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  return typeof body.error === 'string' ? body.error : undefined;
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (res.status === 401 && url !== '/api/auth/login') {
    authConfigured = true;
    redirectToLogin();
  }
  const contentType = res.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');
  if (!res.ok || !isJson) {
    const detail = isJson ? errorText(await res.json().catch(() => undefined)) : undefined;
    throw new ApiError(res.status, url, isJson, detail);
  }
  return (await res.json()) as T;
}

export async function withFallback<T>(liveCall: () => Promise<T>, demoCall: () => T): Promise<T> {
  if (fallbackDemo) {
    return demoCall();
  }
  try {
    return await liveCall();
  } catch (error) {
    // Only fall back to browser fixtures when no Keepwatch server is reachable. A JSON error (404 for an unknown
    // host, 400…) or any error after the server has answered /api/health is real and must not swap in demo data.
    if (authConfigured || serverMode !== null) throw error;
    if (error instanceof ApiError && (error.fromServer || error.status === 403)) throw error;
    if (!fallbackDemo) {
      fallbackDemo = true;
      notifyModeChange();
    }
    return demoCall();
  }
}

const noFleetApps: ApiRoutes['GET /api/fleet/apps'] = {
  apps: [],
  suggestions: [],
  unattributed: [],
  unversioned: { items: [], unknown: [], ignored: [] },
};

export const apiClient = {
  /**
   * Fleet map applications resolved with their code, deployments and endpoints. The browser-only demo has no server
   * to resolve them, so it has none; the server's demo mode has a full set.
   */
  getFleetApps(): Promise<ApiRoutes['GET /api/fleet/apps']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/fleet/apps']>('/api/fleet/apps'),
      () => noFleetApps,
    );
  },
  /** A host's agent inventory, or null when its agent sends none. */
  async getHostInventory(id: string): Promise<ApiRoutes['GET /api/hosts/:id/inventory'] | null> {
    return withFallback(
      async () => {
        try {
          return await fetchJson<ApiRoutes['GET /api/hosts/:id/inventory']>(
            `/api/hosts/${encodeURIComponent(id)}/inventory`,
          );
        } catch (error) {
          if (error instanceof ApiError && error.fromServer && error.status === 404) return null;
          throw error;
        }
      },
      () => demoHostInventories().find((host) => host.hostId === id) ?? null,
    );
  },
  getSession(): Promise<ApiRoutes['GET /api/auth/me']> {
    return withFallback(
      async () => {
        const session = await fetchJson<ApiRoutes['GET /api/auth/me']>('/api/auth/me');
        authConfigured = session.configured;
        return session;
      },
      () => ({ configured: false, authenticated: true }),
    );
  },

  async checkSession() {
    await fetchJson('/api/auth/me');
  },

  login(password: string): Promise<ApiRoutes['POST /api/auth/login']> {
    return fetchJson('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) });
  },

  logout(): Promise<ApiRoutes['POST /api/auth/logout']> {
    return fetchJson('/api/auth/logout', { method: 'POST' });
  },

  getHealth(): Promise<ApiRoutes['GET /api/health']> {
    return withFallback(
      async () => {
        const health = await fetchJson<ApiRoutes['GET /api/health']>('/api/health');
        // A server in demo mode may also report its current scenario; pick it up when present.
        const reported: unknown = (health as { set?: unknown }).set;
        const set = DEMO_SETS.find((s) => s === reported);
        if (serverMode !== health.mode || (set && set !== currentDemoSet)) {
          serverMode = health.mode;
          if (set) currentDemoSet = set;
          notifyModeChange();
        }
        return health;
      },
      () => ({ ok: true, version: '0.1.0-demo', mode: 'demo' }),
    );
  },

  getOverview(): Promise<ApiRoutes['GET /api/overview']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/overview']>('/api/overview'),
      () => getDemoOverview(currentDemoSet),
    );
  },

  getHosts(): Promise<ApiRoutes['GET /api/hosts']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/hosts']>('/api/hosts'),
      () => getDemoHosts(currentDemoSet),
    );
  },

  getHostDetail(id: string): Promise<ApiRoutes['GET /api/hosts/:id']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/hosts/:id']>(`/api/hosts/${encodeURIComponent(id)}`),
      () => {
        const detail = getDemoHostDetail(id, currentDemoSet);
        if (!detail) throw new Error(`Host not found: ${id}`);
        return detail;
      },
    );
  },

  getServices(): Promise<ApiRoutes['GET /api/services']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/services']>('/api/services'),
      () => getDemoServices(currentDemoSet),
    );
  },

  getApps(): Promise<ApiRoutes['GET /api/apps']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/apps']>('/api/apps'),
      () => getDemoApps(currentDemoSet),
    );
  },

  createApp(input: CreateAppInput): Promise<ApiRoutes['POST /api/apps']> {
    return withFallback(
      () =>
        fetchJson<ApiRoutes['POST /api/apps']>('/api/apps', {
          method: 'POST',
          body: JSON.stringify({
            name: input.name,
            group: input.group,
            urls: [{ kind: input.urlKind ?? 'lan', url: input.url }],
            hostId: input.hostId,
            port: input.port,
            tint: input.tint,
            pinned: input.pinned ?? false,
          }),
        }),
      () => createDemoApp(input, currentDemoSet),
    );
  },

  patchApp(id: string, patch: PatchAppInput): Promise<ApiRoutes['PATCH /api/apps/:id']> {
    return withFallback(
      () =>
        fetchJson<ApiRoutes['PATCH /api/apps/:id']>(`/api/apps/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        }),
      () => patchDemoApp(id, patch, currentDemoSet),
    );
  },

  acceptSuggestion(id: string): Promise<ApiRoutes['POST /api/apps/suggestions/:id/accept']> {
    return withFallback(
      () =>
        fetchJson<ApiRoutes['POST /api/apps/suggestions/:id/accept']>(
          `/api/apps/suggestions/${encodeURIComponent(id)}/accept`,
          { method: 'POST' },
        ),
      () => acceptDemoSuggestion(id, currentDemoSet),
    );
  },

  ignoreSuggestion(id: string): Promise<ApiRoutes['POST /api/apps/suggestions/:id/ignore']> {
    return withFallback(
      () =>
        fetchJson<ApiRoutes['POST /api/apps/suggestions/:id/ignore']>(
          `/api/apps/suggestions/${encodeURIComponent(id)}/ignore`,
          { method: 'POST' },
        ),
      () => ignoreDemoSuggestion(id, currentDemoSet),
    );
  },

  getMonitors(): Promise<ApiRoutes['GET /api/monitors']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/monitors']>('/api/monitors'),
      () => getDemoMonitors(currentDemoSet),
    );
  },

  getMetrics(id: string, metric: HistoryMetric, range: HistoryRange): Promise<ApiRoutes['GET /api/metrics']> {
    const query = new URLSearchParams({ id, metric, range });
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/metrics']>(`/api/metrics?${query}`),
      () => demoMetricRange(id, metric, range, currentDemoSet),
    );
  },

  getBackups(): Promise<ApiRoutes['GET /api/backups']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/backups']>('/api/backups'),
      () => getDemoBackups(currentDemoSet),
    );
  },

  getSecurity(): Promise<ApiRoutes['GET /api/security']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/security']>('/api/security'),
      () => demoSecurity(currentDemoSet),
    );
  },

  scanSecurity(): Promise<ApiRoutes['POST /api/security/scan']> {
    if (fallbackDemo) return Promise.resolve({ started: true });
    return fetchJson('/api/security/scan', { method: 'POST', body: '{}' });
  },

  getFindings(): Promise<ApiRoutes['GET /api/findings']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/findings']>('/api/findings'),
      () => getDemoFindings(currentDemoSet),
    );
  },

  getMutes(): Promise<ApiRoutes['GET /api/mutes']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/mutes']>('/api/mutes'),
      () => getDemoMutes(currentDemoSet),
    );
  },

  mute(input: MuteInput): Promise<ApiRoutes['POST /api/mutes']> {
    return withFallback(
      () => fetchJson<ApiRoutes['POST /api/mutes']>('/api/mutes', { method: 'POST', body: JSON.stringify(input) }),
      () => muteDemo(input, currentDemoSet),
    );
  },

  unmute(id: string): Promise<ApiRoutes['DELETE /api/mutes/:id']> {
    return withFallback(
      () => fetchJson<ApiRoutes['DELETE /api/mutes/:id']>(`/api/mutes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      () => unmuteDemo(id, currentDemoSet),
    );
  },

  getCollectors(): Promise<ApiRoutes['GET /api/collectors']> {
    return withFallback(
      () => fetchJson<ApiRoutes['GET /api/collectors']>('/api/collectors'),
      () => getDemoCollectors(currentDemoSet),
    );
  },
};
