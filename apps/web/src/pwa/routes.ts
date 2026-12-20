/**
 * What the service worker may touch. It caches one thing: the static app shell listed at build time. Large chunks
 * few pages need (the fleet map's layout engine) are part of the shell but downloaded on first use rather than at
 * install. It never handles the API or MCP, so private, session-bound responses and login cookies are left to the
 * browser and the server.
 */

/** The build's app shell, relative to the app's base path, and the offline page, built into the worker. */
export interface Shell {
  version: string;
  /** Downloaded at install. */
  files: string[];
  /** Shell files cached the first time a page loads them, not at install. */
  lazy?: string[];
  offline: string;
}

/** Source of the offline page. It is built into sw.js, never downloaded, so a sign-in page can't take its place. */
export const OFFLINE_PAGE = 'offline.html';

/**
 * Cache names carry the worker's scope, so two installs on one origin (say /lab/ and /other/) each keep and clean
 * up only their own. CacheStorage is per origin, so the path is enough.
 */
export function cacheNames(scope: string) {
  const path = new URL(scope).pathname;
  return { shellPrefix: `keepwatch-shell:${path}:`, state: `keepwatch-state:${path}` };
}

/** Files from `public/` that belong to the shell. Hashed build assets are added at build time. */
export const PUBLIC_SHELL = [
  'manifest.webmanifest',
  'mark.svg',
  'dm-sans.woff2',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

/** Hashed build output. Its name changes with its content, so any build's copy is the right one. */
const HASHED = /^assets\/[^/]+\.(?:js|css|woff2?)$/;

/**
 * `shell`: answer from this scope's shell caches (this build's first, then the one before), then the network.
 * `page`: a navigation, sent to the network, with the offline page when that fails. `pass`: not handled at all.
 */
export type Route = 'shell' | 'page' | 'pass';

export interface RequestInfo {
  method: string;
  url: string;
  mode: string;
}

/** Paths under the base path the worker never handles: the API and the default MCP endpoint. */
const PRIVATE = /^(?:api|mcp)(?:\/|$)/;

export function route(request: RequestInfo, scope: string, shell: ReadonlySet<string>): Route {
  if (request.method !== 'GET') return 'pass';
  const url = new URL(request.url);
  const base = new URL(scope);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return 'pass';
  if (PRIVATE.test(url.pathname.slice(base.pathname.length))) return 'pass';
  if (request.mode === 'navigate') return 'page';
  if (url.search) return 'pass';
  return shell.has(url.href) || HASHED.test(url.pathname.slice(base.pathname.length)) ? 'shell' : 'pass';
}

/** Absolute shell URLs for a worker scope. */
export function shellUrls(shell: Shell, scope: string) {
  return shell.files.map((file) => new URL(file, scope).href);
}

/** Absolute URLs of the shell files cached on first use. */
export function lazyUrls(shell: Shell, scope: string) {
  return (shell.lazy ?? []).map((file) => new URL(file, scope).href);
}

/**
 * The shell for one build: hashed JS, CSS and fonts under `assets/`, plus the public shell files. Files in `lazy`
 * stay out of the install and are cached on first use.
 */
export function buildShell(
  bundleFiles: readonly string[],
  version: string,
  offline: string,
  lazy: readonly string[] = [],
): Shell {
  const later = new Set(lazy);
  const assets = bundleFiles.filter((file) => HASHED.test(file)).sort();
  return {
    version,
    files: [...PUBLIC_SHELL, ...assets.filter((file) => !later.has(file))],
    lazy: assets.filter((file) => later.has(file)),
    offline,
  };
}
