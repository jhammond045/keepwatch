import { afterAll, expect, test } from 'bun:test';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { z } from 'zod';
import { type RequestFailure, requestFailure, SourceRequestError, sourceJson } from '../src/collectors/http';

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
