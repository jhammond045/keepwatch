/**
 * Keepwatch service worker. Built to `sw.js` by the `keepwatch-pwa` plugin in vite.config.ts, which replaces
 * `__KW_SHELL__` with this build's shell. The behaviour lives in worker.ts; routes.ts says what it may touch.
 */
import type { Shell } from './routes';
import { shellWorker } from './worker';

/* The DOM lib has no service worker types, and the WebWorker lib clashes with it, so only what this file uses. */
interface LifecycleEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEvent extends LifecycleEvent {
  request: Request;
  respondWith(response: Promise<Response>): void;
}
interface MessageEvent extends LifecycleEvent {
  data: unknown;
  source: { id: string } | null;
}
interface Clients {
  claim(): Promise<void>;
  matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<{ id: string; url: string }[]>;
}
interface WorkerScope {
  registration: { scope: string };
  clients: Clients;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', listener: (event: LifecycleEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

const scope = self as unknown as WorkerScope;
const worker = shellWorker(JSON.parse('__KW_SHELL__') as Shell, {
  scope: scope.registration.scope,
  caches,
  fetch: (input, init) => fetch(input, init),
  skipWaiting: () => scope.skipWaiting(),
  claim: () => scope.clients.claim(),
  // Tabs without a worker too: once this worker claims them, their lazy pages come through it.
  clients: async () =>
    (await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })).map(({ id, url }) => ({ id, url })),
});

scope.addEventListener('install', (event) => event.waitUntil(worker.install()));
scope.addEventListener('activate', (event) => event.waitUntil(worker.activate()));
scope.addEventListener('message', (event) => event.waitUntil(worker.message(event.data, event.source?.id)));
scope.addEventListener('fetch', (event) => {
  const response = worker.fetch(event.request);
  if (response) event.respondWith(response);
});
