import { expect, test } from 'bun:test';
import type { HostDetail, ModemChannel, ModemView } from '@keepwatch/shared';
import type { Fetch } from '../src/collectors/http';
import { hitronUptime, type ModemConfig, modemCollector } from '../src/collectors/modem';
import { CollectorError } from '../src/collectors/types';
import { parseConfig } from '../src/config';
import { buildNetworkView } from '../src/network';
import { driftFindings } from '../src/rules-drift';
import { channelStatus, modemFindings } from '../src/rules-modem';
import { Keepwatch } from '../src/store/snapshot';
import recorded from './fixtures/hitron.json';

const pages: Record<string, unknown> = recorded;
const start = new Date('2026-12-14T07:20:23Z');
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
type Rows = Record<string, unknown>[];

function config(): ModemConfig {
  const { modem } = parseConfig(`
    collectors:
      modem:
        enabled: true
        url: http://192.0.2.1/
  `).collectors;
  if (!modem.enabled) throw new Error('Invalid fixture config');
  return modem;
}

/** Recorded-response Hitron double. `override` replaces a page (an Error means HTTP 500). */
function hitron(override: Record<string, unknown> = {}) {
  const calls: { method: string; path: string }[] = [];
  const fetcher: Fetch = async (target, options) => {
    expect(options?.redirect).toBe('error');
    const url = new URL(target);
    expect(url.hostname).toBe('192.0.2.1');
    const path = url.pathname.slice(1);
    calls.push({ method: options?.method ?? 'GET', path });
    const body = path in override ? override[path] : pages[path];
    if (body instanceof Error) return new Response('secret page body', { status: 500 });
    if (body === undefined) return new Response('not found', { status: 404 });
    return Response.json(body);
  };
  return { calls, fetcher };
}

const ctx = (now: Date) => ({ now, signal: new AbortController().signal, hosts: () => [], apps: () => [] });
const rows = (path: string) => structuredClone(pages[path]) as Rows;

test('config: hitron by default, 5 minute interval, unknown drivers refused', () => {
  expect(config()).toMatchObject({ kind: 'hitron', interval: 300, url: 'http://192.0.2.1/' });
  expect(parseConfig('').collectors.modem.enabled).toBe(false);
  expect(() => parseConfig('collectors: {modem: {enabled: true, kind: arris, url: "http://192.0.2.1"}}')).toThrow(
    'collectors.modem.kind',
  );
  expect(() => parseConfig('collectors: {modem: {enabled: true}}')).toThrow('collectors.modem.url');
});

test('hitron uptime', () => {
  expect(hitronUptime('25h:36m:51s')).toBe(25 * 3600 + 36 * 60 + 51);
  expect(hitronUptime('3 days 01h:02m:03s')).toBe(3 * 86400 + 3723);
  expect(hitronUptime('TODO')).toBeUndefined();
});

test('reads the recorded Hitron pages with GETs only', async () => {
  const { calls, fetcher } = hitron();
  const part = await modemCollector(config(), fetcher).run(ctx(start));
  expect(calls.every(({ method }) => method === 'GET')).toBe(true);
  expect(calls.map(({ path }) => path).sort()).toEqual(Object.keys(pages).sort());

  const host = part.hosts?.[0] as HostDetail;
  const modem = host.modem as ModemView;
  expect(host).toMatchObject({
    id: 'modem:192.0.2.1',
    name: 'modem',
    kind: 'modem',
    status: 'ok',
    ip: '192.0.2.1',
    model: 'Hitron CODA',
    os: '7.3.5.0.1b6',
    uptimeSeconds: 92211,
  });
  const count = (type: ModemChannel['type'], direction: ModemChannel['direction']) =>
    modem.channels.filter((c) => c.type === type && c.direction === direction).length;
  expect([count('sc-qam', 'down'), count('ofdm', 'down'), count('sc-qam', 'up'), count('ofdma', 'up')]).toEqual([
    32, 2, 4, 2,
  ]);
  expect(modem.channels.find((c) => c.id === 'down:5')).toEqual({
    id: 'down:5',
    direction: 'down',
    type: 'sc-qam',
    channel: '5',
    frequencyHz: 285_000_000,
    modulation: '256QAM',
    powerDbmv: 4.9,
    snrDb: 40.366,
    corrected: 0,
    uncorrected: 0,
    status: 'ok',
  });
  expect(modem.channels.find((c) => c.id === 'ofdm:0')).toMatchObject({
    frequencyHz: 443_600_000,
    modulation: 'OFDM 4K',
    powerDbmv: 5.900002,
    snrDb: 44,
    uncorrected: 181,
    locked: true,
    status: 'ok',
  });
  expect(modem.channels.find((c) => c.id === 'ofdma:0')).toMatchObject({ powerDbmv: 48.9036, status: 'ok' });
  expect(modem.provisioning).toHaveLength(8);
  expect(modem.provisioning.every((step) => step.ok)).toBe(true);
  expect(modem).toMatchObject({ driver: 'hitron', link: 'Up · 1000Mbps Full', lost: [] });
  expect(modem.uncorrectedPerMin).toBeUndefined();
  expect(part.warning).toBeUndefined();
  expect(part.items).toBe('34 down · 6 up channels');

  const metrics = new Map(part.metrics?.map((m) => [m.metric, m.value]));
  expect(metrics.get('uptime')).toBe(92211);
  expect(metrics.get('modemPowerMin')).toBe(4.4);
  expect(metrics.get('modemPowerMax')).toBe(6);
  expect(metrics.get('modemPower:up:1')).toBe(39.271);
  expect(metrics.get('modemSnr:down:1')).toBe(40.366);
  expect(metrics.has('modemUncorrected')).toBe(false);
  expect(modemFindings(part.hosts ?? [])).toEqual([]);
});

test('error rates, lost channels and counter resets across runs', async () => {
  const ds = rows('data/dsinfo.asp');
  const { fetcher } = hitron({ 'data/dsinfo.asp': ds });
  const collector = modemCollector(config(), fetcher);
  await collector.run(ctx(start));

  // 5 minutes later: 50 more uncorrectables on one channel, and channel 29 gone.
  (ds[0] as Record<string, unknown>).uncorrect = '50';
  (ds[0] as Record<string, unknown>).correcteds = '100';
  const index = ds.findIndex((row) => row.channelId === '29');
  const [gone] = ds.splice(index, 1);
  const second = (await collector.run(ctx(later(5)))).hosts?.[0] as HostDetail;
  expect(second.modem).toMatchObject({ uncorrectedPerMin: 10, correctedPerMin: 20, lost: ['down:29'] });
  expect(second).toMatchObject({ status: 'warn', reason: '1 channel lost' });

  // The channel is back; the modem restarted, so the counters went backwards: no rate.
  ds.splice(index, 0, gone as Record<string, unknown>);
  (ds[0] as Record<string, unknown>).uncorrect = '0';
  const third = (await collector.run(ctx(later(10)))).hosts?.[0] as HostDetail;
  expect(third.modem).toMatchObject({ lost: [] });
  expect(third.modem?.uncorrectedPerMin).toBeUndefined();
  expect(third.status).toBe('ok');

  // A channel missing for more than a day stops counting as lost.
  ds.splice(index, 1);
  const missing = (await collector.run(ctx(later(15)))).hosts?.[0] as HostDetail;
  expect(missing.modem?.lost).toEqual(['down:29']);
  const dayLater = (await collector.run(ctx(later(15 + 24 * 60 + 1)))).hosts?.[0] as HostDetail;
  expect(dayLater.modem?.lost).toEqual([]);
});

test('optional pages degrade to a warning; idle channels are skipped', async () => {
  const ofdm = rows('data/dsofdminfo.asp');
  ofdm[1] = { ...ofdm[1], Subcarr0freqFreq: ' 0', plclock: 'NO' };
  const us = rows('data/usinfo.asp');
  us[3] = { ...us[3], channelId: '0' };
  const { fetcher } = hitron({
    'data/getCMInit.asp': new Error(),
    'data/getLinkStatus.asp': new Error(),
    'data/dsofdminfo.asp': ofdm,
    'data/usinfo.asp': us,
  });
  const part = await modemCollector(config(), fetcher).run(ctx(start));
  const modem = part.hosts?.[0]?.modem as ModemView;
  expect(part.warning).toBe('Hitron provisioning, link unavailable');
  expect(modem.provisioning).toEqual([]);
  expect(modem.link).toBeUndefined();
  expect(modem.channels.filter((c) => c.type === 'ofdm')).toHaveLength(1);
  expect(modem.channels.filter((c) => c.direction === 'up' && c.type === 'sc-qam')).toHaveLength(3);
});

test('failures are safe collector errors', async () => {
  const broken = hitron({ 'data/dsinfo.asp': new Error() });
  const error = await modemCollector(config(), broken.fetcher)
    .run(ctx(start))
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CollectorError);
  expect((error as Error).message).toBe('Hitron returned HTTP 500');

  const empty = hitron({ 'data/dsinfo.asp': [], 'data/dsofdminfo.asp': [] });
  await expect(modemCollector(config(), empty.fetcher).run(ctx(start))).rejects.toThrow(
    'Hitron modem reported no downstream channels',
  );

  const garbage = hitron({ 'data/usinfo.asp': 'not json rows' });
  await expect(modemCollector(config(), garbage.fetcher).run(ctx(start))).rejects.toThrow(
    'Hitron returned unexpected data',
  );
});

test('a failed provisioning step makes the modem critical', async () => {
  const init = rows('data/getCMInit.asp');
  init[0] = { ...init[0], registration: 'Process', networkAccess: 'Denied' };
  const { fetcher } = hitron({ 'data/getCMInit.asp': init });
  const host = (await modemCollector(config(), fetcher).run(ctx(start))).hosts?.[0] as HostDetail;
  expect(host).toMatchObject({ status: 'crit', reason: 'Registration: Process' });
  expect(modemFindings([host])).toEqual([
    expect.objectContaining({
      id: 'modem:192.0.2.1:provisioning',
      severity: 'crit',
      title: 'Modem not provisioned',
      basedOn: ['modem', 'Registration: Process', 'Network access: Denied'],
    }),
  ]);
});

const ch = (patch: Partial<ModemChannel>): ModemChannel => {
  const base = {
    id: 'down:1',
    direction: 'down',
    type: 'sc-qam',
    channel: '1',
    modulation: '256QAM',
    ...patch,
  } as const;
  return { ...base, status: channelStatus(base) };
};

test('channel thresholds', () => {
  expect(ch({ powerDbmv: 7 }).status).toBe('ok');
  expect(ch({ powerDbmv: -7.1 }).status).toBe('warn');
  expect(ch({ powerDbmv: 10.5 }).status).toBe('crit');
  expect(ch({ powerDbmv: 0, snrDb: 32.9 }).status).toBe('warn');
  expect(ch({ powerDbmv: 0, snrDb: 32.9, modulation: '64QAM' }).status).toBe('ok');
  expect(ch({ type: 'ofdm', powerDbmv: 0, snrDb: 30, locked: false }).status).toBe('warn');
  expect(ch({ direction: 'up', powerDbmv: 51 }).status).toBe('ok');
  expect(ch({ direction: 'up', powerDbmv: 51.5 }).status).toBe('warn');
  expect(ch({ direction: 'up', type: 'ofdma', powerDbmv: 55 }).status).toBe('ok');
});

test('modem findings', () => {
  const modem: ModemView = {
    driver: 'hitron',
    channels: [
      ch({ id: 'down:1', channel: '1', powerDbmv: 8.2 }),
      ch({ id: 'down:2', channel: '2', powerDbmv: -11, snrDb: 31.5 }),
      ch({ id: 'ofdm:0', type: 'ofdm', channel: '0', powerDbmv: 1, locked: false }),
      ch({ id: 'up:3', direction: 'up', channel: '3', powerDbmv: 52.25 }),
    ],
    provisioning: [{ step: 'DHCP', value: 'Success', ok: true }],
    lost: ['down:9', 'ofdma:1'],
    uncorrectedPerMin: 0,
  };
  const host: HostDetail = { id: 'modem:192.0.2.1', name: 'modem', kind: 'modem', status: 'crit', modem };
  const series = (_id: string, metric: string) => ({
    stepSeconds: 60,
    values: metric === 'modemUncorrected' ? [null, 3, null, 1, null] : [],
  });
  const byId = Object.fromEntries(modemFindings([host], series).map((f) => [f.id.split(':').at(-1), f]));
  expect(Object.keys(byId).sort()).toEqual([
    'channels-lost',
    'down-power',
    'ofdm-unlocked',
    'snr',
    'uncorrected',
    'up-power',
  ]);
  expect(byId['down-power']).toMatchObject({
    severity: 'crit',
    title: 'Modem signal level off',
    basedOn: ['modem', 'Down 1 +8.2 dBmV', 'Down 2 -11.0 dBmV'],
    link: { page: 'host', id: host.id },
  });
  expect(byId.snr?.basedOn).toEqual(['modem', 'Down 2 SNR 31.5 dB']);
  expect(byId['up-power']?.basedOn).toEqual(['modem', 'Up 3 52.3 dBmV']);
  expect(byId['channels-lost']).toMatchObject({
    title: 'Modem lost 2 channels',
    basedOn: ['modem', 'Down 9', 'OFDMA 1'],
  });
  expect(byId.uncorrected).toMatchObject({
    severity: 'warn',
    basedOn: ['modem', '120 uncorrectable codewords an hour'],
  });

  // A quiet hour, and nothing from history yet, stay quiet.
  expect(
    modemFindings([host], () => ({ stepSeconds: 60, values: [0, 0.5] })).some((f) => f.id.endsWith('uncorrected')),
  ).toBe(false);
  expect(modemFindings([host]).some((f) => f.id.endsWith('uncorrected'))).toBe(false);
});

test('a modem restart is caught by the uptime-reset rule', () => {
  const host: HostDetail = { id: 'modem:192.0.2.1', name: 'modem', kind: 'modem', status: 'ok', uptimeSeconds: 600 };
  const findings = driftFindings({
    now: start,
    hosts: [host],
    series: () => ({ stepSeconds: 60, values: [90_000, 90_060, 300, 600] }),
  });
  expect(findings).toEqual([expect.objectContaining({ id: 'modem:192.0.2.1:restarted', title: 'modem restarted' })]);
});

test('the modem sits between the internet and the router on the map', () => {
  const hosts: HostDetail[] = [
    { id: 'router', name: 'gateway', kind: 'router', status: 'ok' },
    { id: 'modem:192.0.2.1', name: 'modem', kind: 'modem', status: 'ok' },
  ];
  const view = buildNetworkView({ hosts, services: [], parts: [], probe: { running: false } });
  expect(view.nodes.map((n) => n.id)).toEqual(['internet', 'modem:192.0.2.1', 'router']);
  expect(view.nodes[1]).toMatchObject({ kind: 'modem', lane: 0 });
});

test('registered with the other collectors', async () => {
  const watch = new Keepwatch(
    parseConfig('mode: live\ncollectors: {checks: {enabled: false}, modem: {enabled: true, url: "http://192.0.2.1"}}'),
    { memory: true },
  );
  try {
    expect(watch.read().collectors.find((c) => c.id === 'modem')).toMatchObject({
      name: 'Cable modem',
      status: 'warn',
      intervalSeconds: 300,
    });
  } finally {
    await watch.close();
  }
});
