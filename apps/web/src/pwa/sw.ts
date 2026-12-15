/**
 * Keepwatch service worker. Built to `sw.js` by the `keepwatch-pwa` plugin in vite.config.ts, which replaces
 * `__KW_SHELL__` with this build's shell. See routes.ts for what it may touch.
 */
import { CACHE_PREFIX, OFFLINE_PAGE, route, type Shell, shellUrls } from './routes';

/* The DOM lib has no service worker types, and the WebWorker lib clashes with it, so only what this file uses. */
interface LifecycleEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEvent extends LifecycleEvent {
  request: Request;
  respondWith(response: Promise<Response>): void;
}
interface WorkerScope {
  registration: { scope: string };
  clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', listener: (event: LifecycleEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
}

const worker = self as unknown as WorkerScope;
const shell = JSON.parse('__KW_SHELL__') as Shell;
const cacheName = `${CACHE_PREFIX}${shell.version}`;
const scope = worker.registration.scope;
const urls = shellUrls(shell, scope);
const known = new Set(urls);
const offline = new URL(OFFLINE_PAGE, scope).href;

worker.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(urls.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => worker.skipWaiting()),
  );
});

worker.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== cacheName)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => worker.clients.claim()),
  );
});

async function fromShell(request: Request) {
  return (await caches.match(request, { cacheName })) ?? fetch(request);
}

/** Pages always come from the network, so a deploy or a sign-in shows at once. Offline, a short page says so. */
async function page(request: Request) {
  try {
    return await fetch(request);
  } catch {
    return (await caches.match(offline, { cacheName })) ?? Response.error();
  }
}

worker.addEventListener('fetch', (event) => {
  const kind = route(event.request, scope, known);
  if (kind === 'shell') event.respondWith(fromShell(event.request));
  else if (kind === 'page') event.respondWith(page(event.request));
});
