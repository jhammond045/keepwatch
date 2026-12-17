import type { BackupItem, Drift, Finding, HostDetail, Monitor, Series, Status, Usage } from '@keepwatch/shared';
import { robustTrend } from './rules-drift';
import { DAY } from './time';

export function usagePct(usage: Usage | undefined) {
  if (usage && usage.total > 0) return percent((usage.used / usage.total) * 100);
}

export function percent(value: number) {
  return Math.max(0, Math.min(100, value));
}

/** When a disk, pool or volume counts as full. A status trips on whichever floor it crosses first. */
export interface DiskThresholds {
  warn_free_pct: number;
  crit_free_pct: number;
  /** Optional free-space floors in GB (1024³ bytes, as the UI shows them). */
  warn_free_gb?: number;
  crit_free_gb?: number;
}

export const defaultDiskThresholds: DiskThresholds = { warn_free_pct: 10, crit_free_pct: 5 };

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;

export interface DiskCheck {
  status: Status;
  pct?: number;
  freeBytes?: number;
  /** The GB floor, not the percentage, set the status. */
  byFreeSpace: boolean;
}

/**
 * `value < limit`, where a value within one part in 10¹² of the limit counts as equal. Decimal thresholds such as
 * 10.1% or 1.2 GB have no exact binary form, so arithmetic on them lands a few units in the last place off (about one
 * part in 10¹⁶): 100 - 89.9 is 10.0999…94, and 0.1 × 12 / 1.2 MB is a byte fraction over 1 MB. A reading exactly at a
 * threshold must not count as under it. The margin is about a thousand times that error and still far finer than a
 * disk reading (ten bytes on a 10 TB disk). Every disk comparison goes through here.
 */
function under(value: number, limit: number) {
  return value < limit - Math.abs(limit) * 1e-12;
}

/**
 * The GB floors in bytes for a filesystem of `total` bytes. They never ask for more than half of it free: a 20 GB floor
 * would otherwise keep a small partition (a 128 MB EFI system partition, a 16 GB boot disk) permanently "full". The
 * largest floor is capped at half the filesystem and the other shrinks in proportion, so warn still comes before
 * critical.
 */
function gbFloors(thresholds: DiskThresholds, total: number) {
  const largestGb = Math.max(thresholds.warn_free_gb ?? 0, thresholds.crit_free_gb ?? 0);
  const half = total / 2;
  const capped = largestGb * GB > half;
  const floor = (gb: number | undefined) =>
    gb === undefined ? undefined : !capped ? gb * GB : gb === largestGb ? half : (gb * half) / largestGb;
  return { warn: floor(thresholds.warn_free_gb), crit: floor(thresholds.crit_free_gb) };
}

/** Usage gives both checks; a bare percentage (some sources report only that) gives the percentage check. */
export function diskCheck(
  input: Usage | number | undefined,
  thresholds: DiskThresholds = defaultDiskThresholds,
): DiskCheck {
  const pct = typeof input === 'number' ? percent(input) : usagePct(input);
  if (pct === undefined) return { status: 'unknown', byFreeSpace: false };
  if (typeof input === 'number' || !input) {
    const free = 100 - pct;
    const status = under(free, thresholds.crit_free_pct)
      ? 'crit'
      : under(free, thresholds.warn_free_pct)
        ? 'warn'
        : 'ok';
    return { status, pct, byFreeSpace: false };
  }
  const { total } = input;
  const freeBytes = Math.max(0, total - input.used);
  // Free percentage under a threshold, compared without dividing: 45 GB free of 100 GB is exactly 45%.
  const underPct = (pctFree: number) => under(freeBytes * 100, pctFree * total);
  const byPct = underPct(thresholds.crit_free_pct) ? 'crit' : underPct(thresholds.warn_free_pct) ? 'warn' : 'ok';
  const floors = gbFloors(thresholds, total);
  const underFloor = (floor: number | undefined) => floor !== undefined && under(freeBytes, floor);
  const byGb = underFloor(floors.crit) ? 'crit' : underFloor(floors.warn) ? 'warn' : 'ok';
  const rank = { ok: 0, warn: 1, crit: 2 } as const;
  return rank[byGb] > rank[byPct]
    ? { status: byGb, pct, freeBytes, byFreeSpace: true }
    : { status: byPct, pct, freeBytes, byFreeSpace: false };
}

export function diskStatus(input: Usage | number | undefined, thresholds?: DiskThresholds): Status {
  return diskCheck(input, thresholds).status;
}

const trimZero = (text: string) => (text.endsWith('.0') ? text.slice(0, -2) : text);

/** Bytes as the UI's formatBytes shows them: "1.5 TB", "12 GB", "640 MB", "146 KB". */
function byteText(bytes: number) {
  for (const [size, unit, round] of [
    [TB, 'TB', 100],
    [GB, 'GB', 10],
    [MB, 'MB', 10],
  ] as const) {
    if (bytes < size) continue;
    const value = bytes / size;
    return `${value >= round ? Math.round(value) : trimZero(value.toFixed(1))} ${unit}`;
  }
  return bytes >= KB ? `${Math.round(bytes / KB)} KB` : `${Math.round(bytes)} B`;
}

/** "12 GB free", "1.5 TB free" or "146 KB free". */
export function freeText(bytes: number) {
  return `${byteText(bytes)} free`;
}

/** "12 GB free" when a GB floor tripped, otherwise "96% full". */
export function diskFullText(check: DiskCheck) {
  return check.byFreeSpace && check.freeBytes !== undefined
    ? freeText(check.freeBytes)
    : `${Math.round(check.pct ?? 0)}% full`;
}

/** Short reason for a host card: "Disk 96%" or "Disk 12 GB free"; undefined while the disk is fine. */
export function diskReason(check: DiskCheck, name = 'Disk') {
  if (check.pct === undefined || (check.status !== 'warn' && check.status !== 'crit')) return undefined;
  return check.byFreeSpace && check.freeBytes !== undefined
    ? `${name} ${freeText(check.freeBytes)}`
    : `${name} ${Math.round(check.pct)}%`;
}

export function ruleFindings(
  hosts: HostDetail[],
  monitors: Monitor[],
  backups: BackupItem[],
  disk: DiskThresholds = defaultDiskThresholds,
) {
  const findings: Finding[] = [];
  for (const host of hosts) {
    const link = { page: 'host' as const, id: host.id };
    const add = (rule: string, severity: Finding['severity'], title: string, basedOn: string[]) => {
      findings.push({ id: `${host.id}:${rule}`, severity, title, hostId: host.id, source: 'rule', basedOn, link });
    };
    if (host.status === 'down')
      add('down', 'crit', `${host.name} down`, [host.name, host.reason ?? 'Host reported offline']);
    const filesystems = [
      { id: 'disk', name: 'Disk', usage: host.disk ?? host.diskPct },
      ...(host.pools ?? []),
      ...(host.volumes ?? []),
    ];
    for (const { id, name, usage } of filesystems) {
      const check = diskCheck(usage, disk);
      const { status, pct, freeBytes, byFreeSpace } = check;
      if (pct !== undefined && (status === 'warn' || status === 'crit')) {
        const label = id === 'disk' ? `${host.name} disk` : `${host.name} / ${name}`;
        const free = byFreeSpace && freeBytes !== undefined ? freeText(freeBytes) : undefined;
        const title = `${label} ${diskFullText(check)}`;
        const used = `${pct.toFixed(1)}% used`;
        add(`disk:${id}`, status, title, [host.name, free ? `${name} ${free} (${used})` : `${name} ${used}`]);
      }
    }
    if (host.pending?.length)
      add(
        'pending',
        'warn',
        `${host.name} changes pending`,
        host.pending.map(({ label }) => label),
      );
    for (const volume of host.volumes ?? []) {
      if (!volume.redundancy)
        add(`redundancy:${volume.id}`, 'warn', `${volume.name} lacks redundancy`, [
          volume.name,
          volume.layout ?? 'Volume has no redundancy',
        ]);
    }
  }
  for (const monitor of monitors) {
    if (monitor.status !== 'down') continue;
    findings.push({
      id: `check:${monitor.id}:down`,
      severity: 'crit',
      title: `${monitor.name} down`,
      hostId: monitor.hostId,
      source: 'rule',
      basedOn: [monitor.name, `${monitor.kind.toUpperCase()} check failed`],
      link: { page: 'monitors', id: monitor.id },
    });
  }
  for (const backup of backups) {
    const add = (suffix: string, title: string, evidence: string) =>
      findings.push({
        id: `backup:${backup.id}:${suffix}`,
        severity: 'warn',
        title,
        hostId: backup.hostId,
        source: 'rule',
        basedOn: [backup.name, evidence],
        link: { page: 'backups', id: backup.id },
      });
    if (!backup.lastGood && !backup.cloud && backup.localCopies.length === 0 && backup.status !== 'unknown') {
      add('missing', `${backup.name} never backed up`, 'No successful backup recorded');
    }
    if (backup.noRedundancy) add('redundancy', `${backup.name} backup lacks redundancy`, 'Storage has no redundancy');
  }
  return findings;
}

export function linearDrift(
  hostId: string,
  key: string,
  metric: string,
  unit: string,
  series: Series,
  threshold?: number,
): Drift | undefined {
  const trend = robustTrend(series);
  const last = trend?.points.at(-1);
  if (!trend || !last || trend.points.length < 3) return undefined;
  const { slope } = trend;
  if (!Number.isFinite(slope) || Math.abs(slope) < 0.01) return undefined;
  const fittedToday = trend.intercept + slope * (((series.values.length - 1) * series.stepSeconds) / DAY);
  const etaDays =
    threshold !== undefined && slope > 0
      ? last.y >= threshold
        ? 0
        : Math.max(0, (threshold - fittedToday) / slope)
      : undefined;
  return {
    id: `${hostId}:${key}`,
    hostId,
    metric,
    unit,
    direction: slope > 0 ? 'worse' : 'better',
    now: last.y,
    series,
    etaDays,
    threshold,
    label: `${slope > 0 ? '+' : ''}${slope.toFixed(2)}${unit} per day`,
  };
}
