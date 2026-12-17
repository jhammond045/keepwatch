/**
 * Cable modem collector. Read-only: GETs the modem's status pages, never its forms, reboot or reset endpoints.
 * A driver per modem family turns those pages into a `ModemReading`; the collector adds channel health, error rates,
 * lost channels and history. Only Hitron (CODA series) for now; other drivers plug into `drivers`.
 */
import { isIP } from 'node:net';
import type { HostDetail, ModemChannel, ModemView, Status } from '@keepwatch/shared';
import { z } from 'zod';
import type { Config } from '../config';
import { channelLabel, channelStatus, ERROR_FAMILIES, errorMetrics } from '../rules-modem';
import type { MetricSample } from '../store/db';
import { DAY, epoch, HOUR } from '../time';
import {
  type Fetch,
  num,
  obj,
  type RecordData,
  type RequestFailure,
  records,
  SourceRequestError,
  sourceJson,
  str,
} from './http';
import { hostMetrics } from './metrics';
import { type Collector, CollectorError } from './types';

export type ModemConfig = Extract<Config['collectors']['modem'], { enabled: true }>;

/** Channel families; a channel's id is `<family>:<channel>`. */
export type ChannelFamily = 'down' | 'ofdm' | 'up' | 'ofdma';
const FAMILIES: ChannelFamily[] = ['down', 'ofdm', 'up', 'ofdma'];
const FAMILY_LABELS: Record<ChannelFamily, string> = {
  down: 'Downstream',
  ofdm: 'OFDM',
  up: 'Upstream',
  ofdma: 'OFDMA',
};
const familyOf = (id: string) => id.slice(0, id.indexOf(':')) as ChannelFamily;

/** What a driver reads from one modem. Counters are since the modem started. */
export interface ModemReading {
  model?: string;
  software?: string;
  uptimeSeconds?: number;
  channels: Omit<ModemChannel, 'status'>[];
  provisioning: ModemView['provisioning'];
  link?: string;
  /** Channel families whose page could not be read: their channels are unknown this time, not gone. */
  unavailable: ChannelFamily[];
  /** Optional pages that could not be read, in the driver's order. */
  missing: string[];
}

/** Reads one page as JSON (GET, bounded, redirects refused) and checks its shape. */
type Get = (path: string, schema: z.ZodType<unknown>) => Promise<unknown>;
type Driver = (get: Get) => Promise<ModemReading>;

/** Status pages are a few kilobytes; anything near this is not one. */
const MAX_BYTES = 1_000_000;

/* ------------------------------------------------------------------- hitron */

/** Hitron `modulation` codes, as the modem's own status page maps them. */
const QAM = new Map([
  ['0', '16QAM'],
  ['1', '64QAM'],
  ['2', '256QAM'],
  ['3', '1024QAM'],
  ['4', '32QAM'],
  ['5', '128QAM'],
  ['6', 'QPSK'],
]);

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

/** Provisioning values shown as they are; anything else is "Unknown", so modem text never reaches a finding. */
const STATES = new Map([
  ['success', 'Success'],
  ['permitted', 'Permitted'],
  ['denied', 'Denied'],
  ['process', 'In progress'],
  ['in progress', 'In progress'],
  ['fail', 'Failed'],
  ['failed', 'Failed'],
  ['failure', 'Failed'],
  ['disable', 'Disabled'],
  ['disabled', 'Disabled'],
]);

/** "25h:36m:51s", optionally with a day count in front ("3 days 01h:02m:03s"). */
export function hitronUptime(value: unknown): number | undefined {
  const match = /^(?:(\d+)\s*days?\s*)?(\d+)h:(\d+)m:(\d+)s$/i.exec(text(value) ?? '');
  if (!match) return;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (days ?? 0) * DAY + (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
}

/** A string (trimmed) or a finite number, as text. */
const text = (value: unknown) =>
  typeof value === 'number' ? (Number.isFinite(value) ? String(value) : undefined) : str(value)?.trim() || undefined;
/** Text only when it looks like what the page should hold; modem text is never passed through unchecked. */
const safe = (value: unknown, pattern: RegExp) => {
  const t = text(value);
  return t && pattern.test(t) ? t : undefined;
};
const CHANNEL = /^\d{1,4}$/;
const WORD = /^[A-Za-z0-9-]{1,16}$/;
const yes = (value: unknown) => text(value)?.toUpperCase() === 'YES';

export function hitronChannels(pages: {
  ds?: RecordData[];
  ofdm?: RecordData[];
  us?: RecordData[];
  ofdma?: RecordData[];
}): ModemReading['channels'] {
  const channels: ModemReading['channels'] = [];
  for (const row of pages.ds ?? []) {
    const channel = safe(row.channelId, CHANNEL);
    const frequencyHz = num(row.frequency);
    if (!channel || channel === '0' || !frequencyHz) continue;
    channels.push({
      id: `down:${channel}`,
      direction: 'down',
      type: 'sc-qam',
      channel,
      frequencyHz,
      modulation: QAM.get(text(row.modulation) ?? ''),
      powerDbmv: num(row.signalStrength),
      snrDb: num(row.snr),
      corrected: num(row.correcteds),
      uncorrected: num(row.uncorrect),
    });
  }
  for (const row of pages.ofdm ?? []) {
    const channel = safe(row.receive, CHANNEL);
    const frequencyHz = num(row.Subcarr0freqFreq);
    // An idle OFDM receiver reports no frequency.
    if (!channel || !frequencyHz) continue;
    const fft = safe(row.ffttype, /^\d{1,2}K$/i);
    channels.push({
      id: `ofdm:${channel}`,
      direction: 'down',
      type: 'ofdm',
      channel,
      frequencyHz,
      modulation: fft ? `OFDM ${fft}` : 'OFDM',
      powerDbmv: num(row.plcpower),
      snrDb: num(row.SNR),
      corrected: num(row.correcteds),
      uncorrected: num(row.uncorrect),
      locked: yes(row.plclock) && yes(row.ncplock) && yes(row.mdc1lock),
    });
  }
  for (const row of pages.us ?? []) {
    const channel = safe(row.channelId, CHANNEL);
    const frequencyHz = num(row.frequency);
    // The modem's own page shows channel 0 as "---" (not in use).
    if (!channel || channel === '0' || !frequencyHz) continue;
    channels.push({
      id: `up:${channel}`,
      direction: 'up',
      type: 'sc-qam',
      channel,
      frequencyHz,
      modulation: safe(row.modtype, WORD),
      powerDbmv: num(row.signalStrength),
    });
  }
  for (const row of pages.ofdma ?? []) {
    const channel = safe(row.uschindex, CHANNEL);
    const frequencyHz = num(row.frequency);
    if (!channel || !frequencyHz || text(row.state)?.toUpperCase() !== 'OPERATE') continue;
    const fft = safe(row.fftVal, /^\d{1,2}K$/i);
    channels.push({
      id: `ofdma:${channel}`,
      direction: 'up',
      type: 'ofdma',
      channel,
      frequencyHz,
      modulation: fft ? `OFDMA ${fft}` : 'OFDMA',
      powerDbmv: num(row.repPower),
    });
  }
  return channels;
}

export function hitronProvisioning(row: RecordData): ModemView['provisioning'] {
  return STEPS.flatMap(([key, step, ok]) => {
    const value = text(row[key]);
    return value ? [{ step, value: STATES.get(value.toLowerCase()) ?? 'Unknown', ok: ok.test(value) }] : [];
  });
}

/**
 * Rows of a page, each with every field the driver reads (strings or numbers). These are the fields of the recorded
 * firmware's rows. An idle row (an unused receiver, frequency 0) still has all of them and is skipped later; a row
 * without them (`[{"error":"login"}]`, `[{"receive":"0"}]`) means the page is not the one the driver knows, so the
 * page counts as unreadable rather than as a page without channels.
 */
const scalar = z.union([z.string(), z.number()]);
const fields = (...keys: string[]) =>
  z.looseObject(Object.fromEntries(keys.map((key) => [key, scalar])) as Record<string, typeof scalar>);
const rowsWith = (...keys: string[]) => z.array(fields(...keys));
const someRowsWith = (...keys: string[]) => rowsWith(...keys).min(1);

/** Hitron's status pages, in the order they are read. `optional` pages degrade to a warning. */
const HITRON = {
  system: { path: 'data/getSysInfo.asp', schema: someRowsWith('swVersion', 'systemUptime') },
  ds: {
    path: 'data/dsinfo.asp',
    schema: rowsWith('channelId', 'frequency', 'modulation', 'signalStrength', 'snr', 'correcteds', 'uncorrect'),
  },
  us: { path: 'data/usinfo.asp', schema: rowsWith('channelId', 'frequency', 'modtype', 'signalStrength') },
  model: { path: 'data/system_model.asp', schema: fields('modelName'), optional: 'model' },
  ofdm: {
    path: 'data/dsofdminfo.asp',
    schema: rowsWith(
      'receive',
      'ffttype',
      'Subcarr0freqFreq',
      'plclock',
      'ncplock',
      'mdc1lock',
      'plcpower',
      'SNR',
      'correcteds',
      'uncorrect',
    ),
    optional: 'OFDM',
  },
  ofdma: {
    path: 'data/usofdminfo.asp',
    schema: rowsWith('uschindex', 'state', 'frequency', 'repPower', 'fftVal'),
    optional: 'OFDMA',
  },
  init: { path: 'data/getCMInit.asp', schema: someRowsWith(...STEPS.map(([key]) => key)), optional: 'provisioning' },
  link: {
    path: 'data/getLinkStatus.asp',
    schema: someRowsWith('LinkStatus', 'LinkSpeed', 'LinkDuplex'),
    optional: 'link',
  },
} as const;

const hitron: Driver = async (get) => {
  const keys = Object.keys(HITRON) as (keyof typeof HITRON)[];
  const read = (key: keyof typeof HITRON) => {
    const { path, schema } = HITRON[key];
    return 'optional' in HITRON[key] ? get(path, schema).catch(() => undefined) : get(path, schema);
  };
  const values = await Promise.all(keys.map(read));
  const pages = Object.fromEntries(keys.map((key, i) => [key, values[i]])) as Record<keyof typeof HITRON, unknown>;
  const missing = keys.flatMap((key) => {
    const page = HITRON[key];
    return 'optional' in page && pages[key] === undefined ? [page.optional] : [];
  });
  const { system, ds, us, model, ofdm, ofdma, init, link } = pages;
  const rows = (value: unknown) => records.safeParse(value).data;
  const first = (value: unknown) => obj(rows(value)?.[0]);
  const sys = first(system);
  const port = first(link);
  const family = safe(obj(model).modelName, /^[A-Za-z0-9 .-]{1,24}$/);
  const linkStatus = safe(port.LinkStatus, /^(up|down)$/i);
  const linkMode = [safe(port.LinkSpeed, /^\d{1,6} ?[MG]bps$/i), safe(port.LinkDuplex, /^(full|half)$/i)];
  return {
    model: family ? `Hitron ${family}` : 'Hitron',
    software: safe(sys.swVersion, /^[A-Za-z0-9._-]{1,40}$/),
    uptimeSeconds: hitronUptime(sys.systemUptime),
    channels: hitronChannels({ ds: rows(ds), us: rows(us), ofdm: rows(ofdm), ofdma: rows(ofdma) }),
    provisioning: init === undefined ? [] : hitronProvisioning(first(init)),
    link: linkStatus ? [linkStatus, linkMode.filter(Boolean).join(' ')].filter(Boolean).join(' · ') : undefined,
    unavailable: [...(ofdm === undefined ? ['ofdm' as const] : []), ...(ofdma === undefined ? ['ofdma' as const] : [])],
    missing,
  };
};

const drivers: Record<ModemConfig['kind'], { name: string; read: Driver }> = {
  hitron: { name: 'Hitron', read: hitron },
};

/* ---------------------------------------------------------------- collector */

/** What a failure usually means on a modem, added to the collector's error. */
const hints: Partial<Record<RequestFailure, string>> = {
  connect: 'check the url',
  refused: 'is its status page turned off?',
  dns: 'check the url',
  redirect: 'does it need a login?',
  unexpected: 'did the firmware change?',
};

function withHint(error: unknown): unknown {
  if (!(error instanceof SourceRequestError)) return error;
  const hint = hints[error.reason];
  return hint ? new CollectorError(`${error.message}: ${hint}`) : error;
}

const rank: Status[] = ['ok', 'unknown', 'warn', 'crit', 'down'];
const worst = (...statuses: Status[]) =>
  statuses.reduce<Status>((a, b) => (rank.indexOf(b) > rank.indexOf(a) ? b : a), 'ok');

/** How long a lost channel stays reported, from the first read of its page without it. */
const LOST_FOR = DAY;
/** How long a channel family's page may stay unreadable before the modem is no longer healthy. */
const UNREADABLE_FOR = HOUR;
/** Counter baselines older than this are dropped: a rate over more than a day says little about now. */
const BASELINE_FOR = DAY;

const round = (value: number, digits = 1) => Number(value.toFixed(digits));
/**
 * Growth of a counter between two readings of the same channel. A counter that went back, whether the modem reset it
 * or a 32-bit counter wrapped, is treated as a reset: that channel gives no growth for that interval (one interval
 * lost) and its new value is the next baseline. No modular arithmetic: a wrap cannot be told from a reset.
 */
const growth = (now?: number, before?: number) =>
  now !== undefined && before !== undefined && now >= before ? now - before : undefined;

type Counts = { corrected?: number; uncorrected?: number };
/** Counters of one channel family as read at one time. */
type Baseline = { at: number; channels: Map<string, Counts> };

export function modemCollector(config: ModemConfig, fetcher: Fetch = fetch): Collector {
  const base = config.url.replace(/\/+$/, '');
  const driver = drivers[config.kind];
  /** Channels present at the last read of their family's page, with when they were last seen (epoch seconds). */
  const seen = new Map<string, number>();
  /** Confirmed losses: channels a readable page no longer lists, with when that was first seen. */
  const lost = new Map<string, number>();
  /** Families whose page could not be read, since when. */
  const unreadable = new Map<ChannelFamily, number>();
  /** Each counter family's channels at the last read of its page. */
  const baselines = new Map<ChannelFamily, Baseline>();
  let uptime: number | undefined;

  return {
    id: 'modem',
    name: 'Cable modem',
    kind: 'modem',
    intervalSeconds: config.interval,
    async run(ctx) {
      const get: Get = (path, schema) =>
        sourceJson(driver.name, fetcher, `${base}/${path}`, schema, ctx.signal, { maxBytes: MAX_BYTES }).catch(
          (error: unknown) => {
            throw withHint(error);
          },
        );
      const reading = await driver.read(get);
      const down = reading.channels.filter((c) => c.direction === 'down');
      if (!down.length) throw new CollectorError(`${driver.name} modem reported no downstream channels`);

      const now = epoch(ctx.now);
      const channels: ModemChannel[] = reading.channels.map((c) => ({ ...c, status: channelStatus(c) }));
      const read = FAMILIES.filter((family) => !reading.unavailable.includes(family));
      for (const family of reading.unavailable) if (!unreadable.has(family)) unreadable.set(family, now);
      for (const family of read) unreadable.delete(family);

      // A channel is lost only when its page was read without it, and stays lost while that page cannot be read.
      // An unreadable page says nothing either way: its channels keep their last state until it is read again.
      const present = new Set(channels.map((c) => c.id));
      for (const id of present) {
        seen.set(id, now);
        lost.delete(id);
      }
      for (const id of seen.keys()) {
        if (present.has(id) || !read.includes(familyOf(id))) continue;
        seen.delete(id);
        lost.set(id, now);
      }
      for (const [id, since] of lost) if (now - since > LOST_FOR) lost.delete(id);
      const lostIds = [...lost.keys()];
      const stale = [...unreadable].filter(([, since]) => now - since >= UNREADABLE_FOR).map(([family]) => family);

      // Error rates, per channel family: the growth of each channel's counters since the family's page was last read,
      // over the minutes since then. A family that could not be read keeps its baseline, so after a gap the new errors
      // are spread over the whole gap. A modem restart (uptime went back) clears every baseline; a counter that went
      // back on one channel gives no growth for it (see `growth`). The new errors and the minutes they cover go to
      // history so the hourly rule can divide totals instead of averaging rates.
      if (reading.uptimeSeconds !== undefined && uptime !== undefined && reading.uptimeSeconds < uptime)
        baselines.clear();
      uptime = reading.uptimeSeconds ?? uptime;
      let correctedPerMin: number | undefined;
      let uncorrectedPerMin: number | undefined;
      const errorValues: Record<string, number> = {};
      for (const family of ERROR_FAMILIES) {
        if (!read.includes(family)) continue;
        const rows = down.filter((c) => familyOf(c.id) === family);
        const before = baselines.get(family);
        if (before && now > before.at && now - before.at <= BASELINE_FOR) {
          const minutes = (now - before.at) / 60;
          let fixed: number | undefined;
          let words: number | undefined;
          for (const c of rows) {
            const counts = before.channels.get(c.id);
            const f = growth(c.corrected, counts?.corrected);
            const w = growth(c.uncorrected, counts?.uncorrected);
            if (f !== undefined) fixed = (fixed ?? 0) + f;
            if (w !== undefined) words = (words ?? 0) + w;
          }
          if (fixed !== undefined) correctedPerMin = (correctedPerMin ?? 0) + fixed / minutes;
          if (words !== undefined) {
            uncorrectedPerMin = (uncorrectedPerMin ?? 0) + words / minutes;
            const metric = errorMetrics(family);
            errorValues[metric.count] = words;
            errorValues[metric.minutes] = round(minutes, 2);
          }
        }
        const counts = rows
          .filter((c) => c.corrected !== undefined || c.uncorrected !== undefined)
          .map((c): [string, Counts] => [c.id, { corrected: c.corrected, uncorrected: c.uncorrected }]);
        baselines.set(family, { at: now, channels: new Map(counts) });
      }
      correctedPerMin = correctedPerMin === undefined ? undefined : round(correctedPerMin, 2);
      uncorrectedPerMin = uncorrectedPerMin === undefined ? undefined : round(uncorrectedPerMin, 2);

      const failed = reading.provisioning.filter((step) => !step.ok);
      const bad = channels.filter((c) => c.status !== 'ok');
      const status = worst(
        ...channels.map((c) => c.status),
        failed.length ? 'crit' : 'ok',
        lostIds.length || stale.length ? 'warn' : 'ok',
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
          : lostIds.length
            ? `${lostIds.length} ${lostIds.length === 1 ? 'channel' : 'channels'} lost`
            : stale[0]
              ? `${FAMILY_LABELS[stale[0]]} page unreadable`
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
          lost: lostIds,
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
        ...errorValues,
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
