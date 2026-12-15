/**
 * Cable modem collector. Read-only: GETs the modem's status pages, never its forms, reboot or reset endpoints.
 * A driver per modem family turns those pages into a `ModemReading`; the collector adds channel health, error rates,
 * lost channels and history. Only Hitron (CODA series) for now; other drivers plug into `drivers`.
 */
import { isIP } from 'node:net';
import type { HostDetail, ModemChannel, ModemView, Status } from '@keepwatch/shared';
import { z } from 'zod';
import type { Config } from '../config';
import { channelLabel, channelStatus } from '../rules-modem';
import type { MetricSample } from '../store/db';
import { DAY, epoch } from '../time';
import { type Fetch, num, obj, type RecordData, records, sourceJson, str } from './http';
import { hostMetrics } from './metrics';
import { type Collector, CollectorError } from './types';

export type ModemConfig = Extract<Config['collectors']['modem'], { enabled: true }>;

/** What a driver reads from one modem. Counters are since the modem started. */
export interface ModemReading {
  model?: string;
  software?: string;
  uptimeSeconds?: number;
  channels: Omit<ModemChannel, 'status'>[];
  provisioning: ModemView['provisioning'];
  link?: string;
  /** Optional pages that could not be read. */
  missing: string[];
}

/** Reads one page as JSON (GET, bounded, redirects refused). */
type Get = (path: string) => Promise<unknown>;
type Driver = (get: Get) => Promise<ModemReading>;

/* ------------------------------------------------------------------- hitron */

/** Hitron `modulation` codes, as the modem's own status page maps them. */
const QAM: Record<string, string> = {
  '0': '16QAM',
  '1': '64QAM',
  '2': '256QAM',
  '3': '1024QAM',
  '4': '32QAM',
  '5': '128QAM',
  '6': 'QPSK',
};

/** Provisioning fields of `getCMInit.asp`, in order, with the value that means it worked. */
const STEPS: [key: string, label: string, ok: RegExp][] = [
  ['hwInit', 'Hardware', /^success$/i],
  ['findDownstream', 'Downstream', /^success$/i],
  ['ranging', 'Ranging', /^success$/i],
  ['dhcp', 'DHCP', /^success$/i],
  ['timeOfday', 'Time of day', /^success$/i],
  ['downloadCfg', 'Config file', /^success$/i],
  ['registration', 'Registration', /^success$/i],
  ['networkAccess', 'Network access', /^permitted$/i],
];

/** "25h:36m:51s", optionally with a day count in front ("3 days 01h:02m:03s"). */
export function hitronUptime(value: unknown): number | undefined {
  const match = /^(?:(\d+)\s*days?\s*)?(\d+)h:(\d+)m:(\d+)s$/i.exec(str(value)?.trim() ?? '');
  if (!match) return;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (days ?? 0) * DAY + (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
}

const trimmed = (value: unknown) => str(value)?.trim() || undefined;
const number = (value: unknown) => num(trimmed(value));
const yes = (value: unknown) => trimmed(value)?.toUpperCase() === 'YES';

export function hitronChannels(pages: {
  ds?: RecordData[];
  ofdm?: RecordData[];
  us?: RecordData[];
  ofdma?: RecordData[];
}): ModemReading['channels'] {
  const channels: ModemReading['channels'] = [];
  for (const row of pages.ds ?? []) {
    const channel = trimmed(row.channelId);
    const frequencyHz = number(row.frequency);
    if (!channel || channel === '0' || !frequencyHz) continue;
    channels.push({
      id: `down:${channel}`,
      direction: 'down',
      type: 'sc-qam',
      channel,
      frequencyHz,
      modulation: QAM[trimmed(row.modulation) ?? ''],
      powerDbmv: number(row.signalStrength),
      snrDb: number(row.snr),
      corrected: number(row.correcteds),
      uncorrected: number(row.uncorrect),
    });
  }
  for (const row of pages.ofdm ?? []) {
    const channel = trimmed(row.receive);
    const frequencyHz = number(row.Subcarr0freqFreq);
    // An idle OFDM receiver reports no frequency.
    if (!channel || !frequencyHz) continue;
    channels.push({
      id: `ofdm:${channel}`,
      direction: 'down',
      type: 'ofdm',
      channel,
      frequencyHz,
      modulation: trimmed(row.ffttype) ? `OFDM ${trimmed(row.ffttype)}` : 'OFDM',
      powerDbmv: number(row.plcpower),
      snrDb: number(row.SNR),
      corrected: number(row.correcteds),
      uncorrected: number(row.uncorrect),
      locked: yes(row.plclock) && yes(row.ncplock) && yes(row.mdc1lock),
    });
  }
  for (const row of pages.us ?? []) {
    const channel = trimmed(row.channelId);
    const frequencyHz = number(row.frequency);
    // The modem's own page shows channel 0 as "---" (not in use).
    if (!channel || channel === '0' || !frequencyHz) continue;
    channels.push({
      id: `up:${channel}`,
      direction: 'up',
      type: 'sc-qam',
      channel,
      frequencyHz,
      modulation: trimmed(row.modtype),
      powerDbmv: number(row.signalStrength),
    });
  }
  for (const row of pages.ofdma ?? []) {
    const channel = trimmed(row.uschindex);
    const frequencyHz = number(row.frequency);
    if (!channel || !frequencyHz || trimmed(row.state)?.toUpperCase() !== 'OPERATE') continue;
    channels.push({
      id: `ofdma:${channel}`,
      direction: 'up',
      type: 'ofdma',
      channel,
      frequencyHz,
      modulation: trimmed(row.fftVal) ? `OFDMA ${trimmed(row.fftVal)}` : 'OFDMA',
      powerDbmv: number(row.repPower),
    });
  }
  return channels;
}

export function hitronProvisioning(row: RecordData): ModemView['provisioning'] {
  return STEPS.flatMap(([key, step, ok]) => {
    const value = trimmed(row[key]);
    return value ? [{ step, value, ok: ok.test(value) }] : [];
  });
}

const page = z.array(z.unknown());

const hitron: Driver = async (get) => {
  const missing: string[] = [];
  const optional = (path: string, part: string) =>
    get(path).catch(() => {
      missing.push(part);
      return undefined;
    });
  const rows = (value: unknown) => records.safeParse(value).data;
  const first = (value: unknown) => obj(rows(value)?.[0]);
  const [system, ds, us, model, ofdm, ofdma, init, link] = await Promise.all([
    get('data/getSysInfo.asp'),
    get('data/dsinfo.asp'),
    get('data/usinfo.asp'),
    optional('data/system_model.asp', 'model'),
    optional('data/dsofdminfo.asp', 'OFDM'),
    optional('data/usofdminfo.asp', 'OFDMA'),
    optional('data/getCMInit.asp', 'provisioning'),
    optional('data/getLinkStatus.asp', 'link'),
  ]);
  const sys = first(system);
  const port = first(link);
  const family = trimmed(obj(model).modelName);
  return {
    model: family ? `Hitron ${family}` : 'Hitron',
    software: trimmed(sys.swVersion),
    uptimeSeconds: hitronUptime(sys.systemUptime),
    channels: hitronChannels({ ds: rows(ds), us: rows(us), ofdm: rows(ofdm), ofdma: rows(ofdma) }),
    provisioning: init === undefined ? [] : hitronProvisioning(first(init)),
    link: trimmed(port.LinkStatus)
      ? [trimmed(port.LinkStatus), [trimmed(port.LinkSpeed), trimmed(port.LinkDuplex)].filter(Boolean).join(' ')]
          .filter(Boolean)
          .join(' · ')
      : undefined,
    missing,
  };
};

const drivers: Record<ModemConfig['kind'], { name: string; read: Driver; schema: z.ZodType<unknown> }> = {
  hitron: { name: 'Hitron', read: hitron, schema: z.union([page, z.record(z.string(), z.unknown())]) },
};

/* ---------------------------------------------------------------- collector */

const rank: Status[] = ['ok', 'unknown', 'warn', 'crit', 'down'];
const worst = (...statuses: Status[]) =>
  statuses.reduce<Status>((a, b) => (rank.indexOf(b) > rank.indexOf(a) ? b : a), 'ok');

/** How long a channel that disappears counts as lost. */
const LOST_FOR = DAY;

const sum = (values: (number | undefined)[]) =>
  values.some((v) => v !== undefined) ? values.reduce<number>((total, v) => total + (v ?? 0), 0) : undefined;
const round = (value: number, digits = 1) => Number(value.toFixed(digits));

export function modemCollector(config: ModemConfig, fetcher: Fetch = fetch): Collector {
  const base = config.url.replace(/\/+$/, '');
  const driver = drivers[config.kind];
  /** Last time each channel was seen (epoch seconds). */
  const seen = new Map<string, number>();
  let previous: { at: number; corrected?: number; uncorrected?: number } | undefined;

  return {
    id: 'modem',
    name: 'Cable modem',
    kind: 'modem',
    intervalSeconds: config.interval,
    async run(ctx) {
      const get: Get = (path) => sourceJson(driver.name, fetcher, `${base}/${path}`, driver.schema, ctx.signal);
      const reading = await driver.read(get);
      const down = reading.channels.filter((c) => c.direction === 'down');
      if (!down.length) throw new CollectorError(`${driver.name} modem reported no downstream channels`);

      const now = epoch(ctx.now);
      const channels: ModemChannel[] = reading.channels.map((c) => ({ ...c, status: channelStatus(c) }));
      for (const c of channels) seen.set(c.id, now);
      const lost: string[] = [];
      for (const [id, at] of seen) {
        if (now - at > LOST_FOR) seen.delete(id);
        else if (at < now) lost.push(id);
      }

      // Error rates since the previous run; counters that go backwards (restart, reset) give no rate.
      const corrected = sum(down.map((c) => c.corrected));
      const uncorrected = sum(down.map((c) => c.uncorrected));
      const minutes = previous ? (now - previous.at) / 60 : 0;
      const rate = (current?: number, before?: number) =>
        minutes > 0 && current !== undefined && before !== undefined && current >= before
          ? round((current - before) / minutes, 2)
          : undefined;
      const correctedPerMin = rate(corrected, previous?.corrected);
      const uncorrectedPerMin = rate(uncorrected, previous?.uncorrected);
      previous = { at: now, corrected, uncorrected };

      const failed = reading.provisioning.filter((step) => !step.ok);
      const bad = channels.filter((c) => c.status !== 'ok');
      const status = worst(
        ...channels.map((c) => c.status),
        failed.length ? 'crit' : 'ok',
        lost.length ? 'warn' : 'ok',
      );
      const address = new URL(base).hostname.replace(/^\[|\]$/g, '');
      const hostId = `modem:${address}`;
      const host: HostDetail = {
        id: hostId,
        name: 'modem',
        kind: 'modem',
        status,
        reason: failed[0]
          ? `${failed[0].step}: ${failed[0].value}`
          : lost.length
            ? `${lost.length} ${lost.length === 1 ? 'channel' : 'channels'} lost`
            : bad[0]
              ? `${channelLabel(bad[0])} signal ${bad[0].status === 'crit' ? 'bad' : 'weak'}`
              : undefined,
        ip: isIP(address) ? address : undefined,
        model: reading.model,
        os: reading.software,
        uptimeSeconds: reading.uptimeSeconds,
        modem: {
          driver: config.kind,
          channels,
          provisioning: reading.provisioning,
          link: reading.link,
          lost,
          correctedPerMin,
          uncorrectedPerMin,
        },
      };

      const scqam = down.filter((c) => c.type === 'sc-qam');
      const powers = down.flatMap((c) => (c.powerDbmv === undefined ? [] : [c.powerDbmv]));
      const snrs = scqam.flatMap((c) => (c.snrDb === undefined ? [] : [c.snrDb]));
      const values: Record<string, number | undefined> = {
        modemPowerMin: powers.length ? Math.min(...powers) : undefined,
        modemPowerMax: powers.length ? Math.max(...powers) : undefined,
        modemSnrMin: snrs.length ? Math.min(...snrs) : undefined,
        modemCorrected: correctedPerMin,
        modemUncorrected: uncorrectedPerMin,
        ...Object.fromEntries(
          channels.flatMap((c) => [
            [`modemPower:${c.id}`, c.powerDbmv],
            [`modemSnr:${c.id}`, c.snrDb],
          ]),
        ),
      };
      const metrics: MetricSample[] = [
        ...hostMetrics(host, now),
        ...Object.entries(values).flatMap(([metric, value]) =>
          value === undefined ? [] : [{ hostId, metric, ts: now, value }],
        ),
      ];

      const ups = channels.length - down.length;
      return {
        hosts: [host],
        metrics,
        warning: reading.missing.length ? `${driver.name} ${reading.missing.join(', ')} unavailable` : undefined,
        items: `${down.length} down · ${ups} up channels`,
      };
    },
  };
}
