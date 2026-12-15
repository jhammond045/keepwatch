import type { Finding, PackageRisk, ScanTarget, SecurityScan, Severity } from '@keepwatch/shared';

export function incomplete(scan: SecurityScan) {
  return scan.warnings.length > 0 || scan.targets.some((target) => target.error);
}

const alertKey = (t: ScanTarget, r: PackageRisk, id: string) =>
  [t.kind, t.label, r.name, r.severity, id, r.fixed].join('\0');

/** Mark new evidence even if other issues keep the same host finding open. */
export function markChanges(scan: SecurityScan, previous: SecurityScan) {
  const known = new Set<string>();
  for (const t of previous.targets)
    for (const r of t.risks) for (const id of r.advisories) known.add(alertKey(t, r, id));

  const security = previous.updates.filter((u) => u.security);
  let notify = scan.updates.some(
    (u) => u.security && !security.some((p) => p.name === u.name && p.candidate === u.candidate),
  );
  for (const target of scan.targets) {
    if (target.error) continue;
    for (const risk of target.risks) {
      const changed = risk.advisories.filter((id) => !known.has(alertKey(target, risk, id)));
      if (!changed.length) continue;
      risk.changed = changed;
      if (risk.severity === 'HIGH' || risk.severity === 'CRITICAL' || risk.fixed) notify = true;
    }
  }
  return notify;
}

/** Build this once per scan. The normal snapshot loop must not repeatedly walk the advisory inventory. */
export function scanFindings(scan: SecurityScan, revision: string) {
  const { hostId } = scan;
  const findings: Finding[] = [];
  const add = (suffix: string, severity: Severity, title: string, basedOn: string[]) =>
    findings.push({
      id: `security:${encodeURIComponent(hostId)}:${suffix}`,
      hostId,
      notificationRevision: suffix === 'advisories' ? revision : undefined,
      title,
      severity,
      basedOn,
      source: 'rule',
      link: { page: 'security', id: hostId },
    });
  const errors = scan.targets.filter((t) => t.error);
  if (incomplete(scan))
    add('coverage', 'warn', 'Security scan incomplete', [
      ...scan.warnings,
      ...errors.slice(0, 3).map((t) => `${t.label} · ${t.error}`),
    ]);
  const eol = scan.targets.filter((t) => t.eol);
  if (eol.length) add('eol', 'warn', 'OS support has ended', eol.map((t) => t.label).slice(0, 3));
  if (scan.reboot)
    add('reboot', 'warn', 'Reboot required after updates', [
      scan.os ?? hostId,
      scan.kernel ? `Running kernel ${scan.kernel}` : 'Last reported reboot still unconfirmed',
      ...(scan.bootKernel && scan.bootKernel !== scan.kernel ? [`Installed kernel in /boot · ${scan.bootKernel}`] : []),
    ]);

  const critical = new Set<string>();
  const high = new Set<string>();
  const fixes = new Set<string>();
  let example = '';
  let priority = -1;
  for (const target of scan.targets) {
    for (const r of target.risks) {
      const score = r.severity === 'CRITICAL' ? 3 : r.severity === 'HIGH' ? 2 : 1;
      const rank = score + (r.fixed ? 3 : 0) + (r.changed?.length && !target.error ? 6 : 0);
      if (rank > priority) {
        priority = rank;
        example = `${target.label} · ${r.name} ${r.installed}${r.fixed ? ` → ${r.fixed}` : ''} · ${r.changed?.[0] ?? r.advisories[0]}`;
      }
      for (const id of r.advisories) {
        if (score === 3) critical.add(id);
        if (score === 2) high.add(id);
        if (r.fixed) fixes.add(id);
      }
    }
  }
  for (const id of critical) high.delete(id);
  const security = scan.updates.filter((u) => u.security);
  if (critical.size || high.size || fixes.size || security.length) {
    add(
      'advisories',
      critical.size ? 'crit' : 'warn',
      critical.size ? 'Critical package advisories' : 'Package security issues',
      [
        `${critical.size} critical · ${high.size} high · ${fixes.size} with published fixes`,
        example,
        security.length
          ? `${security.length} ${scan.packageManager === 'pacman' ? 'pacman' : 'APT'} security updates`
          : '',
      ].filter(Boolean),
    );
  }
  if (scan.updates.length > security.length)
    add('updates', 'info', 'Package updates available', [
      `${scan.updates.length - security.length} other updates`,
      ...scan.updates
        .filter((u) => !u.security)
        .slice(0, 2)
        .map((u) => `${u.name} ${u.installed} → ${u.candidate}`),
    ]);
  return findings;
}
