import type { ModemChannel, ModemView } from '@keepwatch/shared';

const signed = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
const range = (values: number[]) => {
  if (!values.length) return '—';
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? `${signed(low)} dBmV` : `${signed(low)} to ${signed(high)} dBmV`;
};
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const rate = (value?: number) => (value === undefined ? '—' : `${compact.format(value)}/min`);

/** "Down 5", "Up 2", "OFDM 0", "OFDMA 1". */
export function channelName(c: Pick<ModemChannel, 'type' | 'direction' | 'channel'>) {
  if (c.type === 'ofdm') return `OFDM ${c.channel}`;
  if (c.type === 'ofdma') return `OFDMA ${c.channel}`;
  return `${c.direction === 'down' ? 'Down' : 'Up'} ${c.channel}`;
}

const KINDS: Record<string, string> = { down: 'Down', up: 'Up', ofdm: 'OFDM', ofdma: 'OFDMA' };
/** "down:5" → "Down 5". */
export function channelIdName(id: string) {
  const [kind = '', channel = ''] = id.split(':');
  return `${KINDS[kind] ?? kind} ${channel}`.trim();
}

/** Short reading for a channel row ("+4.9 dBmV · 40.9 dB"). */
export function channelReading(c: ModemChannel) {
  return [
    c.powerDbmv === undefined ? undefined : `${signed(c.powerDbmv)} dBmV`,
    c.snrDb === undefined ? undefined : `${Number(c.snrDb.toFixed(1))} dB`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Frequency and modulation for a channel row ("285 MHz · 256QAM"). */
export function channelDetail(c: ModemChannel) {
  const mhz = c.frequencyHz === undefined ? undefined : `${Number((c.frequencyHz / 1e6).toFixed(1))} MHz`;
  return [mhz, c.modulation].filter(Boolean).join(' · ');
}

/** The few facts the modem panel shows, as label → value. */
export function modemFacts(view: ModemView): [string, string][] {
  const down = view.channels.filter((c) => c.direction === 'down');
  const up = view.channels.filter((c) => c.direction === 'up');
  const power = (list: ModemChannel[]) => list.flatMap((c) => (c.powerDbmv === undefined ? [] : [c.powerDbmv]));
  const snr = down.flatMap((c) => (c.type === 'sc-qam' && c.snrDb !== undefined ? [c.snrDb] : []));
  const failed = view.provisioning.filter((step) => !step.ok);
  return [
    ['Down', `${down.length} · ${range(power(down))}`],
    ['Lowest SNR', snr.length ? `${Number(Math.min(...snr).toFixed(1))} dB` : '—'],
    ['Up', `${up.length} · ${range(power(up))}`],
    ['Errors', `${rate(view.uncorrectedPerMin)} · ${rate(view.correctedPerMin)} fixed`],
    ...(view.link ? [['Link', view.link] as [string, string]] : []),
    [
      'Provisioning',
      !view.provisioning.length ? '—' : failed.length ? failed.map((s) => `${s.step}: ${s.value}`).join(', ') : 'OK',
    ],
    ...(view.lost.length ? [['Lost', view.lost.map(channelIdName).join(', ')] as [string, string]] : []),
  ];
}
