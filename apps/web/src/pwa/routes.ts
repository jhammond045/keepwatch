/**
 * What the service worker may touch. It caches one thing: the static app shell listed at build time. It never
 * stores anything at runtime, and it never handles the API or MCP, so private, session-bound responses and login
 * cookies are left to the browser and the server.
 */

/** The build's app shell, relative to the app's base path. */
export interface Shell {
  version: string;
  files: string[];
}

export const CACHE_PREFIX = 'keepwatch-shell-';
export const OFFLINE_PAGE = 'offline.html';

/** Files from `public/` that belong to the shell. Hashed build assets are added at build time. */
export const PUBLIC_SHELL = [
  OFFLINE_PAGE,
  'manifest.webmanifest',
  'mark.svg',
  'dm-sans.woff2',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

/**
 * `shell`: answer from the shell cache. `page`: a navigation, sent to the network, with the offline page when that
 * fails. `pass`: not handled at all.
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
  return !url.search && shell.has(url.href) ? 'shell' : 'pass';
}

/** Absolute shell URLs for a worker scope. */
export function shellUrls(shell: Shell, scope: string) {
  return shell.files.map((file) => new URL(file, scope).href);
}

/** The shell for one build: hashed JS, CSS and fonts under `assets/`, plus the public shell files. */
export function buildShell(bundleFiles: readonly string[], version: string): Shell {
  const assets = bundleFiles.filter((file) => /^assets\/[^/]+\.(?:js|css|woff2?)$/.test(file)).sort();
  return { version, files: [...PUBLIC_SHELL, ...assets] };
}
