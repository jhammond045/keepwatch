import { expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import type { PortForward } from '@keepwatch/shared';
import {
  aesDecrypt,
  aesEncrypt,
  DecoClient,
  type DecoForm,
  READ_FORMS,
  rsaEncrypt,
  signature,
} from '../src/collectors/deco-api';
import type { Fetch } from '../src/collectors/http';
import { decodeName, parseClients, parseDevices, parseWan, tplinkCollector } from '../src/collectors/tplink';
import { CollectorError } from '../src/collectors/types';
import { parseConfig } from '../src/config';

const recorded: Record<string, Record<string, unknown>> = await Bun.file(
  new URL('./fixtures/tplink-deco.json', import.meta.url),
).json();
const SECRET = 'fixture-placeholder-password';
process.env.KEEPWATCH_FAKE_TPLINK = JSON.stringify({ password: SECRET });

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
function deco(options: { reply?: (form: string) => unknown; loginCode?: number } = {}) {
  const calls: Call[] = [];
  let session: { key: string; iv: string; stok: string; cookie: string } | undefined;
  const hash = createHash('md5').update(`admin${SECRET}`).digest('hex');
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
      expect(signed.get('h')).toBe(hash);
      expect(Number(signed.get('s'))).toBe(SEQ + data.length);
      const key = { key: signed.get('k') ?? '', iv: signed.get('i') ?? '' };
      expect(key.key).toHaveLength(16);
      expect(key.iv).toHaveLength(16);
      const request = JSON.parse(aesDecrypt(data, key));
      calls.push({ form, operation: request.operation });
      expect(request.operation).toBe('login');
      const ok = passwordKey.decrypt(request.params.password) === SECRET && !options.loginCode;
      if (!ok) {
        const code = options.loginCode ?? -5002;
        const failure = { error_code: code, result: { failureCount: 1, attemptsAllowed: 10 } };
        return Response.json({ data: aesEncrypt(JSON.stringify(failure), key) });
      }
      session = { ...key, stok: 'f00dfeed', cookie: 'sys0123abc' };
      return Response.json(
        { data: aesEncrypt(JSON.stringify({ error_code: 0, result: { stok: session.stok } }), key) },
        { headers: { 'Set-Cookie': `sysauth=${session.cookie}; path=/cgi-bin/luci/;HttpOnly` } },
      );
    }
    if (!session) throw new Error('Read before login');
    expect(stok).toBe(session.stok);
    expect(new Headers(init?.headers).get('Cookie')).toBe(`sysauth=${session.cookie}`);
    expect(sign).toBe(`h=${hash}&s=${SEQ + data.length}`);
    const request = JSON.parse(aesDecrypt(data, session));
    calls.push({ form, operation: request.operation, params: request.params });
    if (form === 'admin/system?form=logout') {
      session = undefined;
      return Response.json({
        data: aesEncrypt(JSON.stringify({ error_code: 0 }), { key: '0'.repeat(16), iv: '0'.repeat(16) }),
      });
    }
    const result = options.reply ? options.reply(form) : recorded[form];
    const answer = result === undefined ? { error_code: -1 } : (result as object);
    const envelope = 'error_code' in answer ? answer : { error_code: 0, result: answer };
    return Response.json({ data: aesEncrypt(JSON.stringify(envelope), session) });
  };
  return { calls, fetcher };
}

const ctx = (now: Date) => ({ now, signal: new AbortController().signal, hosts: () => [], apps: () => [] });
const start = new Date('2026-12-10T09:00:00Z');
const later = (seconds: number) => new Date(start.getTime() + seconds * 1000);

test('RSA, AES and signature helpers round-trip with the fake router keys', () => {
  const key = { key: '0123456789abcdef', iv: 'fedcba9876543210' };
  expect(aesDecrypt(aesEncrypt('{"operation":"read"}', key), key)).toBe('{"operation":"read"}');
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
  expect(parseDevices({ device_list: 'nope' })).toEqual([]);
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
