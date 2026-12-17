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

  // The channel is back. One channel's counter went back (it was re-acquired): no rate from it, the rest still count.
  ds.splice(index, 0, gone as Record<string, unknown>);
  (ds[0] as Record<string, unknown>).uncorrect = '0';
  const third = (await collector.run(ctx(later(10)))).hosts?.[0] as HostDetail;
  expect(third.modem).toMatchObject({ lost: [], uncorrectedPerMin: 0 });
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
    'Hitron returned unexpected data: did the firmware change?',
  );
});

test('an OFDM page that fails for one run neither loses channels nor invents an error rate', async () => {
  const ds = rows('data/dsinfo.asp');
  const ofdm = rows('data/dsofdminfo.asp');
  const pages: Record<string, unknown> = { 'data/dsinfo.asp': ds, 'data/dsofdminfo.asp': ofdm };
  const { fetcher } = hitron(pages);
  const collector = modemCollector(config(), fetcher);
  const first = (await collector.run(ctx(start))).hosts?.[0] as HostDetail;
  expect(first.modem?.channels.filter((c) => c.type === 'ofdm')).toHaveLength(2);

  // OFDM answers HTTP 500: the OFDM channels are unknown, not lost, and only SC-QAM counters make a rate.
  pages['data/dsofdminfo.asp'] = new Error();
  const failing = await collector.run(ctx(later(5)));
  const second = failing.hosts?.[0] as HostDetail;
  expect(failing.warning).toBe('Hitron OFDM unavailable');
  expect(second.modem).toMatchObject({ lost: [], uncorrectedPerMin: 0, correctedPerMin: 0 });
  expect(second).toMatchObject({ status: 'ok', reason: undefined });
  expect(modemFindings([second])).toEqual([]);

  // Back, with no new errors anywhere: nothing lost and no errors, even though the totals jump by OFDM's counters.
  pages['data/dsofdminfo.asp'] = ofdm;
  const third = (await collector.run(ctx(later(10)))).hosts?.[0] as HostDetail;
  expect(third.modem).toMatchObject({ lost: [], uncorrectedPerMin: 0, correctedPerMin: 0 });
  expect(third.status).toBe('ok');

  // New OFDM errors after the gap are spread over the time since OFDM was last read (10 minutes).
  (ofdm[0] as Record<string, unknown>).uncorrect = '281';
  const fourth = (await collector.run(ctx(later(15)))).hosts?.[0] as HostDetail;
  expect(fourth.modem?.uncorrectedPerMin).toBe(20);
});

test('an OFDM page read without a channel does lose it', async () => {
  const ofdm = rows('data/dsofdminfo.asp');
  const pages: Record<string, unknown> = { 'data/dsofdminfo.asp': ofdm };
  const collector = modemCollector(config(), hitron(pages).fetcher);
  await collector.run(ctx(start));
  pages['data/dsofdminfo.asp'] = ofdm.slice(1);
  const host = (await collector.run(ctx(later(5)))).hosts?.[0] as HostDetail;
  expect(host.modem?.lost).toEqual(['ofdm:0']);
  expect(host).toMatchObject({ status: 'warn', reason: '1 channel lost' });
});

test('a modem restart gives no error rate', async () => {
  const ds = rows('data/dsinfo.asp');
  const system = rows('data/getSysInfo.asp');
  const collector = modemCollector(config(), hitron({ 'data/dsinfo.asp': ds, 'data/getSysInfo.asp': system }).fetcher);
  await collector.run(ctx(start));
  // Uptime went back. Counters on some channels happen to be higher than before: still no rate.
  (system[0] as Record<string, unknown>).systemUptime = '0h:04m:00s';
  for (const row of ds) row.uncorrect = '500';
  const restarted = (await collector.run(ctx(later(5)))).hosts?.[0] as HostDetail;
  expect(restarted.modem?.uncorrectedPerMin).toBeUndefined();
  expect(restarted.modem?.correctedPerMin).toBeUndefined();
  // The next run compares with the readings after the restart.
  (system[0] as Record<string, unknown>).systemUptime = '0h:09m:00s';
  const next = (await collector.run(ctx(later(10)))).hosts?.[0] as HostDetail;
  expect(next.modem?.uncorrectedPerMin).toBe(0);
});

test('numbers as JSON numbers or strings; malformed pages fail or degrade', async () => {
  const ds = rows('data/dsinfo.asp').map((row) => ({
    ...row,
    channelId: Number(row.channelId),
    frequency: Number(row.frequency),
    signalStrength: Number(row.signalStrength),
    uncorrect: Number(row.uncorrect),
  }));
  const numeric = await modemCollector(config(), hitron({ 'data/dsinfo.asp': ds }).fetcher).run(ctx(start));
  expect(numeric.hosts?.[0]?.modem?.channels.find((c) => c.id === 'down:5')).toMatchObject({
    channel: '5',
    frequencyHz: 285_000_000,
    powerDbmv: 4.9,
    uncorrected: 0,
  });

  // A required page in the wrong shape (here, a login error) fails the run; the last good data stays.
  const login = modemCollector(config(), hitron({ 'data/usinfo.asp': { error: 'login' } }).fetcher);
  await expect(login.run(ctx(start))).rejects.toThrow(/^Hitron returned unexpected data: did the firmware change\?$/);
  const noChannel = rows('data/dsinfo.asp').map(({ channelId: _, ...row }) => row);
  await expect(
    modemCollector(config(), hitron({ 'data/dsinfo.asp': noChannel }).fetcher).run(ctx(start)),
  ).rejects.toThrow('Hitron returned unexpected data');

  // An optional page in the wrong shape is unavailable, like one that failed.
  const part = await modemCollector(
    config(),
    hitron({ 'data/dsofdminfo.asp': { error: 'login' }, 'data/getCMInit.asp': [] }).fetcher,
  ).run(ctx(start));
  expect(part.warning).toBe('Hitron OFDM, provisioning unavailable');
  expect(part.hosts?.[0]?.modem?.channels.some((c) => c.type === 'ofdm')).toBe(false);
});

test('the warning lists missing pages in a fixed order, whatever fails first', async () => {
  const { fetcher } = hitron({ 'data/system_model.asp': new Error(), 'data/getLinkStatus.asp': new Error() });
  const slowModel: Fetch = async (url, init) => {
    if (url.endsWith('system_model.asp')) await Bun.sleep(30);
    return fetcher(url, init);
  };
  const part = await modemCollector(config(), slowModel).run(ctx(start));
  expect(part.warning).toBe('Hitron model, link unavailable');
});

test('a huge page is refused', async () => {
  const big = [{ ...rows('data/getLinkStatus.asp')[0], pad: 'x'.repeat(1_100_000) }];
  await expect(
    modemCollector(config(), hitron({ 'data/getSysInfo.asp': big }).fetcher).run(ctx(start)),
  ).rejects.toThrow(/^Hitron sent too much data$/);
});

test('modem text never reaches reasons, findings or the host view unchecked', async () => {
  const secret = 'http://192.0.2.1/login?token=hunter2';
  const ds = rows('data/dsinfo.asp');
  ds.push({ ...ds[0], channelId: secret });
  (ds[1] as Record<string, unknown>).signalStrength = '12.5';
  const us = rows('data/usinfo.asp');
  (us[0] as Record<string, unknown>).modtype = secret;
  const ofdm = rows('data/dsofdminfo.asp');
  (ofdm[0] as Record<string, unknown>).ffttype = secret;
  const init = rows('data/getCMInit.asp');
  init[0] = { ...init[0], registration: secret, networkAccess: 'Denied' };
  const system = rows('data/getSysInfo.asp');
  (system[0] as Record<string, unknown>).swVersion = secret;
  const link = [{ LinkStatus: secret, LinkSpeed: secret, LinkDuplex: 'Full' }];
  const collector = modemCollector(
    config(),
    hitron({
      'data/dsinfo.asp': ds,
      'data/usinfo.asp': us,
      'data/dsofdminfo.asp': ofdm,
      'data/getCMInit.asp': init,
      'data/getSysInfo.asp': system,
      'data/getLinkStatus.asp': link,
      'data/system_model.asp': { modelName: secret },
    }).fetcher,
  );
  const part = await collector.run(ctx(start));
  const host = part.hosts?.[0] as HostDetail;
  expect(host.reason).toBe('Registration: Unknown');
  expect(host.modem?.provisioning.find((step) => step.step === 'Registration')).toEqual({
    step: 'Registration',
    value: 'Unknown',
    ok: false,
  });
  const findings = modemFindings([host]);
  expect(findings.map((f) => f.id.split(':').at(-1))).toEqual(['provisioning', 'down-power']);
  for (const text of [JSON.stringify(part), JSON.stringify(findings)]) {
    expect(text).not.toContain('token');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('login');
  }
  expect(host).toMatchObject({ model: 'Hitron', os: undefined });
  expect(host.modem?.link).toBeUndefined();
});

/** Keeps a collector's metrics and reads them back the way history does: one value a minute, the last hour. */
function memoryHistory() {
  const stored = new Map<string, Map<number, number>>();
  return {
    add(metrics: { hostId: string; metric: string; ts: number; value: number }[] = []) {
      for (const m of metrics) {
        const key = `${m.hostId}|${m.metric}`;
        const byTs = stored.get(key) ?? new Map<number, number>();
        byTs.set(Math.floor(m.ts / 60) * 60, m.value);
        stored.set(key, byTs);
      }
    },
    reader(now: Date) {
      return (id: string, metric: string, step: number, count: number) => {
        const end = Math.floor(now.getTime() / 1000 / step) * step;
        const first = end - (count - 1) * step;
        const values = Array.from(
          { length: count },
          (_, i) => stored.get(`${id}|${metric}`)?.get(first + i * step) ?? null,
        );
        return { stepSeconds: step as 60, values };
      };
    },
  };
}

test('errors after a gap in OFDM readings count for the whole gap in the hourly rule', async () => {
  const ofdm = rows('data/dsofdminfo.asp');
  const pages: Record<string, unknown> = { 'data/dsofdminfo.asp': ofdm };
  const collector = modemCollector(config(), hitron(pages).fetcher);
  const history = memoryHistory();
  history.add((await collector.run(ctx(start))).metrics);

  // Eleven 5-minute runs without OFDM, then OFDM is back with 120 new uncorrectables, an hour after its last read.
  pages['data/dsofdminfo.asp'] = new Error();
  for (let i = 1; i <= 11; i++) history.add((await collector.run(ctx(later(i * 5)))).metrics);
  pages['data/dsofdminfo.asp'] = ofdm;
  (ofdm[0] as Record<string, unknown>).uncorrect = String(181 + 120);
  const back = await collector.run(ctx(later(60)));
  history.add(back.metrics);
  const host = back.hosts?.[0] as HostDetail;
  expect(host.modem?.uncorrectedPerMin).toBe(2);
  // Averaging the run rates (0 eleven times, then 2) would give 0.17 a minute and no finding.
  const rates = history
    .reader(later(60))('modem:192.0.2.1', 'modemUncorrected', 60, 60)
    .values.filter((v): v is number => v !== null);
  expect(rates).toHaveLength(12);
  expect(rates.reduce((a, b) => a + b, 0) / rates.length).toBeCloseTo(0.17, 2);
  expect(modemFindings([host], history.reader(later(60))).find((f) => f.id.endsWith(':uncorrected'))).toMatchObject({
    severity: 'warn',
    title: 'Modem errors rising',
    basedOn: ['modem', '120 uncorrectable codewords an hour'],
  });

  // A burst of 30 in one 5-minute run in an otherwise quiet hour stays below 1 a minute.
  const burst = rows('data/dsofdminfo.asp');
  const steady = modemCollector(config(), hitron({ 'data/dsofdminfo.asp': burst }).fetcher);
  const quiet = memoryHistory();
  let latest: HostDetail | undefined;
  for (let i = 0; i <= 12; i++) {
    if (i === 6) (burst[0] as Record<string, unknown>).uncorrect = String(181 + 30);
    const run = await steady.run(ctx(later(i * 5)));
    quiet.add(run.metrics);
    latest = run.hosts?.[0] as HostDetail;
  }
  expect(
    modemFindings([latest as HostDetail], quiet.reader(later(60))).some((f) => f.id.endsWith(':uncorrected')),
  ).toBe(false);
});

const failing =
  (error: unknown): Fetch =>
  async () => {
    throw error;
  };
const fetchError = (code: string) =>
  Object.assign(new TypeError(`${code}: http://192.0.2.1/data/getSysInfo.asp secret`), { code });
const failure = (fetcher: Fetch) =>
  modemCollector(config(), fetcher)
    .run(ctx(start))
    .then(
      () => 'no error',
      (e: unknown) => (e instanceof CollectorError ? e.message : 'not a CollectorError'),
    );

test('request failures say what happened, without the url or the client message', async () => {
  const cases: [unknown, string][] = [
    [fetchError('ECONNREFUSED'), 'Hitron refused the connection: is its status page turned off?'],
    // Bun 1.3 reports a closed port, a DNS miss and TLS to plain HTTP all as ConnectionRefused.
    [
      Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' }),
      'Hitron could not connect: check the url',
    ],
    [fetchError('ECONNRESET'), 'Hitron closed the connection'],
    [new DOMException('The operation timed out.', 'TimeoutError'), 'Hitron timed out'],
    [fetchError('ETIMEDOUT'), 'Hitron timed out'],
    [fetchError('EHOSTUNREACH'), 'Hitron is unreachable'],
    [fetchError('ENOTFOUND'), 'Hitron host name not found: check the url'],
    [fetchError('UnexpectedRedirect'), 'Hitron answered with a redirect: does it need a login?'],
    [new DOMException('The operation was aborted.', 'AbortError'), 'Hitron request was cancelled'],
    [new Error('anything else'), 'Hitron request failed'],
  ];
  for (const [error, message] of cases) expect(await failure(failing(error))).toBe(message);
});

test('a page that is not the expected JSON is unexpected data', async () => {
  const html: Fetch = async () => new Response('<html>Login</html>', { headers: { 'content-type': 'text/html' } });
  expect(await failure(html)).toBe('Hitron returned unexpected data: did the firmware change?');
  const status: Fetch = async () => new Response('secret page body', { status: 403 });
  expect(await failure(status)).toBe('Hitron returned HTTP 403');
});

test('a failed provisioning step makes the modem critical', async () => {
  const init = rows('data/getCMInit.asp');
  init[0] = { ...init[0], registration: 'Process', networkAccess: 'Denied' };
  const { fetcher } = hitron({ 'data/getCMInit.asp': init });
  const host = (await modemCollector(config(), fetcher).run(ctx(start))).hosts?.[0] as HostDetail;
  expect(host).toMatchObject({ status: 'crit', reason: 'Registration: In progress' });
  expect(modemFindings([host])).toEqual([
    expect.objectContaining({
      id: 'modem:192.0.2.1:provisioning',
      severity: 'crit',
      title: 'Modem not provisioned',
      basedOn: ['modem', 'Registration: In progress', 'Network access: Denied'],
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
  // 60 new SC-QAM errors over 30 minutes and 60 OFDM errors over 60 minutes: 2 + 1 a minute.
  const history: Record<string, (number | null)[]> = {
    'modemUncorrectedCount:down': [null, 45, null, 15, null],
    'modemUncorrectedMinutes:down': [null, 15, null, 15, null],
    'modemUncorrectedCount:ofdm': [null, null, null, null, 60],
    'modemUncorrectedMinutes:ofdm': [null, null, null, null, 60],
  };
  const series = (_id: string, metric: string) => ({ stepSeconds: 60, values: history[metric] ?? [] });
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
    basedOn: ['modem', '180 uncorrectable codewords an hour'],
  });

  // A quiet hour, and nothing from history yet, stay quiet.
  const quiet = (_id: string, metric: string) => ({
    stepSeconds: 60,
    values: metric.startsWith('modemUncorrectedCount') ? [0, 2] : [5, 5],
  });
  expect(modemFindings([host], quiet).some((f) => f.id.endsWith('uncorrected'))).toBe(false);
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

test('confirmed losses stay through unreadable runs; a long unreadable page warns', async () => {
  const ofdm = rows('data/dsofdminfo.asp');
  const pages: Record<string, unknown> = { 'data/dsofdminfo.asp': ofdm };
  const collector = modemCollector(config(), hitron(pages).fetcher);
  const host = async (minutes: number) => (await collector.run(ctx(later(minutes)))).hosts?.[0] as HostDetail;
  await host(0);

  // A readable OFDM page without channels confirms both lost.
  pages['data/dsofdminfo.asp'] = [];
  expect((await host(5)).modem?.lost).toEqual(['ofdm:0', 'ofdm:1']);

  // Then the page fails: the losses stand, and so do the warning and the finding.
  pages['data/dsofdminfo.asp'] = new Error();
  const failing = await host(10);
  expect(failing).toMatchObject({ status: 'warn', reason: '2 channels lost' });
  expect(failing.modem?.lost).toEqual(['ofdm:0', 'ofdm:1']);
  expect(modemFindings([failing]).map((f) => f.title)).toEqual(['Modem lost 2 channels']);

  // An hour of an unreadable page is itself a warning, once the losses have expired too.
  const hourOut = await host(10 + 60);
  expect(hourOut.modem?.lost).toEqual(['ofdm:0', 'ofdm:1']);
  const dayOut = await host(5 + 24 * 60 + 1);
  expect(dayOut.modem?.lost).toEqual([]);
  expect(dayOut).toMatchObject({ status: 'warn', reason: 'OFDM page unreadable' });

  // Readable again with the channels back: healthy.
  pages['data/dsofdminfo.asp'] = ofdm;
  expect(await host(5 + 24 * 60 + 6)).toMatchObject({ status: 'ok', reason: undefined });
});

test('a page unreadable for under an hour does not change health', async () => {
  const pages: Record<string, unknown> = { 'data/usofdminfo.asp': new Error() };
  const collector = modemCollector(config(), hitron(pages).fetcher);
  const host = async (minutes: number) => (await collector.run(ctx(later(minutes)))).hosts?.[0] as HostDetail;
  expect(await host(0)).toMatchObject({ status: 'ok', reason: undefined });
  expect(await host(55)).toMatchObject({ status: 'ok', reason: undefined });
  expect(await host(60)).toMatchObject({ status: 'warn', reason: 'OFDMA page unreadable' });
  pages['data/usofdminfo.asp'] = rows('data/usofdminfo.asp');
  expect(await host(65)).toMatchObject({ status: 'ok', reason: undefined });
});

test('channels of a page unreadable for over a day are confirmed lost when it is read without them', async () => {
  const ofdm = rows('data/dsofdminfo.asp');
  const pages: Record<string, unknown> = { 'data/dsofdminfo.asp': ofdm };
  const collector = modemCollector(config(), hitron(pages).fetcher);
  const host = async (minutes: number) => (await collector.run(ctx(later(minutes)))).hosts?.[0] as HostDetail;
  await host(0);
  pages['data/dsofdminfo.asp'] = new Error();
  expect((await host(2 * 24 * 60)).modem?.lost).toEqual([]);

  // Two days later the page reads again, with one receiver idle (every field there, no frequency): that channel is
  // lost, not silently forgotten. Its counters are too old for a rate, so only SC-QAM makes one.
  const idle = { ...ofdm[1], Subcarr0freqFreq: '0', plclock: 'NO', ncplock: 'NO', mdc1lock: 'NO', uncorrect: '99999' };
  pages['data/dsofdminfo.asp'] = [{ ...ofdm[0], uncorrect: '99999' }, idle];
  const back = await host(2 * 24 * 60 + 5);
  expect(back.modem).toMatchObject({ lost: ['ofdm:1'], uncorrectedPerMin: 0 });
  expect(back).toMatchObject({ status: 'warn', reason: '1 channel lost' });
});

test('a counter that went back, such as a 32-bit wrap, is a reset: one interval lost on that channel', async () => {
  const ds = rows('data/dsinfo.asp');
  const row = ds[0] as Record<string, unknown>;
  row.uncorrect = String(2 ** 32 - 10);
  const collector = modemCollector(config(), hitron({ 'data/dsinfo.asp': ds }).fetcher);
  await collector.run(ctx(start));
  // Wrapped to 15 (25 real errors): that channel gives nothing this time; no huge or negative rate.
  row.uncorrect = '15';
  const wrapped = (await collector.run(ctx(later(5)))).hosts?.[0] as HostDetail;
  expect(wrapped.modem?.uncorrectedPerMin).toBe(0);
  // The next interval counts from the new value.
  row.uncorrect = '65';
  const next = (await collector.run(ctx(later(10)))).hosts?.[0] as HostDetail;
  expect(next.modem?.uncorrectedPerMin).toBe(10);
});

test('pages that are arrays of the wrong rows are not read as the modem', async () => {
  const run = (page: string, body: unknown) =>
    modemCollector(config(), hitron({ [page]: body }).fetcher)
      .run(ctx(start))
      .then(
        (part) => part,
        (e: unknown) => (e instanceof Error ? e.message : 'not an Error'),
      );
  const unexpected = 'Hitron returned unexpected data: did the firmware change?';
  const login = [{ error: 'login' }];

  // Required pages fail the run.
  expect(await run('data/getSysInfo.asp', login)).toBe(unexpected);
  expect(await run('data/getSysInfo.asp', [])).toBe(unexpected);
  expect(await run('data/dsinfo.asp', [{ channelId: '1', frequency: '261000000' }])).toBe(unexpected);
  expect(await run('data/usinfo.asp', [{ channelId: '1', frequency: '8200000' }])).toBe(unexpected);

  // Optional pages are unavailable, never a page without channels (which would lose them) or made-up values.
  const cases: [string, unknown, string][] = [
    ['data/dsofdminfo.asp', [{ receive: '0' }], 'OFDM'],
    ['data/dsofdminfo.asp', login, 'OFDM'],
    ['data/usofdminfo.asp', [{ uschindex: '0' }], 'OFDMA'],
    ['data/getCMInit.asp', login, 'provisioning'],
    ['data/getLinkStatus.asp', login, 'link'],
    ['data/system_model.asp', { error: 'login' }, 'model'],
  ];
  for (const [page, body, name] of cases) {
    const part = await run(page, body);
    if (typeof part === 'string') throw new Error(`${page}: ${part}`);
    expect(part.warning).toBe(`Hitron ${name} unavailable`);
    const modem = part.hosts?.[0]?.modem as ModemView;
    expect(modem.lost).toEqual([]);
    if (name === 'provisioning') expect(modem.provisioning).toEqual([]);
    if (name === 'OFDM') expect(modem.channels.some((c) => c.type === 'ofdm')).toBe(false);
  }

  // An OFDM page of incomplete rows after a good read loses nothing; idle rows with every field still read.
  const ofdm = rows('data/dsofdminfo.asp');
  const pages: Record<string, unknown> = { 'data/dsofdminfo.asp': ofdm };
  const collector = modemCollector(config(), hitron(pages).fetcher);
  await collector.run(ctx(start));
  pages['data/dsofdminfo.asp'] = [{ receive: '0' }, { receive: '1' }];
  const incomplete = (await collector.run(ctx(later(5)))).hosts?.[0] as HostDetail;
  expect(incomplete).toMatchObject({ status: 'ok', modem: { lost: [] } });
});
