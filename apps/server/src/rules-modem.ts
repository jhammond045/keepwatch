/**
 * Cable modem findings. Thresholds are deliberately conservative: they flag levels most cable operators treat as out
 * of spec, not merely "not ideal". Modem restarts come from the general uptime-reset rule in rules-drift.ts.
 *
 * - Downstream power (SC-QAM and OFDM PLC): warn outside -7..+7 dBmV, crit outside -10..+10 dBmV.
 * - Downstream SNR (SC-QAM 256QAM only): warn below 33 dB.
 * - Upstream power (SC-QAM only; OFDMA reports a different measure): warn above 51 dBmV.
 * - OFDM channel not locked (PLC, NCP or MDC1): warn.
 * - Uncorrectable codewords: warn at 1 or more a minute over the last hour (new errors over the minutes they cover).
 * - Channels a readable status page stopped listing in the last 24 h: warn.
 * - A provisioning step that did not succeed: crit.
 */
import type { Finding, HostDetail, ModemChannel, Status } from '@keepwatch/shared';
import type { SeriesReader } from './rules-drift';
import { MINUTE } from './time';

export const MODEM_LIMITS = {
  downPowerWarn: 7,
  downPowerCrit: 10,
  snrWarn256: 33,
  upPowerWarn: 51,
  uncorrectedPerMin: 1,
} as const;

/** Health of one channel from its own readings. */
export function channelStatus(channel: Omit<ModemChannel, 'status'>): Status {
  const { direction, type, powerDbmv: power, snrDb: snr } = channel;
  if (direction === 'down') {
    if (power !== undefined && Math.abs(power) > MODEM_LIMITS.downPowerCrit) return 'crit';
    if (type === 'ofdm' && channel.locked === false) return 'warn';
    if (power !== undefined && Math.abs(power) > MODEM_LIMITS.downPowerWarn) return 'warn';
    if (type === 'sc-qam' && channel.modulation === '256QAM' && snr !== undefined && snr < MODEM_LIMITS.snrWarn256)
      return 'warn';
    return 'ok';
  }
  if (type === 'sc-qam' && power !== undefined && power > MODEM_LIMITS.upPowerWarn) return 'warn';
  return 'ok';
}

/** "Down 5", "Up 2", "OFDM 0", "OFDMA 1". */
export function channelLabel(c: Pick<ModemChannel, 'type' | 'direction' | 'channel'>) {
  if (c.type === 'ofdm') return `OFDM ${c.channel}`;
  if (c.type === 'ofdma') return `OFDMA ${c.channel}`;
  return `${c.direction === 'down' ? 'Down' : 'Up'} ${c.channel}`;
}
const label = channelLabel;

/** Channel families with error counters (downstream SC-QAM and OFDM). */
export const ERROR_FAMILIES = ['down', 'ofdm'] as const;
/** History metrics for one family: new uncorrectables in a run, and the minutes since its page was last read. */
export const errorMetrics = (family: (typeof ERROR_FAMILIES)[number]) => ({
  count: `modemUncorrectedCount:${family}`,
  minutes: `modemUncorrectedMinutes:${family}`,
});
const KINDS: Record<string, string> = { down: 'Down', up: 'Up', ofdm: 'OFDM', ofdma: 'OFDMA' };
/** "down:5" → "Down 5". */
const lostLabel = (id: string) => {
  const [kind = '', channel = ''] = id.split(':');
  return `${KINDS[kind] ?? kind} ${channel}`.trim();
};
const signed = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
/** At most four evidence lines, then a count. */
const evidence = (lines: string[]) => (lines.length > 4 ? [...lines.slice(0, 3), `${lines.length - 3} more`] : lines);

export function modemFindings(details: HostDetail[], series?: SeriesReader): Finding[] {
  const findings: Finding[] = [];
  for (const host of details) {
    const modem = host.modem;
    if (host.kind !== 'modem' || !modem) continue;
    const add = (rule: string, severity: Finding['severity'], title: string, basedOn: string[]) =>
      findings.push({
        id: `${host.id}:${rule}`,
        severity,
        title,
        hostId: host.id,
        source: 'rule',
        basedOn: [host.name, ...evidence(basedOn)],
        link: { page: 'host', id: host.id },
      });

    const failed = modem.provisioning.filter((step) => !step.ok);
    if (failed.length)
      add(
        'provisioning',
        'crit',
        'Modem not provisioned',
        failed.map(({ step, value }) => `${step}: ${value}`),
      );

    if (modem.lost.length)
      add(
        'channels-lost',
        'warn',
        `Modem lost ${modem.lost.length} ${modem.lost.length === 1 ? 'channel' : 'channels'}`,
        modem.lost.map(lostLabel),
      );

    const down = modem.channels.filter((c) => c.direction === 'down');
    const power = down.filter((c) => c.powerDbmv !== undefined && Math.abs(c.powerDbmv) > MODEM_LIMITS.downPowerWarn);
    if (power.length)
      add(
        'down-power',
        power.some((c) => Math.abs(c.powerDbmv ?? 0) > MODEM_LIMITS.downPowerCrit) ? 'crit' : 'warn',
        'Modem signal level off',
        power.map((c) => `${label(c)} ${signed(c.powerDbmv ?? 0)} dBmV`),
      );

    const noisy = down.filter(
      (c) =>
        c.type === 'sc-qam' && c.modulation === '256QAM' && c.snrDb !== undefined && c.snrDb < MODEM_LIMITS.snrWarn256,
    );
    if (noisy.length)
      add(
        'snr',
        'warn',
        'Modem signal noisy',
        noisy.map((c) => `${label(c)} SNR ${c.snrDb?.toFixed(1)} dB`),
      );

    const unlocked = down.filter((c) => c.type === 'ofdm' && c.locked === false);
    if (unlocked.length)
      add(
        'ofdm-unlocked',
        'warn',
        'Modem OFDM not locked',
        unlocked.map((c) => `${label(c)} not locked`),
      );

    const loud = modem.channels.filter(
      (c) =>
        c.direction === 'up' &&
        c.type === 'sc-qam' &&
        c.powerDbmv !== undefined &&
        c.powerDbmv > MODEM_LIMITS.upPowerWarn,
    );
    if (loud.length)
      add(
        'up-power',
        'warn',
        'Modem upstream power high',
        loud.map((c) => `${label(c)} ${c.powerDbmv?.toFixed(1)} dBmV`),
      );

    // Uncorrectables over the last hour: per channel family, the new errors of each run in the hour over the minutes
    // they cover (so one burst does not raise it alone, and a run after a gap counts for the whole gap, not for one
    // sample), added up across families. Without history yet, the latest run's rate.
    let hourly: number | undefined;
    for (const family of ERROR_FAMILIES) {
      const metric = errorMetrics(family);
      const counts = series?.(host.id, metric.count, MINUTE, 60).values ?? [];
      const minutes = series?.(host.id, metric.minutes, MINUTE, 60).values ?? [];
      let errors = 0;
      let covered = 0;
      counts.forEach((count, i) => {
        const span = minutes[i];
        if (count === null || span === null || span === undefined || span <= 0) return;
        errors += count;
        covered += span;
      });
      if (covered > 0) hourly = (hourly ?? 0) + errors / covered;
    }
    const average = hourly ?? modem.uncorrectedPerMin ?? 0;
    if (average >= MODEM_LIMITS.uncorrectedPerMin)
      add('uncorrected', 'warn', 'Modem errors rising', [
        `${Math.round(average * 60)} uncorrectable codewords an hour`,
      ]);
  }
  return findings;
}
