import { afterAll, expect, test } from 'bun:test';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { z } from 'zod';
import {
  type Fetch,
  type RequestFailure,
  requestFailure,
  SourceHttpError,
  SourceRequestError,
  sourceJson,
} from '../src/collectors/http';

/** What Bun's fetch throws: an Error (Bun 1.3) or a TypeError (Bun 1.4) with a `code`. */
const bunError = (Kind: ErrorConstructor | TypeErrorConstructor, code: string) =>
  Object.assign(new Kind(`${code}: http://192.0.2.1/api secret detail`), { code });

test('maps the codes each Bun version reports', () => {
  // Recorded from real loopback failures on Bun 1.3.14 (Error) and 1.4.5 (TypeError).
  const observed: [label: string, Kind: ErrorConstructor | TypeErrorConstructor, code: string, RequestFailure][] = [
    ['1.3 closed port, DNS miss or HTTPS to HTTP', Error, 'ConnectionRefused', 'connect'],
    ['1.3 dropped connection', Error, 'ECONNRESET', 'reset'],
    ['1.3 redirect', Error, 'UnexpectedRedirect', 'redirect'],
    ['1.3 self-signed certificate', Error, 'DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
    ['1.4 closed port', TypeError, 'ECONNREFUSED', 'refused'],
    ['1.4 DNS miss', TypeError, 'ENOTFOUND', 'dns'],
    ['1.4 HTTPS to HTTP', TypeError, 'EPROTO', 'tls'],
    ['1.4 dropped connection', TypeError, 'ECONNRESET', 'reset'],
    ['1.4 redirect', TypeError, 'UnexpectedRedirect', 'redirect'],
    ['1.4 self-signed certificate', TypeError, 'DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
  ];
  for (const [label, Kind, code, failure] of observed)
    expect({ label, failure: requestFailure(bunError(Kind, code)) }).toEqual({ label, failure });
  // Both versions: a DOMException with a numeric code, matched by name.
  expect(requestFailure(new DOMException('The operation timed out.', 'TimeoutError'))).toBe('timeout');
  expect(requestFailure(new DOMException('The operation was aborted.', 'AbortError'))).toBe('cancelled');
});

test('only known codes match, never inherited object keys', () => {
  for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
    expect(requestFailure({ code })).toBe('failed');
  expect(new SourceRequestError('Example', 'connect').message).toBe('Example could not connect');
});

/* ------------------------------------------------- real fetch on loopback */

const servers: Server[] = [];
const bunServers: { stop: (force?: boolean) => unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  for (const server of bunServers) server.stop(true);
});

/** A TCP server on 127.0.0.1 with its own connection handling. */
async function tcp(onConnection: Parameters<typeof createServer>[1]) {
  const server = createServer(onConnection);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/** A loopback port with nothing listening. */
async function closedPort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}/`;
}

const ok = z.object({ ok: z.boolean() });
const read = (url: string, signal = new AbortController().signal) =>
  sourceJson('Example', fetch, url, ok, signal).then(
    () => 'no error' as const,
    (error: unknown) => (error instanceof SourceRequestError ? error.reason : 'other'),
  );

test('real fetch failures on loopback', async () => {
  // Bun 1.3 can't tell a closed port from other connect failures; Bun 1.4 can.
  expect(['connect', 'refused']).toContain(await read(await closedPort()));

  const dropped = await tcp((socket) => socket.once('data', () => socket.destroy()));
  expect(await read(dropped)).toBe('reset');

  const midBody = await tcp((socket) =>
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"ok"');
      setTimeout(() => socket.destroy(), 20);
    }),
  );
  expect(await read(midBody)).toBe('reset');

  const redirect = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(null, { status: 302, headers: { location: '/login' } }),
  });
  bunServers.push(redirect);
  expect(await read(`http://127.0.0.1:${redirect.port}/`)).toBe('redirect');

  // Accepts the connection and never answers. sourceJson's own timeout is 10 s; a shorter caller timeout reaches
  // fetch the same way, as a TimeoutError.
  const silent = await tcp(() => {});
  expect(await read(silent, AbortSignal.timeout(100))).toBe('timeout');

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  expect(await read(silent, controller.signal)).toBe('cancelled');

  const page = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) =>
      new URL(request.url).pathname === '/json' ? Response.json({ ok: true }) : new Response('<html>Sign in</html>'),
  });
  bunServers.push(page);
  expect(await read(`http://127.0.0.1:${page.port}/json`)).toBe('no error');
  expect(await read(`http://127.0.0.1:${page.port}/`)).toBe('unexpected');
});

/* ------------------------------------------------------------- size limit */

test('maxBytes cuts off a chunked body without Content-Length and cancels it', async () => {
  let pulls = 0;
  let cancelled = false;
  const chunk = new TextEncoder().encode(`${' '.repeat(1023)}\n`);
  const endless: Fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  const read = (fetcher: Fetch, maxBytes?: number) =>
    sourceJson('Example', fetcher, 'http://192.0.2.1/api', ok, new AbortController().signal, { maxBytes }).then(
      () => 'no error',
      (e: unknown) => (e instanceof Error ? e.message : 'not an Error'),
    );
  expect(await read(endless, 4096)).toBe('Example sent too much data');
  expect(cancelled).toBe(true);
  expect(pulls).toBeLessThanOrEqual(6);

  // Content-Length over the limit is refused before reading; bodies within the limit still parse.
  const declared: Fetch = async () =>
    new Response(JSON.stringify({ ok: true, pad: 'x'.repeat(100) }), { headers: { 'content-length': '120' } });
  expect(await read(declared, 64)).toBe('Example sent too much data');
  expect(await read(async () => Response.json({ ok: true }), 64)).toBe('no error');
  expect(await read(async () => Response.json({ ok: true, pad: 'x'.repeat(10_000) }))).toBe('no error');
});

/**
 * A loopback server that answers with `status` and a chunked body (no Content-Length) it keeps writing, 16 KiB a
 * millisecond, until the client closes the connection or 64 MB have gone.
 */
async function endlessChunked(status: string) {
  const state = { written: 0, closed: false, head: '' };
  const url = await tcp((socket) => {
    socket.on('error', () => undefined);
    socket.on('close', () => {
      state.closed = true;
    });
    socket.once('data', () => {
      state.head = `HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`;
      socket.write(state.head);
      const chunk = Buffer.alloc(16 * 1024, 32);
      const timer = setInterval(() => {
        if (socket.destroyed || state.written > 64 * 1024 * 1024) return clearInterval(timer);
        socket.write(`${chunk.length.toString(16)}\r\n`);
        socket.write(chunk);
        socket.write('\r\n');
        state.written += chunk.length;
      }, 1);
    });
  });
  /** Waits up to a second for the client to close, then says whether it did. */
  const closes = async () => {
    for (let i = 0; i < 100 && !state.closed; i++) await Bun.sleep(10);
    return state.closed;
  };
  return { url, state, closes };
}

test('maxBytes closes a real chunked response without Content-Length', async () => {
  const server = await endlessChunked('200 OK');
  const error = await sourceJson('Example', fetch, server.url, ok, new AbortController().signal, {
    maxBytes: 64 * 1024,
  }).catch((e: unknown) => e);
  expect(server.state.head).not.toContain('Content-Length');
  expect(error).toBeInstanceOf(SourceRequestError);
  expect((error as SourceRequestError).reason).toBe('too-large');
  // The connection closes right after the limit, far short of the 64 MB the server would send.
  expect(await server.closes()).toBe(true);
  expect(server.state.written).toBeLessThan(16 * 1024 * 1024);
});

test('an HTTP error closes the connection instead of downloading its body', async () => {
  // Bun 1.3 keeps downloading a cancelled body in the background (about 1.4 MB in 350 ms here) unless the request
  // is aborted too.
  const server = await endlessChunked('500 Internal Server Error');
  const error = await sourceJson('Example', fetch, server.url, ok, new AbortController().signal, {
    maxBytes: 64 * 1024,
  }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SourceHttpError);
  expect((error as SourceHttpError).code).toBe(500);
  expect((error as Error).message).toBe('Example returned HTTP 500');
  expect(await server.closes()).toBe(true);
  const written = server.state.written;
  await Bun.sleep(100);
  expect(server.state.written).toBe(written);
  expect(written).toBeLessThan(1024 * 1024);
});
