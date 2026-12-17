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

const GB = 1024 ** 3;

export interface DiskCheck {
  status: Status;
  pct?: number;
  freeBytes?: number;
  /** The GB floor, not the percentage, set the status. */
  byFreeSpace: boolean;
}

/** Usage gives both checks; a bare percentage (some sources report only that) gives the percentage check. */
export function diskCheck(
  input: Usage | number | undefined,
  thresholds: DiskThresholds = defaultDiskThresholds,
): DiskCheck {
  const pct = typeof input === 'number' ? percent(input) : usagePct(input);
  if (pct === undefined) return { status: 'unknown', byFreeSpace: false };
  const free = 100 - pct;
  const byPct = free < thresholds.crit_free_pct ? 'crit' : free < thresholds.warn_free_pct ? 'warn' : 'ok';
  if (typeof input === 'number' || !input) return { status: byPct, pct, byFreeSpace: false };
  const freeBytes = Math.max(0, input.total - input.used);
  // The floors never ask for more than half the filesystem free: a 20 GB floor would otherwise keep a small
  // partition (a 128 MB EFI system partition, a 16 GB boot disk) permanently "full". Both floors shrink by the
  // same factor, so warn still comes before critical.
  const largest = Math.max(thresholds.warn_free_gb ?? 0, thresholds.crit_free_gb ?? 0) * GB;
  const scale = largest > input.total / 2 ? input.total / 2 / largest : 1;
  const below = (gb: number | undefined) => gb !== undefined && freeBytes < gb * GB * scale;
  const byGb = below(thresholds.crit_free_gb) ? 'crit' : below(thresholds.warn_free_gb) ? 'warn' : 'ok';
  const rank = { ok: 0, warn: 1, crit: 2 } as const;
  return rank[byGb] > rank[byPct]
    ? { status: byGb, pct, freeBytes, byFreeSpace: true }
    : { status: byPct, pct, freeBytes, byFreeSpace: false };
}

export function diskStatus(input: Usage | number | undefined, thresholds?: DiskThresholds): Status {
  return diskCheck(input, thresholds).status;
}

/** "12 GB free" or "1.5 TB free". */
export function freeText(bytes: number) {
  const gb = bytes / GB;
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)} TB free`;
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB free`;
}

/** Short reason for a host card: "Disk 96%" or "Disk 12 GB free"; undefined while the disk is fine. */
export function diskReason(check: DiskCheck) {
  if (check.pct === undefined || (check.status !== 'warn' && check.status !== 'crit')) return undefined;
  return check.byFreeSpace && check.freeBytes !== undefined
    ? `Disk ${freeText(check.freeBytes)}`
    : `Disk ${Math.round(check.pct)}%`;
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
      { id: 'disk', name: 'Disk', usage: host.disk },
      ...(host.pools ?? []),
      ...(host.volumes ?? []),
    ];
    for (const { id, name, usage } of filesystems) {
      const { status, pct, freeBytes, byFreeSpace } = diskCheck(usage, disk);
      if (pct !== undefined && (status === 'warn' || status === 'crit')) {
        const label = id === 'disk' ? `${host.name} disk` : `${host.name} / ${name}`;
        const free = byFreeSpace && freeBytes !== undefined ? freeText(freeBytes) : undefined;
        const title = free ? `${label} ${free}` : `${label} ${Math.round(pct)}% full`;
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
