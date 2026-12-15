/** Installed app (Add to Home Screen) support. The worker only runs in production builds of the self-hosted app. */

const THEME = { light: '#f3f5ef', dark: '#101e1b' };

/** Same values as in worker.ts. Not imported, so sw.js shares no chunk with the app. */
export const SKIP_WAITING = 'keepwatch:skip-waiting';
export const RUNNING = 'keepwatch:running';
const RECOVERY_KEY = 'keepwatch.chunk-reload';

/** The parts of ServiceWorker, its registration and navigator.serviceWorker that updates use. */
export interface UpdateWorker extends EventTarget {
  readonly state: string;
  postMessage(message: unknown): void;
}
export interface UpdateRegistration extends EventTarget {
  readonly installing: UpdateWorker | null;
  readonly waiting: UpdateWorker | null;
}
export interface WorkerContainer extends EventTarget {
  readonly controller: unknown;
}

/**
 * "Update ready" shows while a new build's worker waits, and in a tab another tab has already switched to the new
 * build: that tab still runs the old code, so it should reload too, when the user is ready.
 */
export function createUpdates(reload: () => void) {
  let waiting: UpdateWorker | null = null;
  let switched = false;
  let accepting = false;
  const listeners = new Set<() => void>();
  const tracked = new WeakSet<object>();
  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    ready: () => waiting !== null || switched,

    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Let the waiting worker take over and load this tab again from the new build. */
    apply() {
      if (switched) return reload();
      if (!waiting) return;
      accepting = true;
      waiting.postMessage(SKIP_WAITING);
    },

    watch(registration: UpdateRegistration, container: WorkerContainer) {
      if (tracked.has(registration)) return;
      tracked.add(registration);
      // The first install has no old worker, so nothing waits and nothing is switched then.
      let controlled = container.controller != null;
      container.addEventListener('controllerchange', () => {
        if (accepting) return reload();
        if (controlled) {
          switched = true;
          emit();
        }
        controlled = true;
      });
      const track = (worker: UpdateWorker | null) => {
        if (!worker || tracked.has(worker)) return;
        tracked.add(worker);
        const sync = () => {
          if (worker.state === 'installed' && container.controller) waiting = worker;
          else if (waiting === worker) waiting = null;
          else return;
          emit();
        };
        worker.addEventListener('statechange', sync);
        sync();
      };
      // A tab can open while an update is already installing, after its updatefound has fired.
      track(registration.waiting);
      track(registration.installing);
      registration.addEventListener('updatefound', () => track(registration.installing));
    },
  };
}

const updates = createUpdates(() => window.location.reload());

/** For useSyncExternalStore. */
export const updateReady = updates.ready;
export const subscribeUpdate = updates.subscribe;
export const applyUpdate = updates.apply;

type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * A tab open across a deploy can ask for a lazy page the server no longer has. Load the page again, once per build
 * and route: if the same build fails on the same route again, however long each try takes, the error shows instead.
 */
export function shouldReload(storage: RecoveryStorage, build: string, path: string) {
  const marker = `${build} ${path}`;
  if (storage.getItem(RECOVERY_KEY) === marker) return false;
  storage.setItem(RECOVERY_KEY, marker);
  return true;
}

/** A lazy page loaded, so a later failure there (say after the next deploy) may reload again. */
export function pageLoaded(storage: RecoveryStorage, build: string, path: string) {
  if (storage.getItem(RECOVERY_KEY) === `${build} ${path}`) storage.removeItem(RECOVERY_KEY);
}

/** This bundle's hashed URL, which changes with every build. */
const BUILD = new URL(import.meta.url).pathname;

/**
 * Tell the worker which build this tab runs, so it keeps that build's files while the tab is open. A tab opened while
 * an update waits runs the new build under the old worker, and that build may be replaced before it ever takes over.
 */
export function reportBuild(worker: Pick<UpdateWorker, 'postMessage'> | null | undefined, script: string) {
  worker?.postMessage({ type: RUNNING, script });
}

/** Call when a lazy page's code has loaded. */
export function lazyPageLoaded() {
  try {
    pageLoaded(sessionStorage, BUILD, window.location.pathname);
  } catch {
    /* No storage: nothing was recorded. */
  }
}

export function registerServiceWorker() {
  window.addEventListener('vite:preloadError', () => {
    try {
      if (shouldReload(sessionStorage, BUILD, window.location.pathname)) window.location.reload();
    } catch {
      /* No storage: leave the error to the page rather than risk a reload loop. */
    }
  });
  if (!import.meta.env.PROD || import.meta.env.VITE_DEMO === '1' || !('serviceWorker' in navigator)) return;
  const base = import.meta.env.BASE_URL;
  const { serviceWorker } = navigator;
  // Any worker of this scope records it for all of them. A tab without one yet tells the first when it is ready.
  if (serviceWorker.controller) reportBuild(serviceWorker.controller, import.meta.url);
  else void serviceWorker.ready.then((registration) => reportBuild(registration.active, import.meta.url));
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register(`${base}sw.js`, { scope: base })
      .then((registration) => updates.watch(registration, navigator.serviceWorker))
      .catch(() => {
        /* Without a worker the app still works; it just starts from the network. */
      });
  });
}

/** In the installed app, the system bar takes the page colour so light and dark both look native. */
export function syncThemeColor(dark: boolean) {
  if (!window.matchMedia?.('(display-mode: standalone)').matches) return;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? THEME.dark : THEME.light);
}
