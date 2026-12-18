import type { PackageRisk, PackageUpdate, Risk } from '@keepwatch/shared';
import { riskOrder } from './parse';
import type { Run } from './runner';

/** One os-release value with its quotes removed. As in a shell, a later assignment wins. */
function osField(release: string, key: string) {
  let value = '';
  for (const line of release.split('\n'))
    if (line.startsWith(`${key}=`)) {
      const raw = line.slice(key.length + 1).trim();
      value = /^(["'])(.*)\1$/.exec(raw)?.[2] ?? raw;
    }
  return value;
}

/** Arch and its derivatives (Manjaro, EndeavourOS, Omarchy) are `ID=arch` or list `arch` as an `ID_LIKE` word. */
export function archLike(release: string) {
  return osField(release, 'ID') === 'arch' || osField(release, 'ID_LIKE').split(/\s+/).includes('arch');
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

const severities = new Map<string, Risk>([
  ['Critical', 'CRITICAL'],
  ['High', 'HIGH'],
  ['Medium', 'MEDIUM'],
  ['Low', 'LOW'],
  ['Unknown', 'UNKNOWN'],
]);
/** Arch Security Team group states. A fix in [testing] is not available to a stable system yet. */
const statuses = new Set(['Unknown', 'Vulnerable', 'Testing', 'Fixed', 'Not affected']);
const text = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

const isDigit = (c: string) => c >= '0' && c <= '9';
const isAlpha = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isAlnum = (c: string) => isDigit(c) || isAlpha(c);
const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);

/** rpmvercmp as libalpm uses it: alternating numeric and alpha segments, any other characters separate them. */
function segments(a: string, b: string) {
  if (a === b) return 0;
  let i = 0;
  let j = 0;
  let si = 0;
  let sj = 0;
  while (i < a.length && j < b.length) {
    while (i < a.length && !isAlnum(a.charAt(i))) i++;
    while (j < b.length && !isAlnum(b.charAt(j))) j++;
    if (i >= a.length || j >= b.length) break;
    // Different separator lengths decide it.
    if (i - si !== j - sj) return i - si < j - sj ? -1 : 1;
    si = i;
    sj = j;
    const numeric = isDigit(a.charAt(i));
    const kind = numeric ? isDigit : isAlpha;
    while (si < a.length && kind(a.charAt(si))) si++;
    while (sj < b.length && kind(b.charAt(sj))) sj++;
    // A numeric segment is newer than an alpha one.
    if (sj === j) return numeric ? 1 : -1;
    let x = a.slice(i, si);
    let y = b.slice(j, sj);
    if (numeric) {
      x = x.replace(/^0+/, '');
      y = y.replace(/^0+/, '');
      if (x.length !== y.length) return x.length > y.length ? 1 : -1;
    }
    if (x !== y) return x < y ? -1 : 1;
    i = si;
    j = sj;
  }
  if (i >= a.length && j >= b.length) return 0;
  // A remaining alpha segment never beats an empty string: 1.0rc < 1.0 < 1.0.1 and 1.0 < 1.0.a.
  return (i >= a.length && !isAlpha(b.charAt(j))) || isAlpha(a.charAt(i)) ? -1 : 1;
}

/** Split `[epoch:]pkgver[-pkgrel]` the way libalpm's parseEVR does. */
function evr(value: string) {
  const digits = /^\d*/.exec(value)?.[0].length ?? 0;
  const colon = value.charAt(digits) === ':';
  const epoch = colon ? value.slice(0, digits) || '0' : '0';
  const rest = colon ? value.slice(digits + 1) : value;
  const dash = value.lastIndexOf('-');
  if (dash < digits) return { epoch, version: rest };
  const offset = colon ? digits + 1 : 0;
  return { epoch, version: rest.slice(0, dash - offset), release: rest.slice(dash - offset + 1) };
}

/** pacman's `vercmp`: negative when a is older than b, 0 when equal, positive when newer. */
export function vercmp(a: string, b: string) {
  if (a === b) return 0;
  const x = evr(a);
  const y = evr(b);
  return sign(
    segments(x.epoch, y.epoch) ||
      segments(x.version, y.version) ||
      (x.release !== undefined && y.release !== undefined ? segments(x.release, y.release) : 0),
  );
}

/** Bounds on arch-audit output, so one bad response cannot grow the stored report without limit. */
export const auditLimits = { groups: 10_000, packages: 200, issues: 500, links: 50_000 };

/**
 * `arch-audit --json` lists Arch Security Team advisory groups (AVG) that affect installed packages. It omits
 * installed versions, so they come from the local database. Each CVE counts as an advisory. The AVG is kept as a
 * linked reference, and counts only when it lists no CVE.
 */
export function parseArchAudit(output: string, installed: Map<string, string>) {
  const groups: unknown = JSON.parse(output);
  if (!Array.isArray(groups)) throw new Error('Invalid arch-audit result');
  let truncated = groups.length > auditLimits.groups;
  let links = 0;
  const risks = new Map<string, PackageRisk & { references: string[] }>();
  for (const group of groups.slice(0, auditLimits.groups)) {
    if (typeof group !== 'object' || group === null || Array.isArray(group)) throw new Error('Invalid advisory');
    const { name: avg, packages, status, severity, fixed, issues } = group as Record<string, unknown>;
    const risk = typeof severity === 'string' ? severities.get(severity) : undefined;
    if (
      !text(avg, /^AVG-\d{1,8}$/) ||
      !risk ||
      typeof status !== 'string' ||
      !statuses.has(status) ||
      !Array.isArray(packages) ||
      !packages.length ||
      !packages.every((p) => text(p, name)) ||
      !Array.isArray(issues) ||
      !issues.every((id) => text(id, /^CVE-\d{4}-\d{1,8}$/)) ||
      (fixed !== null && fixed !== undefined && !text(fixed, version)) ||
      // A fixed group names its fix. A vulnerable one has none yet. An `Unknown` group may name one (AVG-2843),
      // but only `Fixed` counts as a published fix below.
      (status === 'Fixed' && typeof fixed !== 'string') ||
      (status === 'Vulnerable' && typeof fixed === 'string')
    )
      throw new Error('Invalid advisory');
    if (status === 'Not affected') continue;
    if (packages.length > auditLimits.packages || issues.length > auditLimits.issues) truncated = true;
    const ids: string[] = issues.slice(0, auditLimits.issues);
    const fix = status === 'Fixed' ? (fixed as string) : undefined;
    for (const pkg of packages.slice(0, auditLimits.packages)) {
      const current = installed.get(pkg);
      if (!current) throw new Error('Advisory for a package that is not installed');
      if (fix && vercmp(current, fix) >= 0) throw new Error('Advisory fixed in the installed version');
      links += ids.length + 1;
      if (links > auditLimits.links) {
        truncated = true;
        break;
      }
      const key = [pkg, current, fix, risk].join('\0');
      const entry = risks.get(key) ?? {
        name: pkg,
        installed: current,
        fixed: fix,
        severity: risk,
        advisories: [],
        references: [],
      };
      if (ids.length) entry.advisories.push(...ids);
      else entry.advisories.push(avg);
      entry.references.push(avg);
      risks.set(key, entry);
    }
    if (links > auditLimits.links) break;
  }
  const list: PackageRisk[] = [...risks.values()];
  for (const risk of list) {
    risk.advisories = [...new Set(risk.advisories)].sort();
    risk.references = [...new Set(risk.references)].filter((id) => !risk.advisories.includes(id)).sort();
    if (!risk.references.length) delete risk.references;
    if (!risk.fixed) delete risk.fixed;
  }
  list.sort(
    (a, b) =>
      Number(!a.fixed) - Number(!b.fixed) ||
      riskOrder.indexOf(a.severity) - riskOrder.indexOf(b.severity) ||
      a.name.localeCompare(b.name),
  );
  return { risks: list, truncated };
}

/** More unique updates than this rejects the answer, so 8 MiB of rows cannot become a huge stored list. */
export const updateLimit = 10_000;

/**
 * `pacman -Qu` rows against a private copy of the sync databases. The system database is never refreshed. A candidate is
 * a security update only when it reaches an advisory's fixed version and the version it replaces is below it. Without current advisories, pass none: every
 * update is then a plain update.
 */
export function parseCheckupdates(output: string, risks: PackageRisk[]) {
  const fixes = new Map<string, string[]>();
  for (const risk of risks) {
    if (!risk.fixed) continue;
    const list = fixes.get(risk.name);
    if (list) list.push(risk.fixed);
    else fixes.set(risk.name, [risk.fixed]);
  }
  const seen = new Set<string>();
  const updates: PackageUpdate[] = [];
  for (const line of output.trim().split('\n')) {
    if (!line) continue;
    const [pkg = '', installed = '', arrow, candidate = '', ...rest] = line.split(' ');
    // IgnorePkg entries, which `pacman -Syu` would skip. checkupdates drops them the same way.
    if (rest.length === 1 && rest[0] === '[ignored]') continue;
    if (rest.length || arrow !== '->' || !name.test(pkg) || !version.test(installed) || !version.test(candidate))
      throw new Error('Invalid checkupdates row');
    // pacman lists each installed package once. More rows than a system has packages is not a real answer.
    if (seen.has(pkg)) throw new Error('Duplicate checkupdates row');
    if (seen.size >= updateLimit) throw new Error('Too many updates');
    seen.add(pkg);
    // checkupdates runs after arch-audit: if the package was upgraded in between, its installed version may already
    // have the fix, and the update is then a plain one.
    const security = (fixes.get(pkg) ?? []).some(
      (fixed) => vercmp(installed, fixed) < 0 && vercmp(candidate, fixed) >= 0,
    );
    updates.push({ name: pkg, installed, candidate, security });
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
  return { packages: installed.size, ...parseArchAudit(audit.stdout, installed) };
}

/** Exit codes of the update script below that are not pacman's or a deadline's. */
const updateExit = { none: 2, root: 3 } as const;

/**
 * A fixed script, nothing interpolated. Upstream `checkupdates` defaults to a predictable database path in /tmp that
 * another local user could prepare, so the sync goes into a fresh private directory from `mktemp -d` (0700, owned by
 * the login) and the traps remove it on every exit, including the deadline's SIGTERM. `checkupdates` only syncs:
 * it knows the sandbox flags of the installed pacman. Its exit 2 also covers a query that failed, so `pacman -Qu`
 * reads the private copy again. It exits 1 both for no updates and for errors: only a silent 1 means none.
 * Root is refused: the sync must never run with the rights to write the live package database.
 */
export const checkupdatesScript = [
  `[ "$(id -u)" != 0 ] || exit ${updateExit.root}`,
  'd=$(mktemp -d) || exit 4',
  `trap 'rm -rf -- "$d"' EXIT`,
  `trap 'exit 124' HUP INT TERM`,
  'CHECKUPDATES_DB="$d" checkupdates --nocolor >/dev/null 2>&1',
  'case $? in 0 | 2) ;; *) exit 5 ;; esac',
  'pacman -Qu --dbpath "$d" --color never 2>"$d/stderr"',
  's=$?',
  '[ ! -s "$d/stderr" ] || exit 6',
  `case $s in 0) exit 0 ;; 1) exit ${updateExit.none} ;; *) exit 7 ;; esac`,
].join('\n');

/** The login is root. Pacman updates are then not checked at all. */
export class RootLogin extends Error {}

export async function archUpdates(run: Run, risks: PackageRisk[]) {
  // `$0` names the script, so the runner gives it the time a sync needs.
  const result = await run(['sh', '-c', checkupdatesScript, 'checkupdates']);
  if (result.code === updateExit.root) throw new RootLogin('Root login');
  if (result.code === updateExit.none && !result.stdout) return [];
  if (result.code !== 0 || Buffer.byteLength(result.stdout) > limit) throw new Error('checkupdates failed');
  return parseCheckupdates(result.stdout, risks);
}
