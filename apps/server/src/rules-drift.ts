/**
 * Findings from history: "time to threshold" trends (disks, volumes, pools, memory) plus event-style drifts (cert
 * expiry, stale backups, rising bad sectors, flapping checks, host restarts).
 *
 * Trends use a Theil–Sen fit (median of pairwise slopes), so one odd day can't swing them. A trend only becomes a
 * finding when it is steady: both halves rise at a similar rate, most days go up and the rise clearly beats the noise.
 * That keeps flat, noisy and step-change series quiet.
 */
import type { BackupItem, Finding, HostDetail, Series } from '@keepwatch/shared';
import { DAY, HOUR, MINUTE } from './time';

export type SeriesReader = (id: string, metric: string, step: 60 | 3600 | 86400, count: number) => Series;

export interface DriftCheck {
  id: string;
  name: string;
  hostId?: string;
  /** Days until the TLS certificate expires (http checks). */
  certDays?: number;
  /** Confirmed up/down changes in the last 24 h (after `down_after`), from history. */
  flips?: number;
}

export interface DriftInput {
  now: Date;
  hosts: HostDetail[];
  checks?: DriftCheck[];
  backups?: BackupItem[];
  /** Expected seconds between good runs, by backup item id (see `scheduleSeconds`). Items without one are skipped. */
  backupEvery?: Record<string, number>;
  /** `history.series(id, metric, step, count, at)` bound to the evaluation time. */
  series: SeriesReader;
}

/** One fitted trend, for the `findings.drifts` MCP tool. */
export interface DriftTrend {
  id: string;
  hostId: string;
  /** Metric key in history ("diskPct", "volumePct:vol1", "memoryPct"). */
  metric: string;
  label: string;
  unit: string;
  now: number;
  slopePerDay: number;
  /** Days until `threshold`, when rising. */
  etaDays?: number;
  threshold: number;
  /** Days of history the fit covers. */
  days: number;
  /** Rising steadily enough to trust the projection. */
  steady: boolean;
}

export interface Trend {
  slope: number;
  intercept: number;
  points: { x: number; y: number }[];
}

const FULL_PCT = 95;
const MEMORY_PCT = 95;
const HORIZON_DAYS = 30;
const CRIT_DAYS = 3;
const CERT_WARN_DAYS = 21;
const RISING_SHARE = 0.65;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

function fit(points: { x: number; y: number }[]): Trend | undefined {
  const slopes: number[] = [];
  for (const [i, a] of points.entries()) {
    for (const b of points.slice(i + 1)) if (b.x !== a.x) slopes.push((b.y - a.y) / (b.x - a.x));
  }
  if (!slopes.length) return undefined;
  const slope = median(slopes);
  return { slope, intercept: median(points.map(({ x, y }) => y - slope * x)), points };
}

/** Theil–Sen fit of a series; x is in days from the first slot, nulls are skipped. */
export function robustTrend(series: Series): Trend | undefined {
  return fit(series.values.flatMap((y, i) => (y === null ? [] : [{ x: (i * series.stepSeconds) / DAY, y }])));
}

/** Rising steadily: both halves rise at a similar rate, most days go up, and the rise is well above the noise. */
export function steadyRise({ slope, intercept, points }: Trend, minRise: number) {
  if (points.length < 6 || slope <= 0) return false;
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return false;
  const halves = [points.slice(0, Math.ceil(points.length / 2)), points.slice(Math.floor(points.length / 2))];
  for (const half of halves) {
    const part = fit(half)?.slope ?? 0;
    if (part < slope / 2 || part > slope * 2) return false;
  }
  // Most day-to-day steps go up (a random walk only does about half the time).
  const steps = points.slice(1).map((point, i) => point.y - (points[i]?.y ?? point.y));
  if (steps.filter((step) => step > 0).length < RISING_SHARE * steps.length) return false;
  const noise = median(points.map(({ x, y }) => Math.abs(y - (intercept + slope * x))));
  return slope * (last.x - first.x) >= Math.max(minRise, 6 * noise);
}

function trend(
  hostId: string,
  key: string,
  metric: string,
  label: string,
  series: Series,
  threshold: number,
  minRise: number,
  minPoints: number,
): DriftTrend | undefined {
  const fitted = robustTrend(series);
  const first = fitted?.points[0];
  const last = fitted?.points.at(-1);
  if (!fitted || !first || !last || fitted.points.length < minPoints) return undefined;
  const today = fitted.intercept + fitted.slope * (((series.values.length - 1) * series.stepSeconds) / DAY);
  const etaDays =
    fitted.slope > 0 && last.y < threshold
      ? Math.max(0, (threshold - Math.max(today, last.y)) / fitted.slope)
      : undefined;
  return {
    id: `${hostId}:drift:${key}`,
    hostId,
    metric,
    label,
    unit: '%',
    now: last.y,
    slopePerDay: fitted.slope,
    etaDays,
    threshold,
    days: last.x - first.x,
    steady: steadyRise(fitted, minRise),
  };
}

/** Fitted disk, volume, pool and memory trends for every up host (only series with enough history). */
export function drifts({ hosts, series }: Pick<DriftInput, 'hosts' | 'series'>): DriftTrend[] {
  const result: DriftTrend[] = [];
  for (const host of hosts) {
    if (host.status === 'down' || host.status === 'unknown') continue;
    const add = (item: DriftTrend | undefined) => item && result.push(item);
    const fill = (key: string, metric: string, label: string) =>
      add(trend(host.id, key, metric, label, series(host.id, metric, DAY, 15), FULL_PCT, 1, 7));
    if (host.disk) fill('disk', 'diskPct', `${host.name} disk`);
    for (const volume of host.volumes ?? []) fill(`volume:${volume.id}`, `volumePct:${volume.id}`, volume.name);
    for (const pool of host.pools ?? []) fill(`pool:${pool.id}`, `poolPct:${pool.id}`, `${host.name} ${pool.name}`);
    if (host.memory)
      add(
        trend(
          host.id,
          'memory',
          'memoryPct',
          `${host.name} memory`,
          series(host.id, 'memoryPct', DAY, 8),
          MEMORY_PCT,
          5,
          6,
        ),
      );
  }
  return result;
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
const inDays = (eta: number) => (eta < 1 ? 'within a day' : `in ~${plural(Math.round(eta), 'day')}`);
const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(2)}`;

/** Uptime resets in a series of uptime seconds (a drop of more than two minutes). */
function resets(series: Series) {
  let previous: number | undefined;
  let count = 0;
  for (const value of series.values) {
    if (value === null) continue;
    if (previous !== undefined && value + 2 * MINUTE < previous) count++;
    previous = value;
  }
  return count;
}

export function driftFindings(input: DriftInput): Finding[] {
  const { now, hosts, checks = [], backups = [], backupEvery = {}, series } = input;
  const findings: Finding[] = [];
  const hostLink = (id: string) => ({ page: 'host' as const, id });

  for (const item of drifts(input)) {
    const memory = item.metric === 'memoryPct';
    const { etaDays } = item;
    // Filling only matters when it lands within the horizon; memory creep matters on its own.
    if (!item.steady || (!memory && (etaDays === undefined || etaDays >= HORIZON_DAYS))) continue;
    const span = `${signed(item.slopePerDay)}% per day over ${plural(Math.round(item.days), 'day')}`;
    const eta = etaDays !== undefined && etaDays < HORIZON_DAYS ? [`${item.threshold}% ${inDays(etaDays)}`] : [];
    findings.push({
      id: item.id,
      severity: etaDays !== undefined && etaDays < CRIT_DAYS ? 'crit' : 'warn',
      title: memory || etaDays === undefined ? `${item.label} creeping up` : `${item.label} full ${inDays(etaDays)}`,
      hostId: item.hostId,
      source: 'rule',
      basedOn: [`${memory ? 'Memory' : 'Used'} ${item.now.toFixed(1)}%`, span, ...eta],
      link: hostLink(item.hostId),
    });
  }

  for (const host of hosts) {
    const up = host.status !== 'down' && host.status !== 'unknown';
    // NAS hosts get the same rule from nasFindings.
    if (host.kind !== 'nas') {
      for (const disk of host.disks ?? []) {
        if (disk.empty || disk.badSectors === undefined) continue;
        const before = series(host.id, `badSectors:${disk.id}`, DAY, 8)
          .values.slice(0, -1)
          .find((value) => value !== null);
        if (before === undefined || before === null || disk.badSectors <= before) continue;
        const name = disk.slot ?? disk.id;
        findings.push({
          id: `${host.id}:bad-sectors:${disk.id}`,
          severity: 'crit',
          title: `${host.name} ${name} bad sectors rising`,
          hostId: host.id,
          source: 'rule',
          basedOn: [host.name, `${name} bad sectors ${before} → ${disk.badSectors} this week`],
          link: hostLink(host.id),
        });
      }
    }
    if (!up || host.uptimeSeconds === undefined) continue;
    const history = series(host.id, 'uptime', MINUTE, (24 * HOUR) / MINUTE);
    const count = resets(history) || (host.uptimeSeconds < DAY ? 1 : 0);
    if (!count) continue;
    findings.push({
      id: `${host.id}:restarted`,
      severity: count > 1 ? 'warn' : 'info',
      title: count > 1 ? `${host.name} restarted ${count} times` : `${host.name} restarted`,
      hostId: host.id,
      source: 'rule',
      basedOn: [
        host.name,
        count > 1
          ? `${count} uptime resets in 24 h`
          : `Up ${plural(Math.max(1, Math.floor(host.uptimeSeconds / HOUR)), 'hour')}`,
      ],
      link: hostLink(host.id),
    });
  }

  for (const check of checks) {
    const link = { page: 'monitors' as const, id: check.id };
    if (check.certDays !== undefined && check.certDays < CERT_WARN_DAYS) {
      const days = Math.floor(check.certDays);
      findings.push({
        id: `check:${check.id}:cert`,
        severity: days < CRIT_DAYS ? 'crit' : 'warn',
        title: days <= 0 ? `${check.name} cert expired` : `${check.name} cert expires in ${plural(days, 'day')}`,
        hostId: check.hostId,
        source: 'rule',
        basedOn: [
          check.name,
          days <= 0 ? 'TLS certificate expired' : `TLS certificate valid ${plural(days, 'more day')}`,
        ],
        link,
      });
    }
    const changes = check.flips ?? 0;
    if (changes >= 3)
      findings.push({
        id: `check:${check.id}:flapping`,
        severity: 'warn',
        title: `${check.name} flapping`,
        hostId: check.hostId,
        source: 'rule',
        basedOn: [check.name, `${changes} up/down changes in 24 h`],
        link,
      });
  }

  for (const backup of backups) {
    const every = backupEvery[backup.id];
    const lastGood = backup.lastGood ? Date.parse(backup.lastGood) : Number.NaN;
    if (!every || Number.isNaN(lastGood)) continue;
    const age = (now.getTime() - lastGood) / 1000;
    if (age <= 2 * every) continue;
    findings.push({
      id: `backup:${backup.id}:stale`,
      severity: age > 4 * every ? 'crit' : 'warn',
      title: `${backup.name} backup ${plural(Math.floor(age / DAY), 'day')} old`,
      hostId: backup.hostId,
      source: 'rule',
      basedOn: [backup.name, `Last good ${backup.lastGood?.slice(0, 10)}`, `Expected every ${duration(every)}`],
      link: { page: 'backups', id: backup.id },
    });
  }
  return findings;
}

const duration = (seconds: number) =>
  seconds % DAY === 0 ? plural(seconds / DAY, 'day') : plural(Math.round(seconds / HOUR), 'hour');

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/**
 * Longest gap between runs for a Proxmox/systemd calendar schedule ("daily", "02:00", "*-*-* 02:00", "sat 03:00",
 * "mon..fri 21:00", "weekly"). Returns undefined when unsure, so a backup is never judged against a guessed schedule.
 */
export function scheduleSeconds(spec: string): number | undefined {
  const text = spec.trim().toLowerCase();
  const named: Record<string, number> = { hourly: HOUR, daily: DAY, weekly: 7 * DAY, monthly: 31 * DAY };
  if (named[text]) return named[text];
  const tokens = text.split(/\s+/);
  const time = tokens.at(-1) ?? '';
  // A fixed time of day: HH:MM or HH:MM:SS, no wildcards or repeats.
  if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(time)) return undefined;
  const rest = tokens.slice(0, -1);
  if (rest.length === 0) return DAY;
  if (rest.length > 1) return undefined;
  const [part = ''] = rest;
  if (part === '*-*-*') return DAY;
  const days = new Set<number>();
  for (const piece of part.split(',')) {
    const [from, to] = piece.split('..').map((day) => WEEKDAYS.indexOf(day));
    if (from === undefined || from < 0 || (to !== undefined && to < 0)) return undefined;
    for (let day = from; ; day = (day + 1) % 7) {
      days.add(day);
      if (to === undefined || day === to) break;
    }
  }
  const sorted = [...days].sort((a, b) => a - b);
  const first = sorted[0] ?? 0;
  const gaps = sorted.map((day, i) => (sorted[i + 1] ?? first + 7) - day);
  return Math.max(...gaps) * DAY;
}
