import { expect, test } from 'bun:test';
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync } from 'node:crypto';
import type { FleetObservation, PortForward } from '@keepwatch/shared';
import {
  aesDecrypt,
  aesEncrypt,
  DecoClient,
  type DecoForm,
  READ_FORMS,
  rsaEncrypt,
  signature,
} from '../src/collectors/deco-api';
import { type Fetch, readCapped } from '../src/collectors/http';
import {
  associateClients,
  decodeName,
  parseClients,
  parseDevices,
  parseWan,
  type RejectionStore,
  tplinkCollector,
} from '../src/collectors/tplink';
import { CollectorError } from '../src/collectors/types';
import { parseConfig } from '../src/config';
import { buildNetworkView } from '../src/network';
import { endlessBody } from './loopback.fakes';

const recorded: Record<string, Record<string, unknown>> = await Bun.file(
  new URL('./fixtures/tplink-deco.json', import.meta.url),
).json();
const SECRET = 'fixture-placeholder-password';
process.env.KEEPWATCH_FAKE_TPLINK = JSON.stringify({ password: SECRET });

/** The fake router's own AES-128-CBC (node:crypto directly), so it doesn't trust the client's helpers. */
type Key = { key: string; iv: string };
const fakeEncrypt = (text: string, { key, iv }: Key) => {
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(key, 'latin1'), Buffer.from(iv, 'latin1'));
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64');
};
const fakeDecrypt = (data: string, { key, iv }: Key) => {
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(key, 'latin1'), Buffer.from(iv, 'latin1'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
};

function config(upnp = false) {
  const { tplink } = parseConfig(`
    collectors:
      tplink:
        enabled: true
        url: http://deco.example.test
        credentials_file: env:KEEPWATCH_FAKE_TPLINK
        upnp: ${upnp}
  `).collectors;
  if (!tplink.enabled) throw new Error('Invalid fixture config');
  return tplink;
}

/** An RSA key the fake router holds, with textbook decryption (Bun refuses PKCS#1 v1.5 private decryption). */
function rsaPair(bits: number) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  const jwk = privateKey.export({ format: 'jwk' });
  const hex = (b64: string | undefined) => Buffer.from(b64 ?? '', 'base64url').toString('hex');
  const n = BigInt(`0x${hex(jwk.n)}`);
  const d = BigInt(`0x${hex(jwk.d)}`);
  const size = bits / 8;
  const modPow = (base: bigint, exp: bigint) => {
    let result = 1n;
    let b = base % n;
    for (let e = exp; e > 0n; e >>= 1n) {
      if (e & 1n) result = (result * b) % n;
      b = (b * b) % n;
    }
    return result;
  };
  const decryptBlock = (block: string) => {
    const bytes = Buffer.from(
      modPow(BigInt(`0x${block}`), d)
        .toString(16)
        .padStart(size * 2, '0'),
      'hex',
    );
    // PKCS#1 v1.5 type 2: 00 02 <non-zero padding> 00 <message>
    expect([bytes[0], bytes[1]]).toEqual([0, 2]);
    return bytes.subarray(bytes.indexOf(0, 2) + 1).toString('utf8');
  };
  return {
    modulus: hex(jwk.n).toUpperCase(),
    /** Decrypts hex ciphertext made of one or more blocks. */
    decrypt: (cipher: string) => (cipher.match(new RegExp(`.{${size * 2}}`, 'g')) ?? []).map(decryptBlock).join(''),
  };
}

const passwordKey = rsaPair(1024);
const signKey = rsaPair(512);
const SEQ = 373_690_649;

type Call = { form: string; operation?: string; params?: unknown };

/** A fake Deco that speaks the local API: RSA/AES login, signed and encrypted reads, sysauth cookie and stok. */
function deco(
  options: {
    reply?: (form: string, params?: Record<string, unknown>) => unknown;
    loginCode?: number | string;
    password?: string;
  } = {},
) {
  const calls: Call[] = [];
  let session: { key: string; iv: string; stok: string; cookie: string } | undefined;
  const password = options.password ?? SECRET;
  const hash = createHash('md5').update(`admin${password}`).digest('hex');
  const fetcher: Fetch = async (target, init) => {
    const url = new URL(target);
    expect(url.hostname).toBe('deco.example.test');
    expect(init?.method).toBe('POST');
    const match = /^\/cgi-bin\/luci\/;stok=([^/]*)\/(.+)$/.exec(decodeURIComponent(url.pathname));
    if (!match) throw new Error(`Unexpected ${url.pathname}`);
    const [, stok, path] = match;
    const form = `${path}${url.search}`;
    const body = String(init?.body ?? '');
    if (form === 'login?form=keys' || form === 'login?form=auth') {
      expect(stok).toBe('');
      expect(JSON.parse(body)).toEqual({ operation: 'read' });
      calls.push({ form, operation: 'read' });
      return Response.json(
        form === 'login?form=keys'
          ? { result: { username: '', password: [passwordKey.modulus, '010001'] }, error_code: 0 }
          : { result: { key: [signKey.modulus, '010001'], seq: SEQ }, error_code: 0 },
      );
    }
    const fields = new URLSearchParams(body);
    const sign = signKey.decrypt(fields.get('sign') ?? '');
    const data = fields.get('data') ?? '';
    if (form === 'login?form=login') {
      const signed = new URLSearchParams(sign);
      expect(Number(signed.get('s'))).toBe(SEQ + data.length);
      const key = { key: signed.get('k') ?? '', iv: signed.get('i') ?? '' };
      expect(key.key).toHaveLength(16);
      expect(key.iv).toHaveLength(16);
      const request = JSON.parse(fakeDecrypt(data, key));
      calls.push({ form, operation: request.operation });
      expect(request.operation).toBe('login');
      const submitted = passwordKey.decrypt(request.params.password);
      expect(signed.get('h')).toBe(createHash('md5').update(`admin${submitted}`).digest('hex'));
      const ok = submitted === password && !options.loginCode;
      if (!ok) {
        const code = options.loginCode ?? -5002;
        const failure = { error_code: code, result: { failureCount: 1, attemptsAllowed: 10 } };
        return Response.json({ data: fakeEncrypt(JSON.stringify(failure), key) });
      }
      session = { ...key, stok: 'f00dfeed', cookie: 'sys0123abc' };
      return Response.json(
        { data: fakeEncrypt(JSON.stringify({ error_code: 0, result: { stok: session.stok } }), key) },
        { headers: { 'Set-Cookie': `sysauth=${session.cookie}; path=/cgi-bin/luci/;HttpOnly` } },
      );
    }
    if (!session) throw new Error('Read before login');
    expect(stok).toBe(session.stok);
    expect(new Headers(init?.headers).get('Cookie')).toBe(`sysauth=${session.cookie}`);
    expect(sign).toBe(`h=${hash}&s=${SEQ + data.length}`);
    const request = JSON.parse(fakeDecrypt(data, session));
    calls.push({ form, operation: request.operation, params: request.params });
    if (form === 'admin/system?form=logout') {
      session = undefined;
      return Response.json({
        data: fakeEncrypt(JSON.stringify({ error_code: 0 }), { key: '0'.repeat(16), iv: '0'.repeat(16) }),
      });
    }
    const result = options.reply ? options.reply(form, request.params) : recorded[form];
    const answer = result === undefined ? { error_code: -1 } : (result as object);
    const envelope = 'error_code' in answer ? answer : { error_code: 0, result: answer };
    return Response.json({ data: fakeEncrypt(JSON.stringify(envelope), session) });
  };
  return { calls, fetcher };
}

const ctx = (now: Date) => ({ now, signal: new AbortController().signal, hosts: () => [], apps: () => [] });
const start = new Date('2026-12-10T09:00:00Z');
const later = (seconds: number) => new Date(start.getTime() + seconds * 1000);

test('RSA, AES and signature helpers round-trip with the fake router keys', () => {
  const key = { key: '0123456789abcdef', iv: 'fedcba9876543210' };
  // Known answer, computed independently with `openssl enc -aes-128-cbc` (key and IV as their ASCII bytes).
  const vector = 'vWEOsdLWw4Ba3h+gyGwjNY0ZPuJJLdw49Jh7xYv3vro=';
  expect(aesEncrypt('{"operation":"read"}', key)).toBe(vector);
  expect(aesDecrypt(vector, key)).toBe('{"operation":"read"}');
  expect(passwordKey.decrypt(rsaEncrypt('secret', passwordKey.modulus, '010001'))).toBe('secret');
  const long = `k=${key.key}&i=${key.iv}&h=${'a'.repeat(32)}&s=${SEQ + 64}`;
  expect(long.length).toBeGreaterThan(53);
  const sign = signature(long, signKey.modulus, '010001');
  expect(sign).toHaveLength(2 * 128);
  expect(signKey.decrypt(sign)).toBe(long);
});

test('parses the device list, WAN and clients', () => {
  const nodes = parseDevices(recorded['admin/device?form=device_list'] ?? {});
  expect(nodes.map((n) => [n.mac, n.main, n.name, n.parent, n.online])).toEqual([
    ['02:00:5E:10:00:01', true, 'living_room', undefined, true],
    ['02:00:5E:10:00:02', false, 'Garage', '02:00:5E:10:00:01', true],
    ['02:00:5E:10:00:03', false, 'office', '02:00:5E:10:00:02', false],
  ]);
  expect(parseWan(recorded['admin/network?form=wan_ipv4'] ?? {})).toEqual({
    wanIp: '203.0.113.45',
    lanIp: '10.77.0.1',
  });
  expect(parseClients(recorded['admin/client?form=client_list'] ?? {})).toEqual([
    { mac: '02:00:00:00:00:01', name: 'media-box', kind: 'pc', ip: '10.77.0.20', online: true, wired: true },
    { mac: '02:00:00:00:00:02', name: 'Laptop', kind: 'other', ip: '10.77.0.31', online: true, wired: false },
    { mac: '02:00:00:00:00:05', name: undefined, kind: 'iot_device', ip: '10.77.0.44', online: false, wired: false },
  ]);
  expect(decodeName('hall')).toBe('hall');
  expect(decodeName('Phone 12')).toBe('Phone 12');
});

test('malformed answers throw instead of becoming an empty mesh', () => {
  for (const data of [{}, { device_list: 'nope' }, { device_list: [] }, { device_list: [{ mac: 'x' }] }]) {
    expect(() => parseDevices(data)).toThrow('TP-Link router returned unexpected data');
  }
  expect(() => parseClients({})).toThrow('TP-Link router returned unexpected data');
  expect(() => parseClients({ client_list: {} })).toThrow('TP-Link router returned unexpected data');
  expect(parseClients({ client_list: [] })).toEqual([]);
  // A list with entries but no valid client is malformed, not an empty LAN.
  expect(() => parseClients({ client_list: [{ wrong: 'field' }] })).toThrow('TP-Link router returned unexpected data');
  expect(() => parseWan({})).toThrow('TP-Link router returned unexpected data');
  expect(parseWan({ wan: {} })).toEqual({ wanIp: undefined, lanIp: undefined });
});

test('logs in, reads each form once with operation read, logs out and maps the mesh', async () => {
  const fake = deco();
  const result = await tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
  expect(fake.calls).toEqual([
    { form: 'login?form=keys', operation: 'read' },
    { form: 'login?form=auth', operation: 'read' },
    { form: 'login?form=login', operation: 'login' },
    { form: 'admin/device?form=device_list', operation: 'read', params: undefined },
    { form: 'admin/network?form=wan_ipv4', operation: 'read', params: undefined },
    { form: 'admin/network?form=performance', operation: 'read', params: undefined },
    { form: 'admin/client?form=client_list', operation: 'read', params: { device_mac: 'default' } },
    { form: 'admin/system?form=logout', operation: 'logout', params: undefined },
  ]);
  expect(result.warning).toBeUndefined();
  expect(result.hosts).toEqual([
    {
      id: 'router:x50',
      name: 'Deco X50 (living_room)',
      kind: 'router',
      status: 'ok',
      ip: '10.77.0.1',
      model: 'X50',
      os: 'Deco 1.2.3 Build 20261101 Rel. 12345',
      cpuPct: 12,
    },
    {
      id: 'deco:02005e100002',
      name: 'Deco X50 (Garage)',
      kind: 'device',
      status: 'ok',
      ip: '10.77.0.2',
      model: 'X50',
      os: 'Deco 1.2.3 Build 20261101 Rel. 12345',
    },
    {
      id: 'deco:02005e100003',
      name: 'Deco X20 (office)',
      kind: 'device',
      status: 'down',
      ip: '10.77.0.3',
      model: 'X20',
      os: 'Deco 1.1.0 Build 20250101 Rel. 54321',
    },
  ]);
  expect(result.network?.edges?.map((e) => [e.from, e.to, e.via])).toEqual([
    ['router:x50', 'deco:02005e100002', 'Deco mesh'],
    ['deco:02005e100002', 'deco:02005e100003', 'Deco mesh'],
  ]);
  expect(result.network?.wan).toEqual({ ip: '203.0.113.45' });
  expect(result.network?.forwards).toEqual([]);
  expect(result.metrics).toEqual([
    { hostId: 'router:x50', metric: 'lanClients', ts: start.getTime() / 1000, value: 2 },
  ]);
  expect(result.items).toBe('3 Deco units, 2 clients online');
  expect(JSON.stringify(result)).not.toContain(SECRET);
});

test('only read forms are allowed through the client', async () => {
  const fake = deco();
  const client = new DecoClient({
    url: 'http://deco.example.test',
    credentials: { username: 'admin', password: SECRET },
    fetcher: fake.fetcher,
    signal: new AbortController().signal,
  });
  await client.login();
  await expect(client.read('admin/device?form=system' as DecoForm)).rejects.toThrow('not allowed');
  await client.logout();
  expect(READ_FORMS.every((form) => !/system|reboot|firmware|wlan/.test(form))).toBe(true);
  expect(fake.calls.filter((c) => c.form.startsWith('admin/')).map((c) => c.operation)).toEqual(['logout']);
});

test('reports new LAN devices after the first read', async () => {
  const clients = recorded['admin/client?form=client_list']?.client_list as unknown[];
  let list = clients;
  const fake = deco({ reply: (form) => (form.includes('client_list') ? { client_list: list } : recorded[form]) });
  const collector = tplinkCollector(config(), { fetcher: fake.fetcher });
  expect((await collector.run(ctx(start))).network?.events).toEqual([]);
  list = [
    ...clients,
    { mac: '02:00:00:00:00:03', name: Buffer.from('Doorbell').toString('base64'), client_type: 'camera', online: true },
    { mac: '02:00:00:00:00:04', name: '', client_type: 'other', online: true },
  ];
  const result = await collector.run(ctx(later(600)));
  expect(result.network?.events).toMatchObject([
    { kind: 'device', title: 'New device on LAN', verdict: 'Unknown device, no name', severity: 'warn' },
    { kind: 'device', title: 'New device on LAN', verdict: 'Doorbell, camera', severity: 'info' },
  ]);
  const third = await collector.run(ctx(later(1200)));
  expect(third.network?.events).toHaveLength(2);
  // Events older than seven days drop off even when nothing new happens.
  const week = await collector.run(ctx(later(600 + 7 * 86_400 + 60)));
  expect(week.network?.events).toEqual([]);
});

test('expired events leave the network page even while the router keeps failing', async () => {
  const clients = recorded['admin/client?form=client_list']?.client_list as unknown[];
  let list = clients;
  let failing = false;
  const good = deco({ reply: (form) => (form.includes('client_list') ? { client_list: list } : recorded[form]) });
  const fetcher: Fetch = async (url, init) =>
    failing ? new Response('down', { status: 503 }) : good.fetcher(url, init);
  const collector = tplinkCollector(config(), { fetcher });
  await collector.run(ctx(start));
  list = [...clients, { mac: '02:00:00:00:00:03', name: '', online: true }];
  const lastGood = await collector.run(ctx(later(600)));
  expect(lastGood.network?.events).toHaveLength(1);
  failing = true;
  for (const day of [1, 4, 8]) {
    await expect(collector.run(ctx(later(600 + day * 86_400)))).rejects.toThrow('TP-Link router returned HTTP 503');
  }
  // A failed run publishes nothing, so the snapshot still holds the last good part; the view drops what has expired.
  const view = (now: Date) =>
    buildNetworkView({ hosts: [], services: [], parts: [lastGood.network ?? {}], probe: { running: false }, now });
  expect(view(later(600 + 6 * 86_400)).traffic.events).toHaveLength(1);
  expect(view(later(600 + 8 * 86_400)).traffic.events).toEqual([]);
});

test('never retries rejected credentials and never logs in more often than the interval', async () => {
  const fake = deco({ loginCode: -5002 });
  const collector = tplinkCollector(config(), { fetcher: fake.fetcher });
  await expect(collector.run(ctx(start))).rejects.toThrow('TP-Link router rejected the credentials');
  expect(fake.calls.map((c) => c.form)).toEqual(['login?form=keys', 'login?form=auth', 'login?form=login']);
  expect(await collector.run(ctx(later(60)))).toEqual({});
  const next = collector.run(ctx(later(600)));
  await expect(next).rejects.toBeInstanceOf(CollectorError);
  await expect(next).rejects.toThrow('update the credentials file');
  // No second login attempt with the same password.
  expect(fake.calls).toHaveLength(3);
});

test('remembers rejected credentials across a restart until they change', async () => {
  let marker: string | undefined;
  const rejections: RejectionStore = {
    get: () => marker,
    set: (value) => {
      marker = value;
    },
  };
  const fake = deco({ password: 'the-right-password' });
  await expect(tplinkCollector(config(), { fetcher: fake.fetcher, rejections }).run(ctx(start))).rejects.toThrow(
    'TP-Link router rejected the credentials',
  );
  expect(fake.calls).toHaveLength(3);
  expect(marker).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/);
  expect(marker).not.toContain(SECRET);
  expect(marker).not.toContain(createHash('sha256').update(SECRET).digest('hex'));

  // A new collector (a restart) with the same store never tries the same password.
  const restarted = tplinkCollector(config(), { fetcher: fake.fetcher, rejections });
  await expect(restarted.run(ctx(later(3600)))).rejects.toThrow('update the credentials file');
  expect(fake.calls).toHaveLength(3);

  // Fixing the credentials file clears it.
  const saved = process.env.KEEPWATCH_FAKE_TPLINK;
  process.env.KEEPWATCH_FAKE_TPLINK = JSON.stringify({ password: 'the-right-password' });
  try {
    const fixed = await tplinkCollector(config(), { fetcher: fake.fetcher, rejections }).run(ctx(later(7200)));
    expect(fixed.items).toBe('3 Deco units, 2 clients online');
    expect(marker).toBeUndefined();
  } finally {
    process.env.KEEPWATCH_FAKE_TPLINK = saved;
  }
});

test('reports unknown login errors without router-supplied text', async () => {
  const sensitive = 'stok=deadbeef user=admin password=hunter2';
  for (const [code, message] of [
    [sensitive, 'TP-Link router refused the login'],
    ['123456789012345', 'TP-Link router refused the login'],
    [-40401, 'TP-Link router refused the login (code -40401)'],
  ] as const) {
    const fake = deco({ loginCode: code });
    const run = tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
    await expect(run).rejects.toThrow(message);
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CollectorError);
    expect((error as Error).message).toBe(message);
  }
});

test('a malformed read fails the run, logs out and keeps no fallback router', async () => {
  const replies: Record<string, unknown>[] = [
    { 'admin/device?form=device_list': {} },
    { 'admin/client?form=client_list': { clients: [] } },
    { 'admin/network?form=wan_ipv4': { error_code: 0, result: ['not', 'an', 'object'] } },
  ];
  for (const override of replies) {
    const fake = deco({ reply: (form) => (form in override ? override[form] : recorded[form]) });
    const run = tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
    await expect(run).rejects.toThrow('TP-Link router returned unexpected data');
    expect(fake.calls.at(-1)?.form).toBe('admin/system?form=logout');
  }
  // CPU stays optional: a refused or empty performance answer still maps the mesh.
  for (const cpu of [{ error_code: -1 }, {}]) {
    const fake = deco({ reply: (form) => (form.includes('performance') ? cpu : recorded[form]) });
    const result = await tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
    expect(result.hosts?.[0]).not.toHaveProperty('cpuPct');
    expect(result.items).toBe('3 Deco units, 2 clients online');
  }
});

test('stops reading an oversized answer at the byte limit', async () => {
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(1_000_000).fill(0x20);
  const fetcher: Fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  await expect(tplinkCollector(config(), { fetcher }).run(ctx(start))).rejects.toThrow(
    'TP-Link router answer is too large',
  );
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThanOrEqual(6);
});

test('readCapped cancels an oversized body, whether its length is declared or only streamed', async () => {
  const body = (onCancel: () => void, chunks = 1) => {
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < chunks) controller.enqueue(new Uint8Array(64).fill(0x20));
        else controller.close();
      },
      cancel: onCancel,
    });
  };
  let declared = 0;
  const declaredBody = { headers: new Headers({ 'content-length': '1000' }), body: body(() => declared++) };
  expect(await readCapped(declaredBody, 100, 1_000)).toBe('too-large');
  expect(declared).toBe(1);

  let streamed = 0;
  const streamedBody = { headers: new Headers(), body: body(() => streamed++, 4) };
  expect(await readCapped(streamedBody, 100, 1_000)).toBe('too-large');
  expect(streamed).toBe(1);

  let small = 0;
  const smallBody = { headers: new Headers({ 'content-length': '64' }), body: body(() => small++) };
  expect(await readCapped(smallBody, 100, 1_000)).toBe(' '.repeat(64));
  expect(small).toBe(0);
});

test('reports a locked login safely', async () => {
  const fake = deco({ loginCode: -5003 });
  const run = tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
  await expect(run).rejects.toThrow('TP-Link router login is locked after failed attempts');
});

test('always logs out when a read fails, and keeps errors free of response bodies', async () => {
  for (const reply of [() => ({ error_code: -40401 }), () => undefined]) {
    const fake = deco({ reply: (form) => (form.includes('wan_ipv4') ? reply() : recorded[form]) });
    const run = tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
    await expect(run).rejects.toBeInstanceOf(CollectorError);
    await expect(run).rejects.toThrow('TP-Link router refused a read');
    expect(fake.calls.at(-1)?.form).toBe('admin/system?form=logout');
  }
});

test('a router that is not a Deco fails with a safe message', async () => {
  const fetcher: Fetch = async () => new Response('<html>secret page</html>', { status: 200 });
  const run = tplinkCollector(config(), { fetcher }).run(ctx(start));
  await expect(run).rejects.toThrow('TP-Link router returned unexpected data');
  const notFound: Fetch = async () => new Response('nope', { status: 404 });
  await expect(tplinkCollector(config(), { fetcher: notFound }).run(ctx(start))).rejects.toThrow(
    'TP-Link router returned HTTP 404',
  );
});

test('keeps UPnP mappings while the router read fails, and reports new mappings', async () => {
  let failing = false;
  let mappings: PortForward[] = [];
  const good = deco();
  const fetcher: Fetch = async (url, init) => {
    if (failing) return new Response('down', { status: 503 });
    return good.fetcher(url, init);
  };
  const preferred: (string | undefined)[] = [];
  const collector = tplinkCollector(config(true), {
    fetcher,
    upnp: async (_signal, preferHost) => {
      preferred.push(preferHost);
      return mappings;
    },
  });
  await collector.run(ctx(start));
  failing = true;
  mappings = [
    {
      id: 'upnp:tcp:3074',
      externalPort: 3074,
      protocol: 'tcp',
      targetIp: '10.77.0.31',
      targetPort: 3074,
      service: 'Game client',
      source: 'upnp',
      addedBy: 'UPnP',
      risk: 'warn',
    },
  ];
  const result = await collector.run(ctx(later(600)));
  expect(preferred).toEqual(['10.77.0.1', '10.77.0.1']);
  expect(result.warning).toBe('TP-Link router returned HTTP 503');
  expect(result.hosts).toBeUndefined();
  expect(result.network?.forwards?.map((f) => f.id)).toEqual(['upnp:tcp:3074']);
  expect(result.network?.wan).toEqual({ ip: '203.0.113.45' });
  expect(result.network?.events).toMatchObject([
    { kind: 'upnp', title: 'UPnP opened port 3074', verdict: 'Game client on 10.77.0.31', severity: 'warn' },
  ]);
});

test('config defaults to the Deco model and requires a secret ref', () => {
  const tplink = config();
  expect(tplink.model).toBe('deco');
  expect(tplink.interval).toBe(600);
  expect(tplink.insecure_tls).toBe(false);
  expect(() =>
    parseConfig(`
      collectors:
        tplink: { enabled: true, url: http://deco.example.test }
    `),
  ).toThrow();
  expect(() =>
    parseConfig(`
      collectors:
        tplink: { enabled: true, url: http://deco.example.test, credentials_file: x, model: archer }
    `),
  ).toThrow();
});

test('readCapped with an abort controller closes a real connection at the cap', async () => {
  // Bun 1.3 keeps downloading a cancelled fetch body in the background; aborting the request closes it.
  for (const contentLength of [undefined, 64 * 1024 * 1024]) {
    const server = await endlessBody('200 OK', contentLength);
    try {
      const stop = new AbortController();
      const response = await fetch(server.url, { signal: stop.signal });
      expect(await readCapped(response, 64 * 1024, 5_000, { abort: stop })).toBe('too-large');
      expect(stop.signal.aborted).toBe(true);
      expect(await server.closes()).toBe(true);
      const written = server.state.written;
      await Bun.sleep(100);
      expect(server.state.written).toBe(written);
      expect(written).toBeLessThan(16 * 1024 * 1024);
    } finally {
      await server.stop();
    }
  }
});

test('the Deco client closes the connection of an answer it will not read', async () => {
  const client = (url: string) =>
    new DecoClient({
      url,
      credentials: { username: 'admin', password: SECRET },
      fetcher: fetch,
      signal: new AbortController().signal,
    });
  for (const [status, error] of [
    ['200 OK', 'TP-Link router answer is too large'],
    ['500 Internal Server Error', 'TP-Link router returned HTTP 500'],
  ] as const) {
    const server = await endlessBody(status);
    try {
      await expect(client(server.url).login()).rejects.toThrow(error);
      expect(await server.closes()).toBe(true);
      const written = server.state.written;
      await Bun.sleep(100);
      expect(server.state.written).toBe(written);
      // The 4 MB cap, plus what was in flight when the request was aborted.
      expect(written).toBeLessThan(16 * 1024 * 1024);
    } finally {
      await server.stop();
    }
  }
});

test('node reports associate only unambiguous online wireless clients', () => {
  const clients = Array.from({ length: 4 }, (_, i) => ({ mac: String(i), wired: i === 1, online: i !== 2 }));
  const reports = new Map([
    ['a', clients],
    ['b', clients.slice(3)],
  ]);
  expect(associateClients(clients, reports).map((c) => c.ap)).toEqual(['a', undefined, undefined, undefined]);
  expect(associateClients(clients, new Map([['b', clients]]))[0]?.ap).toBe('b');
  // A missing node report voids every association: the client could be on that node.
  expect(associateClients(clients, new Map([['b', clients]]), false).map((c) => c.ap)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test('a failed node report gives no access points, and a failed fleet map write keeps the router collection', async () => {
  const clients = recorded['admin/client?form=client_list']?.client_list as Record<string, unknown>[];
  const laptop = clients.find((c) => c.wire_type === 'wireless' && c.online);
  const fake = deco({
    reply: (form, params) => {
      if (!form.includes('client_list') || params?.device_mac === 'default') return recorded[form];
      // The satellite's report fails; the main unit reports the laptop as its own.
      if (params?.device_mac === '02-00-5E-10-00-02') return { error_code: -1 };
      return { client_list: [laptop] };
    },
  });
  const seen: FleetObservation[][] = [];
  const polls: number[] = [];
  const result = await tplinkCollector(config(), {
    fetcher: fake.fetcher,
    observe: (items, polled) => {
      seen.push(items);
      polls.push(polled);
    },
  }).run(ctx(start));
  expect(polls).toEqual([start.getTime()]);
  expect((seen[0] ?? []).filter((o) => o.id.startsWith('lan:') && o.via)).toEqual([]);
  const failing = await tplinkCollector(config(), {
    fetcher: deco().fetcher,
    observe: () => {
      throw Error('database is locked');
    },
  }).run(ctx(start));
  expect(result.hosts?.length).toBeGreaterThan(0);
  expect(failing.hosts?.length).toBe(result.hosts?.length);
});

test('with the fleet map, reads each online node and reports clients with their access point', async () => {
  const clients = recorded['admin/client?form=client_list']?.client_list as Record<string, unknown>[];
  const laptop = clients.find((c) => c.wire_type === 'wireless' && c.online);
  const fake = deco({
    reply: (form, params) => {
      if (!form.includes('client_list') || params?.device_mac === 'default') return recorded[form];
      // The satellite reports the laptop; the main unit reports only its wired client.
      return { client_list: params?.device_mac === '02-00-5E-10-00-02' ? [laptop] : [clients[0]] };
    },
  });
  const seen: FleetObservation[][] = [];
  await tplinkCollector(config(), { fetcher: fake.fetcher, observe: (items) => seen.push(items) }).run(ctx(start));
  // The offline node is not asked.
  expect(
    fake.calls
      .filter((c) => c.form.includes('client_list'))
      .map((c) => (c.params as { device_mac?: string } | undefined)?.device_mac),
  ).toEqual(['default', '02-00-5E-10-00-01', '02-00-5E-10-00-02']);
  const items = seen[0] ?? [];
  expect(items.find((o) => o.id === 'lan:02:00:00:00:00:02')).toMatchObject({
    source: 'Deco',
    medium: 'Wi-Fi',
    via: 'deco:02005e100002',
    expires: start.getTime() + 2 * 600_000,
  });
  expect(items.find((o) => o.id === 'lan:02:00:00:00:00:01')).toMatchObject({ medium: 'Ethernet', via: undefined });
  expect(items.some((o) => o.id === 'lan:02:00:00:00:00:05')).toBe(false);
  expect(items.find((o) => o.id === 'deco:02005e100003')).toMatchObject({ via: 'deco:02005e100002' });
});

test('without the fleet map, the collector makes no per-node reads', async () => {
  const fake = deco();
  await tplinkCollector(config(), { fetcher: fake.fetcher }).run(ctx(start));
  expect(fake.calls.filter((c) => c.form.includes('client_list'))).toHaveLength(1);
});
