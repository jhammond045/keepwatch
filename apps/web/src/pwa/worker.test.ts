import { describe, expect, test } from 'bun:test';
import {
  createUpdates,
  RUNNING as PAGE_RUNNING,
  SKIP_WAITING as PAGE_SKIP_WAITING,
  pageLoaded,
  reportBuild,
  shouldReload,
} from './register';
import { buildShell, cacheNames, type Shell } from './routes';
import { RUNNING, type ShellCaches, SKIP_WAITING, shellWorker, type WorkerEnv } from './worker';

const root = 'https://lab.example.test/';
const OFFLINE = "<h1>Can't reach Keepwatch</h1>";
type Worker = ReturnType<typeof shellWorker>;

/**
 * One build on the server: its files, by path. A route may also redirect to a sign-in page, answer with one, or send
 * a file with the content type given.
 */
type Files = Record<string, string | { redirect: true } | { login: true } | { type: string; body: string }>;

const TYPES: Record<string, string> = {
  js: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml',
  png: 'image/png',
  woff2: 'font/woff2',
};

/** The server behind the worker. Only the current build's files exist, as after a real deploy. */
class FakeServer {
  files: Files = {};
  requests: string[] = [];
  down = false;

  constructor(readonly scope: string) {}

  fetch = async (input: Request | string, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url;
    this.requests.push(url);
    if (this.down) throw new TypeError('Failed to fetch');
    const file = this.files[url.slice(this.scope.length)];
    if (file === undefined) return new Response('Not found', { status: 404 });
    if (typeof file === 'object' && 'type' in file)
      return new Response(file.body, { headers: { 'content-type': file.type } });
    if (typeof file === 'object') {
      // A sign-in proxy in front of Keepwatch. `redirect: 'error'` makes fetch fail instead of following it.
      if ('redirect' in file && init?.redirect === 'error') throw new TypeError('Redirect not allowed');
      const page = new Response('<form>Sign in</form>', { headers: { 'content-type': 'text/html' } });
      if ('redirect' in file) Object.defineProperty(page, 'redirected', { value: true });
      return page;
    }
    const type = TYPES[url.split('.').pop() ?? ''] ?? 'application/octet-stream';
    return new Response(file, { headers: { 'content-type': type } });
  };
}

/** CacheStorage for one origin, which every scope on it shares. `failPut` makes the nth write fail (quota). */
class FakeCaches implements ShellCaches {
  stores = new Map<string, Map<string, Response>>();
  puts = 0;
  failPut = 0;

  async open(name: string) {
    const store = this.stores.get(name) ?? new Map<string, Response>();
    this.stores.set(name, store);
    return {
      put: async (url: string, response: Response) => {
        if (++this.puts === this.failPut) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        // A real cache reads the body, so a used or locked body fails.
        store.set(url, new Response(await response.arrayBuffer(), response));
      },
      keys: async () => [...store.keys()].map((url) => ({ url })),
      delete: async (url: string) => store.delete(url),
    };
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name: string) {
    return this.stores.delete(name);
  }
  async match(request: Request | string, { cacheName }: { cacheName: string }) {
    const url = typeof request === 'string' ? request : request.url;
    return this.stores.get(cacheName)?.get(url)?.clone();
  }
}

/**
 * Enough of the browser's worker lifecycle for one scope: a new worker installs, then waits while tabs are open,
 * unless it calls skipWaiting. A newer worker replaces one that is still waiting. Once a worker takes over it claims
 * every open tab, so all of them fetch through it. Tabs go straight to the server without a worker.
 */
class FakeBrowser {
  server: FakeServer;
  active: Worker | null = null;
  waiting: Worker | null = null;
  /** Open tabs, by client id: the build each one loaded from the server. */
  tabs = new Map<string, string>();
  /** The build the server's index.html loads now. */
  current = '';
  private ids = 0;

  constructor(
    readonly scope = root,
    readonly caches = new FakeCaches(),
  ) {
    this.server = new FakeServer(scope);
  }

  env(): Omit<WorkerEnv, 'skipWaiting'> {
    return {
      scope: this.scope,
      caches: this.caches,
      fetch: this.server.fetch,
      claim: async () => {},
      clients: async () => [...this.tabs.keys()].map((id) => ({ id, url: `${this.scope}hosts` })),
    };
  }

  /** Deploy a build and let the browser find its worker, as on the next page load. */
  async deploy(version: string, files: Files) {
    this.server.files = { ...files, 'sw.js': 'worker' };
    this.current = version;
    const shell = buildShell(
      Object.keys(files).filter((file) => file.startsWith('assets/')),
      version,
      OFFLINE,
    );
    shell.files = shell.files.filter((file) => file.startsWith('assets/') || file in files);
    let state: 'installing' | 'waiting' | 'active' = 'installing';
    let skip = false;
    const worker: Worker = shellWorker(shell, {
      ...this.env(),
      skipWaiting: async () => {
        skip = true;
        if (state === 'waiting' && this.waiting === worker) {
          state = 'active';
          await this.activate(worker);
        }
      },
    });
    await worker.install();
    if (skip || !this.active || this.tabs.size === 0) await this.activate(worker);
    else {
      state = 'waiting';
      this.waiting = worker;
    }
    return worker;
  }

  async activate(worker: Worker) {
    this.active = worker;
    if (this.waiting === worker) this.waiting = null;
    await worker.activate();
  }

  /**
   * Open a tab. It loads the server's current page and app script, through the active worker, then tells the worker
   * which build it runs, unless `tell` is false (it has not got that far yet).
   */
  async open(tell = true) {
    const id = `tab-${++this.ids}`;
    const script = `${this.scope}assets/index-${this.current}.js`;
    expect((await this.load(`assets/index-${this.current}.js`)).status).toBe(200);
    this.tabs.set(id, this.current);
    if (tell) {
      let posted: unknown;
      reportBuild({ postMessage: (message) => (posted = message) }, script);
      await this.active?.message(posted, id);
    }
    return id;
  }

  close(id: string) {
    this.tabs.delete(id);
  }

  /** "Update ready", Reload, in one tab: the waiting worker takes over and the tab loads again, as a new client. */
  async accept(worker: Worker, tab?: string) {
    await worker.message(SKIP_WAITING);
    if (!tab) return;
    this.close(tab);
    return this.open();
  }

  /** A request from an open tab, such as a lazy page's script. Every open tab goes through the active worker. */
  async load(path: string, mode = 'cors') {
    const request = new Request(`${this.scope}${path}`, mode === 'navigate' ? {} : undefined);
    if (mode === 'navigate') Object.defineProperty(request, 'mode', { value: 'navigate' });
    return (await this.active?.fetch(request)) ?? this.server.fetch(request);
  }

  /** The versions this scope has a shell cache for. */
  async shells() {
    const { shellPrefix } = cacheNames(this.scope);
    const names = await this.caches.keys();
    return names
      .filter((name) => name.startsWith(shellPrefix))
      .map((name) => name.slice(shellPrefix.length))
      .sort();
  }

  /** The tabs the worker has a note for. */
  async notes() {
    const state = await this.caches.open(cacheNames(this.scope).state);
    return (await state.keys()).map(({ url }) => url).filter((url) => url.includes('keepwatch-tab/'));
  }
}

/** Builds whose shell is only the files listed; each has a hashed app and a lazy hosts page. */
const build = (version: string): Files => ({
  'manifest.webmanifest': '{}',
  [`assets/index-${version}.js`]: `app ${version}`,
  [`assets/hosts-${version}.js`]: `hosts page ${version}`,
});
const v1 = build('v1');
const v2 = build('v2');
const v3 = build('v3');
const v4 = build('v4');

/** The lazy hosts page of a build, as an open tab loads it once the server no longer has it. */
async function hostsPage(browser: FakeBrowser, version: string) {
  expect((await browser.server.fetch(`${browser.scope}assets/hosts-${version}.js`)).status).toBe(404);
  const response = await browser.load(`assets/hosts-${version}.js`);
  return response.ok ? response.text() : response.status;
}

describe('service worker updates', () => {
  test('an open tab keeps loading its old lazy page after a deploy, until the user takes the update', async () => {
    const browser = new FakeBrowser();
    const old = await browser.deploy('v1', v1);
    const tab = await browser.open();

    const next = await browser.deploy('v2', v2);
    expect(browser.active).toBe(old);
    expect(browser.waiting).toBe(next);
    expect(await browser.shells()).toEqual(['v1', 'v2']);

    // The server has dropped v1's chunks, but the tab still gets them from the old worker.
    expect(await hostsPage(browser, 'v1')).toBe('hosts page v1');

    await browser.accept(next, tab);
    expect(browser.active).toBe(next);
    expect(await (await browser.load('assets/hosts-v2.js')).text()).toBe('hosts page v2');
  });

  test('when one tab takes the update, another tab still on the old build can load its lazy pages', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    const a = await browser.open();
    await browser.open(); // B. Both run v1; neither has opened Hosts yet.

    const next = await browser.deploy('v2', v2);
    await browser.accept(next, a); // The new worker claims both tabs; only A reloads.
    expect(browser.active).toBe(next);
    expect(await browser.shells()).toEqual(['v1', 'v2']);

    // Tab B, still on v1, opens Hosts. The server only has v2 now.
    expect(await hostsPage(browser, 'v1')).toBe('hosts page v1');
  });

  test('drops the shell of a build once no tab runs it', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    let tab = await browser.open();
    tab = (await browser.accept(await browser.deploy('v2', v2), tab)) ?? tab;
    expect(await browser.shells()).toEqual(['v1', 'v2']); // Tab A was still on v1 when v2 took over.
    await browser.accept(await browser.deploy('v3', v3));
    expect(await browser.shells()).toEqual(['v2', 'v3']);
    expect(await browser.notes()).toHaveLength(1); // Only the reloaded tab; the closed one's note went.
  });

  test('keeps a waiting build that a newly opened tab runs, after a newer build replaces it', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    const a = await browser.open();
    await browser.deploy('v2', v2); // Waits behind tab A.
    await browser.open(); // Tab B loads v2's page and app from the server, under v1's worker.

    const latest = await browser.deploy('v3', v3); // Replaces v2 while it waits.
    expect(await browser.shells()).toEqual(['v1', 'v2', 'v3']);
    await browser.accept(latest, a);
    expect(browser.active).toBe(latest);
    // Tab A was still on v1 when v3 took over; it reloads after.
    expect(await browser.shells()).toEqual(['v1', 'v2', 'v3']);
    await browser.deploy('v4', v4);
    expect(await browser.shells()).toEqual(['v2', 'v3', 'v4']);

    // Tab B opens Hosts. Its build's worker never took over, and the server only has v4.
    expect(await hostsPage(browser, 'v2')).toBe('hosts page v2');
  });

  test('drops a build that waited and was replaced when no tab runs it', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    await browser.open();
    await browser.deploy('v2', v2); // Waits, then is replaced before any tab loads it.
    const latest = await browser.deploy('v3', v3);
    expect(await browser.shells()).toEqual(['v1', 'v3']);
    await browser.accept(latest);
    expect(browser.active).toBe(latest);
    expect(await browser.shells()).toEqual(['v1', 'v3']);
  });

  test('deploys while a tab never takes the update keep only its build and the newest', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    await browser.open();
    for (const [version, files] of [
      ['v2', v2],
      ['v3', v3],
      ['v4', v4],
    ] as const) {
      await browser.deploy(version, files);
      expect(await browser.shells()).toEqual(['v1', version]);
    }
    expect(await hostsPage(browser, 'v1')).toBe('hosts page v1');
  });

  test('keeps the build it replaced while a tab has not said which build it runs', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    await browser.open(false);
    await browser.accept(await browser.deploy('v2', v2));
    expect(await browser.shells()).toEqual(['v1', 'v2']);
    expect(await hostsPage(browser, 'v1')).toBe('hosts page v1');
  });

  test('with no tab open, the new worker takes over at once and the old shell goes', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', v1);
    const next = await browser.deploy('v2', v2);
    expect(browser.active).toBe(next);
    expect(await browser.shells()).toEqual(['v2']);
  });

  test('other messages do nothing', async () => {
    const browser = new FakeBrowser();
    const old = await browser.deploy('v1', v1);
    await browser.open();
    const next = await browser.deploy('v2', v2);
    await next.message('hello');
    await next.message({ type: SKIP_WAITING });
    await next.message({ type: RUNNING, script: 'https://elsewhere.test/assets/index-v1.js' }, 'tab-9');
    await next.message({ type: RUNNING, script: `${root}assets/index-v1.js` }); // No tab sent it.
    expect(browser.active).toBe(old);
    expect(await browser.notes()).toHaveLength(1);
  });

  test('two installs on one origin keep their own caches', async () => {
    const caches = new FakeCaches();
    const lab = new FakeBrowser('https://example.test/lab/', caches);
    const other = new FakeBrowser('https://example.test/other/', caches);
    await other.deploy('v1', v1);
    await other.open();
    await lab.deploy('v1', v1);
    await lab.deploy('v2', v2);
    await lab.deploy('v3', v3);

    expect(await lab.shells()).toEqual(['v3']);
    expect(await other.shells()).toEqual(['v1']);
    expect(await other.notes()).toHaveLength(1);
    other.server.files = {};
    expect(await (await other.load('assets/hosts-v1.js')).text()).toBe('hosts page v1');
    // Nor does one scope answer from the other's shell.
    lab.server.files = {};
    expect((await lab.load('assets/hosts-v1.js')).status).toBe(404);
  });
});

/** A worker for one shell on its own, outside the fake browser. */
function lone(shell: Shell, fetch: WorkerEnv['fetch'], caches = new FakeCaches()) {
  return shellWorker(shell, {
    scope: root,
    caches,
    fetch,
    skipWaiting: async () => {},
    claim: async () => {},
    clients: async () => [],
  });
}

describe('service worker install', () => {
  for (const [name, proxy] of [
    ['redirects to a sign-in page', { redirect: true }],
    ['answers with a sign-in page', { login: true }],
    ['sends a sign-in page with a mixed-case type', { type: 'Text/HTML; charset=UTF-8', body: '<form>' }],
    ['sends the script with the wrong type', { type: 'text/plain', body: 'app v2' }],
  ] as const) {
    test(`fails, and keeps the previous worker, when a proxy ${name}`, async () => {
      const browser = new FakeBrowser();
      const old = await browser.deploy('v1', v1);
      await browser.open();

      await expect(browser.deploy('v2', { ...v2, 'assets/index-v2.js': proxy })).rejects.toThrow();
      expect(browser.active).toBe(old);
      expect(browser.waiting).toBeNull();
      expect(await browser.shells()).toEqual(['v1']);
      expect(await (await browser.load('assets/index-v1.js')).text()).toBe('app v1');
    });
  }

  test('accepts content types in any case and with parameters', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', {
      ...v1,
      'assets/index-v1.js': { type: 'Application/JavaScript; charset=UTF-8', body: 'app v1' },
      'manifest.webmanifest': { type: 'application/manifest+json; charset=utf-8', body: '{}' },
    });
    expect(await browser.shells()).toEqual(['v1']);
  });

  test('fails on a missing shell file', async () => {
    const browser = new FakeBrowser();
    const { 'assets/hosts-v1.js': _, ...missing } = v1;
    const worker = lone(
      buildShell(['assets/index-v1.js', 'assets/hosts-v1.js'], 'v1', OFFLINE),
      browser.server.fetch,
      browser.caches,
    );
    browser.server.files = missing;
    await expect(worker.install()).rejects.toThrow();
    expect(await browser.caches.keys()).toEqual([]);
  });

  test('a write that fails leaves no partial shell, and the previous one stays', async () => {
    const browser = new FakeBrowser();
    const old = await browser.deploy('v1', v1);
    await browser.open();
    browser.caches.failPut = browser.caches.puts + 3;
    await expect(browser.deploy('v2', v2)).rejects.toThrow('Quota exceeded');
    expect(browser.active).toBe(old);
    expect(await browser.shells()).toEqual(['v1']);
    expect(await (await browser.load('assets/hosts-v1.js')).text()).toBe('hosts page v1');
  });

  test('reads each body as it arrives, so a browser that limits open downloads never stalls', async () => {
    // Like a browser's per-host connection limit: no new download starts while two bodies are unread.
    const LIMIT = 2;
    let unread = 0;
    let waiters: (() => void)[] = [];
    const files = Array.from({ length: 8 }, (_, i) => `assets/chunk-${i}.js`);
    const stored: string[] = [];
    const caches = new FakeCaches();
    const open = caches.open.bind(caches);
    caches.open = async (name) => {
      const cache = await open(name);
      return {
        ...cache,
        put: async (url, response) => {
          expect(unread).toBe(0); // Every body was read before the first write.
          stored.push(url);
          await cache.put(url, response);
        },
      };
    };
    const worker = lone(
      { version: 'v1', files, offline: OFFLINE },
      async (input) => {
        while (unread >= LIMIT) await new Promise<void>((resolve) => waiters.push(resolve));
        unread++;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              controller.enqueue(new TextEncoder().encode(`chunk ${input}`));
              controller.close();
              unread--;
              const wake = waiters;
              waiters = [];
              for (const resolve of wake) resolve();
            },
          },
          { highWaterMark: 0 },
        ); // Read only when asked, like a network body.
        return new Response(body, { headers: { 'content-type': 'text/javascript' } });
      },
      caches,
    );

    const stalled = Bun.sleep(1000).then(() => 'stalled');
    expect(await Promise.race([worker.install().then(() => 'installed'), stalled])).toBe('installed');
    expect(stored).toHaveLength(files.length);
    expect(await (await caches.match(`${root}assets/chunk-3.js`, { cacheName: worker.cacheName }))?.text()).toBe(
      `chunk ${root}assets/chunk-3.js`,
    );
  });

  test('a lazy shell file is left out of the install and cached on first use', async () => {
    const requests: string[] = [];
    const shell = buildShell(['assets/index-v1.js', 'assets/elk-v1.js'], 'v1', OFFLINE, ['assets/elk-v1.js']);
    shell.files = shell.files.filter((file) => file.startsWith('assets/'));
    const worker = lone(shell, async (input) => {
      requests.push(typeof input === 'string' ? input : input.url);
      return new Response('code', { headers: { 'content-type': 'text/javascript' } });
    });
    await worker.install();
    expect(requests.some((url) => url.endsWith('elk-v1.js'))).toBe(false);
    const request = new Request(`${root}assets/elk-v1.js`);
    expect(await (await worker.fetch(request))?.text()).toBe('code');
    expect(await (await worker.fetch(request))?.text()).toBe('code');
    expect(requests.filter((url) => url.endsWith('elk-v1.js'))).toHaveLength(1);
  });

  test('downloads the shell from the network, refusing redirects', async () => {
    const seen: RequestInit[] = [];
    const worker = lone({ version: 'v1', files: ['assets/index-v1.js'], offline: OFFLINE }, async (_input, init) => {
      seen.push(init ?? {});
      return new Response('app', { headers: { 'content-type': 'text/javascript' } });
    });
    await worker.install();
    expect(seen).toEqual([{ cache: 'reload', redirect: 'error', credentials: 'same-origin' }]);
  });

  test('the offline page is built in, so a sign-in page served in its place is never shown', async () => {
    const browser = new FakeBrowser();
    await browser.deploy('v1', { ...v1, 'offline.html': { login: true } });
    expect(browser.server.requests.some((url) => url.endsWith('offline.html'))).toBe(false);

    browser.server.down = true;
    const page = await browser.load('hosts', 'navigate');
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toBe(OFFLINE);
  });
});

/** A tab's view of the worker: navigator.serviceWorker, the registration and its workers. */
class FakeWorker extends EventTarget {
  messages: unknown[] = [];
  listeners = 0;
  constructor(public state: string) {
    super();
  }
  postMessage(message: unknown) {
    this.messages.push(message);
  }
  override addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.listeners++;
    super.addEventListener(...args);
  }
  become(state: string) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}
class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
}
class FakeContainer extends EventTarget {
  constructor(public controller: unknown) {
    super();
  }
  switchTo(controller: unknown) {
    this.controller = controller;
    this.dispatchEvent(new Event('controllerchange'));
  }
}

function tab(controller: unknown = 'v1') {
  let reloads = 0;
  const updates = createUpdates(() => reloads++);
  const container = new FakeContainer(controller);
  const registration = new FakeRegistration();
  return { updates, container, registration, reloads: () => reloads };
}

describe('the page side', () => {
  test('sends the messages the worker listens for', () => {
    expect(PAGE_SKIP_WAITING).toBe(SKIP_WAITING);
    expect(PAGE_RUNNING).toBe(RUNNING);
    const sent: unknown[] = [];
    reportBuild({ postMessage: (message) => sent.push(message) }, `${root}assets/index-v1.js`);
    reportBuild(null, `${root}assets/index-v1.js`);
    expect(sent).toEqual([{ type: RUNNING, script: `${root}assets/index-v1.js` }]);
  });

  test('shows Update ready for an update that was already installing when the tab opened', () => {
    const { updates, container, registration } = tab();
    const next = new FakeWorker('installing');
    registration.installing = next; // updatefound fired before this tab was listening.
    updates.watch(registration, container);
    updates.watch(registration, container);
    registration.dispatchEvent(new Event('updatefound'));
    expect(updates.ready()).toBe(false);
    expect(next.listeners).toBe(1);

    let changes = 0;
    updates.subscribe(() => changes++);
    next.become('installed');
    expect(updates.ready()).toBe(true);
    expect(changes).toBe(1);
    updates.apply();
    expect(next.messages).toEqual([SKIP_WAITING]);
  });

  test('when another tab takes the update, this one shows Update ready and only reloads when asked', () => {
    const next = new FakeWorker('installed');
    const a = tab();
    const b = tab();
    for (const { updates, container, registration } of [a, b]) {
      registration.waiting = next;
      updates.watch(registration, container);
      expect(updates.ready()).toBe(true);
    }

    a.updates.apply();
    next.become('activated');
    a.container.switchTo('v2');
    b.container.switchTo('v2');
    expect(a.reloads()).toBe(1);
    expect(b.reloads()).toBe(0);
    expect(b.updates.ready()).toBe(true);

    b.updates.apply();
    expect(b.reloads()).toBe(1);
  });

  test('the first install is not an update', () => {
    const { updates, container, registration } = tab(null);
    const first = new FakeWorker('installing');
    registration.installing = first;
    updates.watch(registration, container);
    first.become('installed');
    first.become('activated');
    container.switchTo('v1');
    expect(updates.ready()).toBe(false);
  });

  test('reloads once per build and route after a failed lazy page, however slow each try is', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    expect(shouldReload(storage, '/assets/index-v1.js', '/hosts')).toBe(true);
    // The reload came back to the same build and it failed again: show the error, every time after.
    for (let i = 0; i < 5; i++) expect(shouldReload(storage, '/assets/index-v1.js', '/hosts')).toBe(false);
    // A new build, or another page, gets its own try.
    expect(shouldReload(storage, '/assets/index-v2.js', '/hosts')).toBe(true);
    expect(shouldReload(storage, '/assets/index-v2.js', '/logs')).toBe(true);
    // Once the page loads, a later failure there may reload again.
    pageLoaded(storage, '/assets/index-v2.js', '/logs');
    expect(shouldReload(storage, '/assets/index-v2.js', '/logs')).toBe(true);
  });
});
