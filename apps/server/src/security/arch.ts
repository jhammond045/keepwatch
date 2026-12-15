import type { PackageRisk, PackageUpdate, Risk } from '@keepwatch/shared';
import { riskOrder } from './parse';
import type { Run } from './runner';

/** Arch and its derivatives (Manjaro, EndeavourOS, Omarchy) name it in ID or ID_LIKE. */
export function archLike(release: string) {
  return /^(?:ID|ID_LIKE)=["']?[^"'\n]*\barch\b/m.test(release);
}

const name = /^[a-zA-Z0-9@_+][a-zA-Z0-9@._+-]{0,127}$/;
const version = /^[a-zA-Z0-9.:+_~-]{1,128}$/;

/** `pacman -Q` reads only the local package database. */
export function parseInstalled(output: string) {
  const installed = new Map<string, string>();
  for (const line of output.trim().split('\n')) {
    if (!line) continue;
    const [pkg = '', ver = '', ...rest] = line.split(' ');
    if (rest.length || !name.test(pkg) || !version.test(ver)) throw new Error('Invalid pacman row');
    installed.set(pkg, ver);
  }
  return installed;
}

const severities: Record<string, Risk> = {
  Critical: 'CRITICAL',
  High: 'HIGH',
  Medium: 'MEDIUM',
  Low: 'LOW',
  Unknown: 'UNKNOWN',
};
const text = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

/**
 * `arch-audit --json` lists Arch Security Team advisory groups (AVG) that affect installed packages. It omits
 * installed versions, so they come from the local database. A fix counts only once it reached the stable repos.
 */
export function parseArchAudit(output: string, installed: Map<string, string>) {
  const groups: unknown = JSON.parse(output);
  if (!Array.isArray(groups) || groups.length > 10_000) throw new Error('Invalid arch-audit result');
  const risks = new Map<string, PackageRisk>();
  for (const group of groups) {
    const { name: avg, packages, status, severity, fixed, issues } = (group ?? {}) as Record<string, unknown>;
    const risk = typeof severity === 'string' ? severities[severity] : undefined;
    if (
      !text(avg, /^AVG-\d{1,8}$/) ||
      !risk ||
      !Array.isArray(packages) ||
      !packages.length ||
      !packages.every((p) => text(p, name)) ||
      !Array.isArray(issues) ||
      !issues.every((id) => text(id, /^CVE-\d{4}-\d{1,8}$/)) ||
      typeof status !== 'string' ||
      (fixed !== null && fixed !== undefined && !text(fixed, version))
    )
      throw new Error('Invalid advisory');
    const fix = status === 'Fixed' && typeof fixed === 'string' ? fixed : undefined;
    for (const pkg of packages) {
      const current = installed.get(pkg);
      if (!current) throw new Error('Advisory for a package that is not installed');
      const key = [pkg, current, fix, risk].join('\0');
      const entry = risks.get(key) ?? { name: pkg, installed: current, fixed: fix, severity: risk, advisories: [] };
      entry.advisories.push(avg, ...issues);
      risks.set(key, entry);
    }
  }
  const list = [...risks.values()];
  for (const risk of list) {
    risk.advisories = [...new Set(risk.advisories)].sort();
    if (!risk.fixed) delete risk.fixed;
  }
  return list.sort(
    (a, b) =>
      Number(!a.fixed) - Number(!b.fixed) ||
      riskOrder.indexOf(a.severity) - riskOrder.indexOf(b.severity) ||
      a.name.localeCompare(b.name),
  );
}

/** `checkupdates` syncs a private copy of the sync databases. The system database is never refreshed. */
export function parseCheckupdates(output: string, risks: PackageRisk[]) {
  const fixes = new Set(risks.filter((r) => r.fixed).map((r) => r.name));
  const updates: PackageUpdate[] = [];
  for (const line of output.trim().split('\n')) {
    if (!line) continue;
    const [pkg = '', installed = '', arrow, candidate = '', ...rest] = line.split(' ');
    if (rest.length || arrow !== '->' || !name.test(pkg) || !version.test(installed) || !version.test(candidate))
      throw new Error('Invalid checkupdates row');
    updates.push({ name: pkg, installed, candidate, security: fixes.has(pkg) });
  }
  return updates.sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
}

/** Arch removes the running kernel's modules when a newer kernel package replaces it. */
export async function archReboot(run: Run, kernel: string) {
  if (!/^[a-zA-Z0-9._+-]{1,100}$/.test(kernel) || kernel.startsWith('.')) throw new Error('Invalid kernel');
  const result = await run(['test', '-d', `/usr/lib/modules/${kernel}`]);
  if (result.code !== 0 && result.code !== 1) throw new Error('Reboot status unavailable');
  return result.code === 1;
}

const limit = 8 * 1024 * 1024;

export async function archPackages(run: Run) {
  const list = await run(['pacman', '-Q']);
  if (list.code !== 0 || Buffer.byteLength(list.stdout) > limit) throw new Error('Package list unavailable');
  const installed = parseInstalled(list.stdout);
  if (!installed.size) throw new Error('No packages');
  const audit = await run(['arch-audit', '--json', '--color', 'never']);
  if (audit.code !== 0 || Buffer.byteLength(audit.stdout) > limit) throw new Error('arch-audit failed');
  return { packages: installed.size, risks: parseArchAudit(audit.stdout, installed) };
}

export async function archUpdates(run: Run, risks: PackageRisk[]) {
  const result = await run(['checkupdates', '--nocolor']);
  // 0 lists updates, 2 means none. Anything else is an error, including a failed mirror sync.
  if (result.code === 2 && !result.stdout.trim()) return [];
  if (result.code !== 0 || Buffer.byteLength(result.stdout) > limit) throw new Error('checkupdates failed');
  return parseCheckupdates(result.stdout, risks);
}
