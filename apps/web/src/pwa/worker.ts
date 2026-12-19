/**
 * The service worker's behaviour, kept apart from `self` so tests can drive it with a fake browser. sw.ts wires it
 * to the real worker events.
 *
 * A new build's worker installs next to the old one and waits. Open tabs keep the old worker and its cache, so a
 * page they load later (a lazy chunk) still comes from the build they started with. The new worker takes over when
 * those tabs close, or when the user taps Reload on "Update ready" (see register.ts).
 *
 * Every tab tells the worker which build it runs (RUNNING), and the worker keeps a note per tab. When a worker
 * installs or takes over, it deletes the shells no open tab runs. A tab can run a build whose worker never took
 * over: one opened while that build's worker was waiting loads the new page from the server.
 */
import { cacheNames, lazyUrls, route, type Shell, shellUrls } from './routes';

/** What a tab posts to a waiting worker to make it take over now. */
export const SKIP_WAITING = 'keepwatch:skip-waiting';

/** What a tab posts once it runs: `{ type: RUNNING, script }`, where script is its entry script's URL. */
export const RUNNING = 'keepwatch:running';

export interface ShellCache {
  put(request: string, response: Response): Promise<void>;
  keys(): Promise<ReadonlyArray<{ url: string }>>;
  delete(request: string): Promise<boolean>;
}

/** The part of CacheStorage the worker uses. */
export interface ShellCaches {
  open(name: string): Promise<ShellCache>;
  keys(): Promise<string[]>;
  delete(name: string): Promise<boolean>;
  match(request: Request | string, options: { cacheName: string }): Promise<Response | undefined>;
}

/** An open tab (window client) on this origin. */
export interface WorkerClient {
  id: string;
  url: string;
}

export interface WorkerEnv {
  scope: string;
  caches: ShellCaches;
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
  skipWaiting(): Promise<void>;
  claim(): Promise<void>;
  /** Every open tab on this origin, with a worker or not. */
  clients(): Promise<WorkerClient[]>;
}

const FONT = /^(?:font\/woff2?|application\/(?:x-)?font-woff2?|application\/octet-stream)$/;

/** The content type each kind of shell file may have. */
const TYPES: Record<string, RegExp> = {
  js: /^(?:text|application)\/(?:x-)?javascript$/,
  css: /^text\/css$/,
  woff: FONT,
  woff2: FONT,
  svg: /^image\/svg\+xml$/,
  png: /^image\/png$/,
  webmanifest: /^application\/(?:manifest\+)?json$/,
};

/** `Text/HTML; charset=UTF-8` → `text/html`. */
function mimeType(response: Response) {
  return (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/**
 * A shell file is only cached when the server itself answered it, with the type its name says. A sign-in page in
 * front of Keepwatch is not.
 */
function isShellResponse(url: string, response: Response) {
  if (!response.ok || response.redirected) return false;
  const type = mimeType(response);
  const expected = TYPES[new URL(url).pathname.split('.').pop() ?? ''];
  return type !== 'text/html' && (expected?.test(type) ?? true);
}

function isRunning(data: unknown): data is { type: typeof RUNNING; script: string } {
  if (typeof data !== 'object' || data === null) return false;
  const { type, script } = data as { type?: unknown; script?: unknown };
  return type === RUNNING && typeof script === 'string';
}

export function shellWorker(shell: Shell, env: WorkerEnv) {
  const names = cacheNames(env.scope);
  const cacheName = `${names.shellPrefix}${shell.version}`;
  const urls = shellUrls(shell, env.scope);
  const lazy = new Set(lazyUrls(shell, env.scope));
  const known = new Set([...urls, ...lazy]);
  /** Where this scope records which build is active, so the next one knows which shell to keep. */
  const activeKey = new URL('keepwatch-active-build', env.scope).href;
  /** Where this scope records the build each open tab runs, one entry per tab. */
  const tabPrefix = new URL('keepwatch-tab/', env.scope).href;

  async function download(url: string) {
    const response = await env.fetch(url, { cache: 'reload', redirect: 'error', credentials: 'same-origin' });
    if (!isShellResponse(url, response)) {
      response.body?.cancel().catch(() => {});
      throw new Error(`Not a shell file: ${url}`);
    }
    // Read the body now. A browser holds a connection for each unread body, and with enough of them the next
    // downloads never start.
    const body = await response.arrayBuffer();
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  /** This build's copy first, then the scope's other shells (open tabs may still run them), then the network. */
  async function fromShell(request: Request) {
    const own = await env.caches.match(request, { cacheName });
    if (own) return own;
    const others = (await env.caches.keys()).filter((name) => name.startsWith(names.shellPrefix) && name !== cacheName);
    for (const name of others) {
      const response = await env.caches.match(request, { cacheName: name });
      if (response) return response;
    }
    if (lazy.has(request.url)) return firstUse(request.url).catch(() => env.fetch(request));
    return env.fetch(request);
  }

  /** A lazy shell file: downloaded and checked like the rest of the shell, then kept in this build's cache. */
  async function firstUse(url: string) {
    const response = await download(url);
    await (await env.caches.open(cacheName)).put(url, response.clone());
    return response;
  }

  /** Pages always come from the network, so a deploy or a sign-in shows at once. Offline, a short page says so. */
  async function page(request: Request) {
    try {
      return await env.fetch(request);
    } catch {
      return new Response(shell.offline, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
  }

  /** The shell of the active build, as the last worker to take over recorded it. */
  async function activeShell() {
    const active = await env.caches.match(activeKey, { cacheName: names.state });
    return active && `${names.shellPrefix}${await active.text()}`;
  }

  /**
   * Delete this scope's shells except `keep` and those an open tab runs, and the notes of tabs that closed. While a
   * tab has not said which build it runs, `fallback` stays too. Other scopes on the same origin are not touched.
   */
  async function prune(keep: Set<string | undefined>, fallback?: string) {
    const state = await env.caches.open(names.state);
    const open = new Set((await env.clients()).filter((tab) => tab.url.startsWith(env.scope)).map((tab) => tab.id));
    const shells = (await env.caches.keys()).filter((name) => name.startsWith(names.shellPrefix));
    let told = 0;
    for (const { url } of await state.keys()) {
      if (!url.startsWith(tabPrefix)) continue;
      if (!open.has(decodeURIComponent(url.slice(tabPrefix.length)))) {
        await state.delete(url);
        continue;
      }
      told++;
      const script = await (await env.caches.match(url, { cacheName: names.state }))?.text();
      if (!script) continue;
      for (const name of shells) if (await env.caches.match(script, { cacheName: name })) keep.add(name);
    }
    if (told < open.size) keep.add(fallback);
    await Promise.all(shells.filter((name) => !keep.has(name)).map((name) => env.caches.delete(name)));
  }

  return {
    cacheName,

    /**
     * Download the whole shell, then store it, so a failed install leaves no half-filled cache behind. Then drop the
     * shells of builds that only waited and that no tab runs, so deploys while a tab stays open don't pile up.
     */
    async install() {
      const responses = await Promise.all(urls.map(download));
      const existed = (await env.caches.keys()).includes(cacheName);
      const cache = await env.caches.open(cacheName);
      try {
        for (const [i, url] of urls.entries()) await cache.put(url, responses[i] as Response);
      } catch (error) {
        if (!existed) await env.caches.delete(cacheName);
        throw error;
      }
      await prune(new Set([cacheName, await activeShell()]));
    },

    /** Keep this build's shell and those open tabs still run. Older shells of this scope go. */
    async activate() {
      await prune(new Set([cacheName]), await activeShell());
      await (await env.caches.open(names.state)).put(activeKey, new Response(shell.version));
      await env.claim();
    },

    /** A message from a tab, with the tab's client id. */
    async message(data: unknown, from?: string) {
      if (data === SKIP_WAITING) return env.skipWaiting();
      if (!from || !isRunning(data) || !data.script.startsWith(env.scope) || data.script.length > 2048) return;
      const state = await env.caches.open(names.state);
      await state.put(`${tabPrefix}${encodeURIComponent(from)}`, new Response(data.script));
    },

    /** The response for a request, or undefined to leave it to the browser. */
    fetch(request: Request): Promise<Response> | undefined {
      const kind = route(request, env.scope, known);
      if (kind === 'shell') return fromShell(request);
      if (kind === 'page') return page(request);
      return undefined;
    },
  };
}
