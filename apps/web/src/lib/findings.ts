import type { Drift, Finding, RunbookId, Severity } from '@keepwatch/shared';
import type { IconName, Tone } from './format';

export function findingDrift(f: Finding | null, drifts: Drift[] = []) {
  if (!f?.hostId) return undefined;
  const id =
    f.driftId ??
    (f.id === `${f.hostId}:drift:disk` || f.id === `${f.hostId}:disk:disk` ? `${f.hostId}:diskPct` : undefined);
  return id ? drifts.find((d) => d.hostId === f.hostId && d.id === id) : undefined;
}

/** The one primary button a finding sheet offers. */
export type NextStep =
  | { kind: 'runbook'; runbookId: Extract<RunbookId, 'apply-pending' | 'grow-disk'>; hostId: string; label: string }
  | { kind: 'page'; to: string; label: string };

export const SEVERITY_ORDER: Severity[] = ['crit', 'warn', 'info'];

export const SEVERITY_LABEL: Record<Severity, string> = { crit: 'Critical', warn: 'Warning', info: 'Info' };

export function severityTone(severity: Severity): Tone {
  return severity === 'info' ? 'sky' : severity;
}

export function findingGlyph(finding: Finding): IconName {
  if (finding.link?.page === 'security') return 'shield';
  const t = finding.title.toLowerCase();
  if (t.includes('disk')) return 'disk';
  if (t.includes('login') || t.includes('site') || t.includes('port')) return 'unlock';
  if (t.includes('backup') || t.includes('backed')) return 'cloud';
  if (t.includes('down')) return 'x';
  return 'alert';
}

/** Findings grouped crit, warn, info; empty groups left out. */
export function groupBySeverity(findings: Finding[]): { severity: Severity; findings: Finding[] }[] {
  return SEVERITY_ORDER.map((severity) => ({
    severity,
    findings: findings.filter((f) => f.severity === severity),
  })).filter((g) => g.findings.length > 0);
}

/**
 * Picks the finding's next step: a fitting runbook when the host can run it (`canRun`), else the page it links to,
 * else its host. Null when there is nowhere useful to go.
 */
export function findingNextStep(
  finding: Finding,
  hostName: (hostId: string) => string,
  canRun: (runbookId: RunbookId, hostId: string) => boolean,
): NextStep | null {
  const { hostId, link } = finding;
  if (link?.page === 'security')
    return {
      kind: 'page',
      to: link.id ? `/security?host=${encodeURIComponent(link.id)}` : '/security',
      label: 'Review security',
    };
  if (hostId) {
    if (finding.id.endsWith(':pending') && canRun('apply-pending', hostId)) {
      return { kind: 'runbook', runbookId: 'apply-pending', hostId, label: 'Apply' };
    }
    if (/\bfull\b/i.test(finding.title) && canRun('grow-disk', hostId)) {
      return { kind: 'runbook', runbookId: 'grow-disk', hostId, label: 'Grow disk' };
    }
  }
  const id = link?.id ? encodeURIComponent(link.id) : undefined;
  if (link?.page !== 'backups' && /never backed up/i.test(finding.title))
    return { kind: 'page', to: '/backups', label: 'Open Backups' };
  switch (link?.page) {
    case 'backups':
      return { kind: 'page', to: id ? `/backups?item=${id}` : '/backups', label: 'Open Backups' };
    case 'network':
      return {
        kind: 'page',
        to: id ? `/network?tab=exposure&forward=${id}` : '/network?tab=exposure',
        label: 'Open Network',
      };
    case 'monitors':
      return { kind: 'page', to: id ? `/monitors?check=${id}` : '/monitors', label: 'Open Monitors' };
    case 'app':
      return { kind: 'page', to: id ? `/apps?app=${id}` : '/apps', label: 'Open Apps' };
    case 'application':
      return { kind: 'page', to: id ? `/applications/${id}` : '/applications', label: 'Open app' };
    case 'unversioned':
      return { kind: 'page', to: '/applications?show=unversioned', label: 'Open list' };
  }
  const target = link?.page === 'host' ? (link.id ?? hostId) : hostId;
  return target
    ? { kind: 'page', to: `/hosts/${encodeURIComponent(target)}`, label: `Open ${hostName(target)}` }
    : null;
}
