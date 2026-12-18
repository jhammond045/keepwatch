import { expect, jest, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApiRoutes,
  CollectorStatus,
  Finding,
  HostDetail,
  KeepwatchEvent,
  Mute,
  NetworkView,
  PortForward,
} from '@keepwatch/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApi } from '../src/api';
import { newCredential, writePrivate } from '../src/auth';
import type { Collection } from '../src/collectors/types';
import { parseConfig } from '../src/config';
import { createMcp } from '../src/mcp';
import { activeMutes, muteFor, muteInput, nextExpiry, splitFindings, suppressNotification } from '../src/mutes';
import type { Subject } from '../src/notify';
import { networkFindings } from '../src/rules-network';
import { History } from '../src/store/db';
import { Keepwatch } from '../src/store/snapshot';

const finding = (id: string, hostId?: string): Finding => ({
  id,
  hostId,
  severity: 'crit',
  title: `${id} down`,
  source: 'rule',
  basedOn: [],
});
const post = (data: unknown, cookie = ''): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(data),
});
const remove = (cookie = ''): RequestInit => ({ method: 'DELETE', headers: cookie ? { cookie } : {} });

test('checks mute input: one target, a valid end and a short note', () => {
  expect(muteInput.safeParse({ hostId: 'spare-ap' }).success).toBe(true);
  expect(muteInput.safeParse({}).success).toBe(false);
  expect(muteInput.safeParse({ hostId: 'a', findingId: 'b' }).success).toBe(false);
  expect(muteInput.safeParse({ hostId: 'a', until: 'next week' }).success).toBe(false);
  expect(muteInput.safeParse({ hostId: 'a', note: 'x'.repeat(201) }).success).toBe(false);
  expect(muteInput.parse({ findingId: 'a', until: '2027-01-31' }).until).toBe('2027-01-31T00:00:00.000Z');
  expect(muteInput.parse({ findingId: 'a', until: '2027-01-31T09:00:00+10:00' }).until).toBe(
    '2027-01-30T23:00:00.000Z',
  );
});

test('hides a finding by its own mute or its host, drops ended mutes and finds the next end', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const mutes: Mute[] = [
    { id: 'host:spare', hostId: 'spare', config: true },
    { id: 'host:spare', hostId: 'spare', until: '2026-12-18T00:00:00Z' },
    { id: 'finding:disk', findingId: 'disk', until: '2026-12-17T13:00:00Z' },
    { id: 'finding:old', findingId: 'old', until: '2026-12-17T11:00:00Z' },
  ];
  const active = activeMutes(mutes, now);
  expect(active.map(({ id, config }) => [id, config])).toEqual([
    ['host:spare', true],
    ['finding:disk', undefined],
  ]);
  const split = splitFindings([finding('spare:down', 'spare'), finding('disk', 'nas'), finding('old')], active);
  expect(split.active.map(({ id }) => id)).toEqual(['old']);
  expect(split.muted.map(({ id, muteId }) => [id, muteId])).toEqual([
    ['spare:down', 'host:spare'],
    ['disk', 'finding:disk'],
  ]);
  expect(nextExpiry(active, now)).toBe(60 * 60_000);
  expect(nextExpiry([{ id: 'host:a', hostId: 'a' }], now)).toBeUndefined();
});

test('saves mutes and deletes them once they end', () => {
  const history = new History('', true);
  try {
    history.mute({ id: 'host:a', hostId: 'a', note: 'Unplugged', at: '2026-12-17T00:00:00.000Z' });
    history.mute({
      id: 'finding:b',
      findingId: 'b',
      until: '2026-12-18T00:00:00.000Z',
      at: '2026-12-17T01:00:00.000Z',
    });
    expect(history.mutes(new Date('2026-12-17T12:00:00Z')).map(({ id }) => id)).toEqual(['host:a', 'finding:b']);
    expect(history.mutes(new Date('2026-12-18T00:00:00Z'))).toEqual([
      { id: 'host:a', hostId: 'a', note: 'Unplugged', at: '2026-12-17T00:00:00.000Z' },
    ]);
    expect(history.unmute('host:a')).toBe(true);
    expect(history.unmute('host:a')).toBe(false);
  } finally {
    history.close();
  }
});

test('muting a host or finding takes it out of Needs you and the host count, and unmuting brings it back', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  watch.switchDemo('incident');
  const api = createApi(watch);
  const read = async <T>(path: string) => (await (await api.request(path)).json()) as T;
  try {
    const before = watch.read();
    const down = before.findings.find((f) => f.hostId === 'media');
    if (!down) throw new Error('Missing synthetic down host');

    const hostMute = await api.request('/api/mutes', post({ hostId: 'media', note: 'Unplugged on purpose' }));
    expect(hostMute.status).toBe(201);
    expect(await hostMute.json()).toMatchObject({ id: 'host:media', hostId: 'media', note: 'Unplugged on purpose' });
    const overview = await read<ApiRoutes['GET /api/overview']>('/api/overview');
    expect(overview.findings.some((f) => f.hostId === 'media')).toBe(false);
    expect(overview.hosts).toEqual({ up: before.overview.hosts.up, total: before.overview.hosts.total - 1 });
    expect(overview.hostSummaries.find((h) => h.id === 'media')?.muted?.id).toBe('host:media');
    expect((await read<ApiRoutes['GET /api/hosts/:id']>('/api/hosts/media')).muted?.note).toBe('Unplugged on purpose');
    const mutes = await read<ApiRoutes['GET /api/mutes']>('/api/mutes');
    expect(mutes.findings.map(({ id, muteId }) => [id, muteId])).toContainEqual([down.id, 'host:media']);

    const other = before.findings.find((f) => f.hostId !== 'media');
    if (!other) throw new Error('Missing a second synthetic finding');
    expect((await api.request('/api/mutes', post({ findingId: other.id, until: '2099-01-01' }))).status).toBe(201);
    expect(watch.read().findings.some((f) => f.id === other.id)).toBe(false);

    expect((await api.request('/api/mutes', post({ hostId: 'nowhere' }))).status).toBe(404);
    expect((await api.request('/api/mutes', post({ hostId: 'media', until: '2001-01-01' }))).status).toBe(400);
    expect((await api.request('/api/mutes/host%3Anowhere', { method: 'DELETE' })).status).toBe(404);

    expect((await api.request('/api/mutes/host%3Amedia', { method: 'DELETE' })).status).toBe(200);
    expect(
      (await api.request(`/api/mutes/${encodeURIComponent(`finding:${other.id}`)}`, { method: 'DELETE' })).status,
    ).toBe(200);
    expect(watch.read().findings.map(({ id }) => id)).toEqual(before.findings.map(({ id }) => id));
    expect(watch.read().overview.hosts).toEqual(before.overview.hosts);
    expect(watch.read().mutes).toEqual({ mutes: [], findings: [] });
  } finally {
    await watch.close();
  }
});

test('a mute that ends brings its finding back without another change', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  watch.switchDemo('incident');
  jest.useFakeTimers();
  try {
    const target = watch.read().findings[0];
    if (!target) throw new Error('Missing synthetic finding');
    watch.mute({ findingId: target.id, until: new Date(Date.now() + 60_000).toISOString() });
    expect(watch.read().findings.some(({ id }) => id === target.id)).toBe(false);
    jest.advanceTimersByTime(30_000);
    expect(watch.read().findings.some(({ id }) => id === target.id)).toBe(false);
    jest.advanceTimersByTime(32_000);
    expect(watch.read().findings.some(({ id }) => id === target.id)).toBe(true);
    expect(watch.read().mutes.mutes).toEqual([]);
  } finally {
    jest.useRealTimers();
    await watch.close();
  }
});

test('config mutes apply at start and cannot be unmuted from the UI', async () => {
  const watch = new Keepwatch(
    parseConfig('mutes:\n  - { host: media, note: Unplugged }\n  - { finding: a-disk2, until: 2099-01-01 }\n'),
    { memory: true },
  );
  watch.switchDemo('incident');
  const api = createApi(watch);
  try {
    expect(watch.read().findings.map(({ id }) => id)).not.toContain('a-disk2');
    expect(watch.read().mutes.mutes).toEqual([
      { id: 'host:media', hostId: 'media', note: 'Unplugged', config: true },
      { id: 'finding:a-disk2', findingId: 'a-disk2', until: '2099-01-01T00:00:00.000Z', config: true },
    ]);
    const response = await api.request('/api/mutes/host%3Amedia', { method: 'DELETE' });
    expect(response.status).toBe(409);
    expect(() => parseConfig('mutes:\n  - { host: a, finding: b }\n')).toThrow('Invalid Keepwatch config at mutes.0');
  } finally {
    await watch.close();
  }
});

test('MCP findings.list lists muted findings on request', async () => {
  const watch = new Keepwatch(parseConfig('mutes:\n  - { host: media }\n'), { memory: true });
  watch.switchDemo('incident');
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await createMcp(watch).connect(st);
    await client.connect(ct);
    const text = async (args: Record<string, unknown>) => {
      const { content } = await client.callTool({ name: 'findings.list', arguments: args });
      return JSON.parse((content as { text: string }[])[0]?.text ?? 'null') as unknown;
    };
    expect(await text({})).toEqual(watch.read().findings);
    expect(await text({ muted: true })).toEqual(watch.read().mutes);
    expect(watch.read().mutes.findings.length).toBeGreaterThan(0);
  } finally {
    await client.close();
    await watch.close();
  }
});

test('a host mute never hides a public-site finding that spans hosts, in either order', () => {
  const site = (id: string, targetHostId: string, host: string): PortForward => ({
    id,
    externalPort: 443,
    protocol: 'tcp',
    targetPort: 443,
    targetHostId,
    source: 'router',
    risk: 'warn',
    vhosts: [{ host, upstream: `${targetHostId}:80`, login: false }],
  });
  const view = (forwards: PortForward[]): NetworkView => ({
    nodes: [],
    edges: [],
    forwards,
    firewall: [],
    traffic: { wan: {}, talkers: [], blocked: [], events: [] },
  });
  const a = site('fw-a', 'host-a', 'a.example.test');
  const b = site('fw-b', 'host-b', 'b.example.test');
  for (const forwards of [
    [a, b],
    [b, a],
  ]) {
    const [open] = networkFindings(view(forwards));
    expect(open).toMatchObject({ id: 'network:nologin', title: '2 public sites, no login' });
    expect(open?.hostId).toBeUndefined();
    if (!open) throw new Error('Missing finding');
    for (const hostId of ['host-a', 'host-b'])
      expect(muteFor(open, [{ id: `host:${hostId}`, hostId }])).toBeUndefined();
    expect(muteFor(open, [{ id: 'finding:network:nologin', findingId: 'network:nologin' }])).toBeDefined();
  }
  // Even one host behind every open site: the finding spans sites, so only a mute on it hides it.
  const [single] = networkFindings(
    view([
      a,
      { ...a, id: 'fw-a2', vhosts: [{ host: 'shared.example.test', upstream: 'x', login: false }] },
      { ...b, vhosts: a.vhosts },
    ]),
  );
  expect(single).toMatchObject({ id: 'network:nologin', title: '2 public sites, no login' });
  expect(single?.hostId).toBeUndefined();
  const [one] = networkFindings(view([a]));
  expect(one?.hostId).toBeUndefined();
  expect(muteFor({ id: 'network:nologin' }, [{ id: 'host:host-a', hostId: 'host-a' }])).toBeUndefined();
});

test('UPnP: one finding with no host, one evidence line per device even when two share a name', () => {
  const upnp = (id: string, targetHostId: string, externalPort: number): PortForward => ({
    id,
    externalPort,
    protocol: 'tcp',
    targetPort: externalPort,
    targetHostId,
    source: 'upnp',
    risk: 'warn',
  });
  const node = (id: string): NetworkView['nodes'][number] => ({ id, label: 'media', kind: 'vm', status: 'ok' });
  const findings = networkFindings({
    nodes: [node('host-a'), node('host-b')],
    edges: [],
    forwards: [upnp('u1', 'host-a', 8080), upnp('u2', 'host-b', 9090), upnp('u3', 'host-a', 32400)],
    firewall: [],
    traffic: { wan: {}, talkers: [], blocked: [], events: [] },
  });
  const [found] = findings;
  expect(found).toMatchObject({
    id: 'network:upnp',
    title: 'UPnP opened 3 ports',
    basedOn: ['media: 8080, 32400', 'media: 9090'],
  });
  expect(found?.hostId).toBeUndefined();
  // One device alone: still no host, so its host's mute leaves it alone.
  const [alone] = networkFindings({
    nodes: [node('host-a')],
    edges: [],
    forwards: [upnp('u1', 'host-a', 8080)],
    firewall: [],
    traffic: { wan: {}, talkers: [], blocked: [], events: [] },
  });
  expect(alone?.hostId).toBeUndefined();
});

test('mutes follow a host from its Proxmox id to its Beszel id and back', () => {
  const aliases = new Map([
    ['pve:qemu:101', new Set(['beszel:media'])],
    ['beszel:media', new Set(['pve:qemu:101'])],
  ]);
  const hostMute: Mute = { id: 'host:pve:qemu:101', hostId: 'pve:qemu:101' };
  const findingMute: Mute = { id: 'finding:pve:qemu:101:disk:disk', findingId: 'pve:qemu:101:disk:disk' };
  const securityMute: Mute = {
    id: 'finding:security:beszel%3Amedia:advisories',
    findingId: 'security:beszel%3Amedia:advisories',
  };
  expect(muteFor(finding('beszel:media:down', 'beszel:media'), [hostMute], aliases)?.id).toBe(hostMute.id);
  expect(muteFor(finding('beszel:media:disk:disk', 'beszel:media'), [findingMute], aliases)?.id).toBe(findingMute.id);
  expect(muteFor(finding('security:pve%3Aqemu%3A101:advisories', 'pve:qemu:101'), [securityMute], aliases)?.id).toBe(
    securityMute.id,
  );
  // Without the alias, or for another host, nothing matches.
  expect(muteFor(finding('beszel:media:down', 'beszel:media'), [hostMute])).toBeUndefined();
  expect(muteFor(finding('beszel:other:down', 'beszel:other'), [hostMute, findingMute], aliases)).toBeUndefined();
});

test('alias ids swap only the host segment, not the same text elsewhere in the id', () => {
  // A short host id that also occurs later in its findings' ids, and inside another host's id.
  const aliases = new Map([
    ['pve', new Set(['px'])],
    ['px', new Set(['pve'])],
  ]);
  const own = finding('pve:drift:pve-backup', 'pve');
  // Another finding on the alias host: a plain substring swap would rename `own` to this id.
  const other: Mute = { id: 'finding:px:drift:px-backup', findingId: 'px:drift:px-backup' };
  expect(muteFor(own, [other], aliases)).toBeUndefined();
  // The same finding under the alias still matches.
  const same: Mute = { id: 'finding:px:drift:pve-backup', findingId: 'px:drift:pve-backup' };
  expect(muteFor(own, [same], aliases)?.id).toBe(same.id);

  // `pve` is a prefix of the guest id `pve:qemu:101`, but the guest's findings are not the node's.
  const guest = finding('pve:qemu:101:disk:disk', 'pve:qemu:101');
  const nodeAlias: Mute = { id: 'finding:px:qemu:101:disk:disk', findingId: 'px:qemu:101:disk:disk' };
  expect(muteFor(guest, [nodeAlias], aliases)).toBeUndefined();

  // Encoded host segments: only the one after `security:` is swapped.
  const security = finding('security:pve:pve-kernel', 'pve');
  const wrong: Mute = { id: 'finding:security:px:px-kernel', findingId: 'security:px:px-kernel' };
  const right: Mute = { id: 'finding:security:px:pve-kernel', findingId: 'security:px:pve-kernel' };
  expect(muteFor(security, [wrong], aliases)).toBeUndefined();
  expect(muteFor(security, [right], aliases)?.id).toBe(right.id);

  // A host id that is only a prefix of the first segment is not the host segment.
  const longer = finding('pveold:restarted', 'pve');
  expect(muteFor(longer, [{ id: 'finding:pxold:restarted', findingId: 'pxold:restarted' }], aliases)).toBeUndefined();
});

test('a muted Proxmox guest stays muted when only Beszel still reports it', async () => {
  const watch = new Keepwatch(parseConfig('mode: live\ncollectors: {checks: {enabled: false}}'), { memory: true });
  const record = (id: string, part: Collection) => {
    const status: CollectorStatus = { id, name: id, kind: id, intervalSeconds: 60, status: 'ok' };
    (watch as unknown as { record(status: CollectorStatus, part: Collection): void }).record(status, part);
  };
  const host = (id: string): HostDetail => ({ id, name: 'media', kind: 'vm', status: 'down', ip: '192.0.2.12' });
  try {
    record('proxmox', { hosts: [host('pve:qemu:101')] });
    record('beszel', { hosts: [host('beszel:media')] });
    expect(watch.read().findings.map(({ id }) => id)).toContain('pve:qemu:101:down');
    expect(watch.mute({ hostId: 'pve:qemu:101' })).toBeDefined();
    expect(watch.read().findings).toEqual([]);

    record('proxmox', { hosts: [] });
    expect(watch.read().hosts.map(({ id, muted }) => [id, muted?.id])).toEqual([['beszel:media', 'host:pve:qemu:101']]);
    expect(watch.read().findings).toEqual([]);
    expect(watch.read().mutes.findings.map(({ id, muteId }) => [id, muteId])).toEqual([
      ['beszel:media:down', 'host:pve:qemu:101'],
    ]);
  } finally {
    await watch.close();
  }
});

test('a change to mutes alone still tells clients that findings changed', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  watch.switchDemo('incident');
  const events: KeepwatchEvent[] = [];
  const unsubscribe = watch.subscribe((event) => events.push(event));
  const changed = () => events.flatMap((event) => (event.type === 'snapshot' ? event.changed : []));
  try {
    // cams has no findings: muting it changes no finding, only the mutes and the host.
    const findings = watch.read().findings;
    watch.mute({ hostId: 'cams' });
    expect(watch.read().findings).toEqual(findings);
    expect(changed()).toContain('findings');
    events.length = 0;
    watch.unmute('host:cams');
    expect(changed()).toContain('findings');
    events.length = 0;
    watch.switchDemo('incident');
    expect(changed()).not.toContain('findings');
  } finally {
    unsubscribe();
    await watch.close();
  }
});

test('saving a mute on a target muted in keepwatch.yaml is refused, like removing one', async () => {
  const watch = new Keepwatch(parseConfig('mutes:\n  - { host: media }\n  - { finding: a-disk2 }\n'), { memory: true });
  watch.switchDemo('incident');
  const api = createApi(watch);
  try {
    expect((await api.request('/api/mutes', post({ hostId: 'media' }))).status).toBe(409);
    expect((await api.request('/api/mutes', post({ findingId: 'a-disk2', until: '2099-01-01' }))).status).toBe(409);
    expect(watch.read().mutes.mutes.every(({ config }) => config)).toBe(true);
  } finally {
    await watch.close();
  }
});

test('server demo keeps saved mutes per set, like the browser demo', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    watch.switchDemo('typical');
    expect(watch.read().mutes.mutes.map(({ id }) => id)).toEqual(['finding:a-games-backup']);
    watch.switchDemo('incident');
    expect(watch.read().mutes.mutes).toEqual([]);
    watch.mute({ hostId: 'media' });
    watch.switchDemo('typical');
    expect(watch.read().mutes.mutes.map(({ id }) => id)).toEqual(['finding:a-games-backup']);
    watch.switchDemo('incident');
    expect(watch.read().mutes.mutes.map(({ id }) => id)).toEqual(['host:media']);
  } finally {
    await watch.close();
  }
});

test('live mutes need an owner: refused without a password, 401 signed out, allowed signed in', async () => {
  const ownerless = new Keepwatch(parseConfig('mode: live\ncollectors: {checks: {enabled: false}}'), { memory: true });
  try {
    const api = createApi(ownerless);
    expect((await api.request('/api/mutes', post({ hostId: 'a' }))).status).toBe(403);
    expect(await (await api.request('/api/mutes/host%3Aa', remove())).json()).toEqual({
      error: 'Set an owner password before muting',
    });
    expect((await api.request('/api/mutes')).status).toBe(200);
  } finally {
    await ownerless.close();
  }

  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-mutes-'));
  const password = newCredential();
  writePrivate(
    join(dir, 'password.hash'),
    await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const watch = new Keepwatch(
    parseConfig(`mode: live
server: {data_dir: ${dir}}
auth: {password_hash_file: ${join(dir, 'password.hash')}}
collectors: {checks: {enabled: false}}`),
    { memory: true },
  );
  try {
    const api = createApi(watch);
    expect((await api.request('/api/mutes', post({ hostId: 'a' }))).status).toBe(401);
    expect((await api.request('/api/mutes/host%3Aa', remove())).status).toBe(401);
    const login = await api.request('/api/auth/login', post({ password }));
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    // Past the owner check: no such host yet, and no such mute.
    expect((await api.request('/api/mutes', post({ hostId: 'a' }, cookie))).status).toBe(404);
    expect((await api.request('/api/mutes/host%3Aa', remove(cookie))).status).toBe(404);
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

/** A live Keepwatch fed by hand: `record` stands in for the Proxmox and Beszel collectors. */
function liveLab(config: string, option: { memory?: boolean } = { memory: true }) {
  const watch = new Keepwatch(parseConfig(`mode: live\ncollectors: {checks: {enabled: false}}\n${config}`), option);
  const record = (id: string, part: Collection) => {
    const status: CollectorStatus = { id, name: id, kind: id, intervalSeconds: 60, status: 'ok' };
    (watch as unknown as { record(status: CollectorStatus, part: Collection): void }).record(status, part);
  };
  return { watch, record };
}
const down = (id: string, name = 'media', ip = '192.0.2.12'): HostDetail => ({
  id,
  name,
  kind: 'vm',
  status: 'down',
  ip,
});

test('host aliases are saved: a muted guest stays muted after a restart while Proxmox is away', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-aliases-'));
  const config = `server: {data_dir: ${dir}}\nmutes:\n  - { host: "pve:qemu:101" }`;
  try {
    const first = liveLab(config, {});
    first.record('proxmox', { hosts: [down('pve:qemu:101')] });
    first.record('beszel', { hosts: [down('beszel:media')] });
    await first.watch.close();

    const second = liveLab(config, {});
    try {
      second.record('beszel', { hosts: [down('beszel:media')] });
      expect(second.watch.read().findings).toEqual([]);
      expect(second.watch.read().mutes.findings.map(({ id }) => id)).toEqual(['beszel:media:down']);
      // Both report again and no longer match (the system is another machine now): the pair is retired.
      second.record('proxmox', { hosts: [down('pve:qemu:101')] });
      second.record('beszel', { hosts: [down('beszel:media', 'backup', '192.0.2.40')] });
      expect(second.watch.read().findings.map(({ id }) => id)).toEqual(['beszel:media:down']);
    } finally {
      await second.watch.close();
    }

    const third = liveLab(config, {});
    try {
      third.record('beszel', { hosts: [down('beszel:media', 'backup', '192.0.2.40')] });
      expect(third.watch.read().findings.map(({ id }) => id)).toEqual(['beszel:media:down']);
    } finally {
      await third.watch.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('a target muted in keepwatch.yaml cannot be muted again through its other host id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-mutes-'));
  const password = newCredential();
  writePrivate(
    join(dir, 'password.hash'),
    await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const { watch, record } = liveLab(
    `server: {data_dir: ${dir}}
auth: {password_hash_file: ${join(dir, 'password.hash')}}
mutes:
  - { host: "pve:qemu:101" }
  - { finding: "pve:qemu:101:down" }`,
  );
  try {
    const api = createApi(watch);
    const login = await api.request('/api/auth/login', post({ password }));
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    record('proxmox', { hosts: [down('pve:qemu:101')] });
    record('beszel', { hosts: [down('beszel:media'), down('beszel:other', 'other', '192.0.2.13')] });
    record('proxmox', { hosts: [] });
    expect((await api.request('/api/mutes', post({ hostId: 'beszel:media' }, cookie))).status).toBe(409);
    expect((await api.request('/api/mutes', post({ findingId: 'beszel:media:down' }, cookie))).status).toBe(409);
    expect((await api.request('/api/mutes', post({ hostId: 'beszel:other' }, cookie))).status).toBe(201);
    expect(watch.read().mutes.mutes.map(({ id }) => id)).toEqual([
      'host:pve:qemu:101',
      'finding:pve:qemu:101:down',
      'host:beszel:other',
    ]);
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

test('a Beszel system matched to another guest drops its old pair, even with the old guest gone, across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-aliases-'));
  const config = `server: {data_dir: ${dir}}\nmutes:\n  - { host: "pve:qemu:101" }`;
  try {
    const first = liveLab(config, {});
    first.record('proxmox', { hosts: [down('pve:qemu:101')] });
    first.record('beszel', { hosts: [down('beszel:media')] });
    await first.watch.close();

    // The old guest is deleted and a new one takes over the system's address.
    const second = liveLab(config, {});
    try {
      second.record('proxmox', { hosts: [down('pve:qemu:102', 'media-new')] });
      second.record('beszel', { hosts: [down('beszel:media')] });
      expect(second.watch.read().findings.map(({ id }) => id)).toEqual(['pve:qemu:102:down']);
    } finally {
      await second.watch.close();
    }

    // Proxmox away: the system alone is no longer taken for the muted old guest.
    const third = liveLab(config, {});
    try {
      third.record('beszel', { hosts: [down('beszel:media')] });
      expect(third.watch.read().findings.map(({ id }) => id)).toEqual(['beszel:media:down']);
    } finally {
      await third.watch.close();
    }
    const history = new History(dir);
    expect(history.hostAliases()).toEqual([['beszel:media', 'pve:qemu:102']]);
    history.close();
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a new guest that takes over a Beszel system alerts, never silenced by the old guest's record", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-alias-notify-'));
  const config = `server: {data_dir: ${dir}}
notify: {enabled: true, channels: [{kind: webhook, url: "https://hooks.example.test/keepwatch"}]}`;
  const sent: string[] = [];
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: RequestInit) => {
    sent.push((JSON.parse(String(init?.body)) as { title: string }).title);
    return new Response('ok');
  }) as typeof globalThis.fetch);
  const settle = () => Bun.sleep(20);
  try {
    const first = liveLab(config, {});
    try {
      first.record('proxmox', { hosts: [down('pve:qemu:101')] });
      first.record('beszel', { hosts: [down('beszel:media')] });
      await settle();
      expect(sent).toEqual(['media down']);
      // Proxmox drops guest 101: Beszel alone reports the outage, under its own id.
      first.record('proxmox', { hosts: [] });
      await settle();
    } finally {
      await first.watch.close();
    }
    sent.length = 0;

    // After a restart, guest 102 takes the address and matches the same Beszel system.
    const second = liveLab(config, {});
    try {
      second.record('beszel', { hosts: [down('beszel:media')] });
      await settle();
      second.record('proxmox', { hosts: [down('pve:qemu:102', 'media-new')] });
      await settle();
      expect(second.watch.read().findings.map(({ id }) => id)).toEqual(['pve:qemu:102:down']);
      expect(sent).toEqual(['media-new down']);
    } finally {
      await second.watch.close();
    }
  } finally {
    fetch.mockRestore();
    await rm(dir, { recursive: true });
  }
});

test('notifications: approvals always go; with a mute in force, a message with no known host is dropped', () => {
  const nas: Mute = { id: 'host:nas', hostId: 'nas' };
  const about = (extra: Partial<Subject>): Subject => ({ type: 'finding', hostKnown: true, ...extra });
  expect(suppressNotification(about({ type: 'approval', hostKnown: false }), [nas])).toBe(false);
  expect(suppressNotification(about({ findingId: 'nas:disk', hostId: 'nas' }), [nas])).toBe(true);
  expect(suppressNotification(about({ findingId: 'pve:disk', hostId: 'pve' }), [nas])).toBe(false);
  expect(suppressNotification(about({ type: 'resolved', findingId: 'nas:disk', hostKnown: false }), [nas])).toBe(true);
  // Held before v3: no finding id. Kept while nothing is muted, dropped once anything is.
  expect(suppressNotification(about({ hostKnown: false }), [])).toBe(false);
  expect(suppressNotification(about({ hostKnown: false }), [nas])).toBe(true);
});
