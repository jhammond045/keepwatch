import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecurityScan } from '@keepwatch/shared';
import {
  archLike,
  auditLimits,
  checkupdatesScript,
  parseArchAudit,
  parseCheckupdates,
  parseInstalled,
  updateLimit,
  vercmp,
} from '../src/security/arch';
import { scanFindings } from '../src/security/findings';
import { execute, type Run } from '../src/security/runner';
import { scanHost } from '../src/security/scan';

// Recorded on an Arch-based host: arch-audit 0.2.0 `--json` (subset) and checkupdates (package names scrubbed).
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const audit = fixture('arch-audit.json');
const pacman = fixture('pacman-q.txt');
const pending = fixture('checkupdates.txt');
// openssl was upgraded to its fix after arch-audit ran and before checkupdates did.
const upgraded = fixture('checkupdates-upgraded.txt');
const installed = parseInstalled(pacman);
const fixedOpenssl = {
  name: 'AVG-9001',
  packages: ['openssl'],
  status: 'Fixed',
  type: 'arbitrary code execution',
  severity: 'High',
  fixed: '4.1.2-1',
  issues: ['CVE-2026-1001'],
};
const withFix = JSON.stringify([...JSON.parse(audit), fixedOpenssl]);
const risksOf = (output: string) => parseArchAudit(output, installed).risks;

const now = new Date('2026-12-10T09:00:00Z');
const host = { host_id: 'lab:arch', docker: false, apps: [] };
const release = 'NAME="Omarchy"\nPRETTY_NAME="Omarchy"\nID=omarchy\nID_LIKE=arch\n';
const ok = (stdout = '') => ({ code: 0, stdout });

function fake(calls: string[][] = [], overrides: Record<string, { code: number; stdout: string }> = {}): Run {
  return async (args) => {
    calls.push(args);
    const tool = args[0] === 'sh' ? args[3] : args[0];
    if (tool && overrides[tool]) return overrides[tool];
    if (tool === 'uname') return ok('6.18.2-arch1-1\n');
    if (tool === 'readlink') return { code: 1, stdout: '' };
    if (tool === 'cat') return ok(release);
    if (tool === 'test') return ok();
    if (tool === 'pacman') return ok(pacman);
    if (tool === 'arch-audit') return ok(withFix);
    if (tool === 'checkupdates') return ok(pending);
    if (tool === 'trivy') {
      if (args.includes('--download-db-only')) return ok();
      if (args[1] === 'version') return ok(JSON.stringify({ VulnerabilityDB: { UpdatedAt: now } }));
      if (args[1] === 'fs') return ok('["lang-pkgs","npm",3]\n');
    }
    throw new Error(`unexpected command ${tool}`);
  };
}

test('Arch and Arch-based releases are detected from ID or ID_LIKE only', () => {
  expect(archLike(release)).toBe(true);
  expect(archLike('ID=arch\n')).toBe(true);
  expect(archLike('ID=manjaro\nID_LIKE="arch"\n')).toBe(true);
  expect(archLike('ID=endeavouros\nID_LIKE="arch archlinux"\n')).toBe(true);
  expect(archLike('ID=debian\nPRETTY_NAME="Debian GNU/Linux 13"\n')).toBe(false);
  expect(archLike('ID=ubuntu\nID_LIKE=debian\nNAME="search arch"\n')).toBe(false);
  expect(archLike('ID=archer\n')).toBe(false);
  expect(archLike("ID='arch'\n")).toBe(true);
  expect(archLike('ID=garuda\nID_LIKE="manjaro  arch"\n')).toBe(true);
  // Exact values and whole words only: a hyphen is not a boundary.
  expect(archLike('ID=foo-arch\n')).toBe(false);
  expect(archLike('ID=arch-foo\n')).toBe(false);
  expect(archLike('ID=debian\nID_LIKE="debian not-arch"\n')).toBe(false);
  expect(archLike('ID=debian\nID_LIKE="arch-like debian"\n')).toBe(false);
  expect(archLike('VERSION_ID=arch\nID=debian\n')).toBe(false);
});

// pacman's own vercmp test suite (test/util/vercmptest.sh), plus leading zeros and separators.
const vercmpCases: [string, string, number][] = [
  ['1.5.0', '1.5.0', 0],
  ['1.5.1', '1.5.0', 1],
  ['1.5.1', '1.5', 1],
  ['1.5.0-1', '1.5.0-1', 0],
  ['1.5.0-1', '1.5.0-2', -1],
  ['1.5.0-1', '1.5.1-1', -1],
  ['1.5.0-2', '1.5.1-1', -1],
  ['1.5-1', '1.5.1-1', -1],
  ['1.5-2', '1.5.1-1', -1],
  ['1.5-2', '1.5.1-2', -1],
  ['1.5', '1.5-1', 0],
  ['1.5-1', '1.5', 0],
  ['1.1-1', '1.1', 0],
  ['1.0-1', '1.1', -1],
  ['1.1-1', '1.0', 1],
  ['1.5b-1', '1.5-1', -1],
  ['1.5b', '1.5', -1],
  ['1.5b-1', '1.5', -1],
  ['1.5b', '1.5.1', -1],
  ['1.0a', '1.0alpha', -1],
  ['1.0alpha', '1.0b', -1],
  ['1.0b', '1.0beta', -1],
  ['1.0beta', '1.0rc', -1],
  ['1.0rc', '1.0', -1],
  ['1.5.a', '1.5', 1],
  ['1.5.b', '1.5.a', 1],
  ['1.5.1', '1.5.b', 1],
  ['1.5.b-1', '1.5.b', 0],
  ['1.5-1', '1.5.b', -1],
  ['2.0', '2_0', 0],
  ['2.0_a', '2_0.a', 0],
  ['2.0a', '2.0.a', -1],
  ['2___a', '2_a', 1],
  ['1.0+1', '1.0.1', 0],
  ['1.0+1', '1.0', 1],
  ['0:1.0', '0:1.0', 0],
  ['0:1.0', '0:1.1', -1],
  ['1:1.0', '0:1.0', 1],
  ['1:1.0', '0:1.1', 1],
  ['1:1.0', '2:1.1', -1],
  ['1:1.0', '0:1.0-1', 1],
  ['1:1.0-1', '0:1.1-1', 1],
  ['0:1.0', '1.0', 0],
  ['0:1.0', '1.1', -1],
  ['0:1.1', '1.0', 1],
  ['1:1.0', '1.0', 1],
  ['1:1.0', '1.1', 1],
  ['1:1.1', '1.1', 1],
  ['10:1.0', '9:2.0', 1],
  ['1.010', '1.10', 0],
  ['1.0010', '1.9', 1],
  ['2026.12.06-1', '2026.12.12-1', -1],
  ['4.1.1-1', '4.1.2-1', -1],
  ['4.1.2-1', '4.1.2-2', -1],
  ['4.1.2-1.1', '4.1.2-1', 1],
];

test('vercmp follows pacman for epochs, pkgrel, alpha and numeric segments and separators', () => {
  for (const [a, b, expected] of vercmpCases) {
    expect([a, b, vercmp(a, b)]).toEqual([a, b, expected]);
    expect([b, a, vercmp(b, a)]).toEqual([b, a, expected ? -expected : 0]);
  }
});

test('maps Arch advisory groups to packages with installed versions, severities, AVG and CVE ids', () => {
  const { risks, truncated } = parseArchAudit(audit, installed);
  expect(truncated).toBe(false);
  expect(risks.every((r) => !r.fixed)).toBe(true);
  // CVEs count. The AVG group stays a linked reference.
  expect(risks.find((r) => r.name === 'pam')).toEqual({
    name: 'pam',
    installed: '1.7.3-1',
    severity: 'HIGH',
    advisories: ['CVE-2025-6020'],
    references: ['AVG-2901'],
  });
  // Different severities for one package stay separate rows. Unknown sorts last.
  expect(risks.filter((r) => r.name === 'libtiff').map((r) => r.severity)).toEqual(['MEDIUM', 'UNKNOWN']);
  expect(risks.find((r) => r.severity === 'UNKNOWN')?.references).toEqual(['AVG-2842']);
  expect(risks.find((r) => r.severity === 'UNKNOWN')?.advisories).toHaveLength(19);
  expect(risks.filter((r) => r.name === 'openssl').map((r) => r.severity)).toEqual(['MEDIUM', 'LOW']);

  const fixed = risksOf(withFix);
  expect(fixed[0]).toEqual({
    name: 'openssl',
    installed: '4.1.1-1',
    fixed: '4.1.2-1',
    severity: 'HIGH',
    advisories: ['CVE-2026-1001'],
    references: ['AVG-9001'],
  });
  // A fix still in [testing] is not available to a stable system yet.
  const testing = JSON.stringify([{ ...fixedOpenssl, status: 'Testing' }]);
  expect(risksOf(testing)[0]?.fixed).toBeUndefined();
  expect(risksOf('[]')).toEqual([]);
  // A group that lists no CVE counts as itself.
  expect(risksOf(JSON.stringify([{ ...fixedOpenssl, issues: [] }]))[0]?.advisories).toEqual(['AVG-9001']);
  expect(risksOf(JSON.stringify([{ ...fixedOpenssl, issues: [] }]))[0]?.references).toBeUndefined();
  // Groups the tracker marks as not affecting the package are skipped.
  expect(risksOf(JSON.stringify([{ ...fixedOpenssl, status: 'Not affected', fixed: null }]))).toEqual([]);
});

test('one Arch advisory group with one CVE counts as one advisory', () => {
  const scan = {
    hostId: 'lab:arch',
    attemptedAt: now.toISOString(),
    packageManager: 'pacman' as const,
    updates: [],
    warnings: [],
    targets: [
      {
        kind: 'host' as const,
        id: 'host',
        label: 'Host packages',
        packages: 6,
        risks: risksOf(JSON.stringify([fixedOpenssl])),
      },
    ],
  };
  const advisories = scanFindings(scan, 'a').find((f) => f.id.endsWith('advisories'));
  expect(advisories?.basedOn[0]).toBe('0 critical · 1 high · 1 with published fixes');
});

test('arch-audit and pacman output fail closed when malformed', () => {
  const bad = (change: object) => JSON.stringify([{ ...fixedOpenssl, ...change }]);
  for (const output of [
    '{}',
    'not json',
    bad({ name: 'CVE-2026-1' }),
    bad({ severity: 'Severe' }),
    bad({ packages: [] }),
    bad({ packages: ['--flag'] }),
    bad({ packages: ['not-installed'] }),
    bad({ issues: ['<script>'] }),
    bad({ fixed: '1.0\n2' }),
    // Inherited properties are not severities or states.
    bad({ severity: 'constructor' }),
    bad({ severity: 'toString' }),
    bad({ severity: '__proto__' }),
    bad({ status: 'constructor' }),
    bad({ status: 'Patched' }),
    bad({ status: undefined }),
    // Inconsistent fix records.
    bad({ fixed: null }),
    bad({ status: 'Vulnerable' }),
    bad({ fixed: '4.1.1-1' }),
    bad({ fixed: '4.1.0-3' }),
    '[null]',
    '[[]]',
  ])
    expect(() => parseArchAudit(output, installed)).toThrow();
  expect(() => parseInstalled('openssl')).toThrow();
  expect(() => parseInstalled('openssl 1.0 extra')).toThrow();
  expect(() => parseCheckupdates('openssl 1.0 => 1.1', [])).toThrow();
});

test('an Unknown group with a fixed version is accepted but is not a published fix', () => {
  // The tracker's shape for AVG-2843 (vim): status Unknown, yet a fixed version.
  const unknown = { ...fixedOpenssl, name: 'AVG-9002', packages: ['pam'], status: 'Unknown', fixed: '1.7.4-1' };
  const { risks } = parseArchAudit(JSON.stringify([...JSON.parse(audit), unknown]), installed);
  const pam = risks.filter((r) => r.name === 'pam');
  expect(pam.some((r) => r.advisories.includes('CVE-2026-1001'))).toBe(true);
  expect(pam.every((r) => r.fixed === undefined)).toBe(true);
  expect(parseCheckupdates('pam 1.7.3-1 -> 1.7.4-1', risks)[0]?.security).toBe(false);
});

test('arch-audit output is bounded per group and in aggregate, and truncation is reported', () => {
  const many = (n: number, prefix: number) => Array.from({ length: n }, (_, i) => `CVE-${prefix}-${i + 1}`);
  const wide = parseArchAudit(
    JSON.stringify([{ ...fixedOpenssl, issues: many(auditLimits.issues + 5, 2026) }]),
    installed,
  );
  expect(wide.truncated).toBe(true);
  expect(wide.risks[0]?.advisories).toHaveLength(auditLimits.issues);

  const pkgs = [...installed.keys()];
  const groups = Array.from({ length: 200 }, (_, g) => ({
    ...fixedOpenssl,
    name: `AVG-${g + 1}`,
    packages: pkgs,
    status: 'Vulnerable',
    fixed: null,
    issues: many(auditLimits.issues, 3000 + g),
  }));
  const big = parseArchAudit(JSON.stringify(groups), installed);
  expect(big.truncated).toBe(true);
  const links = big.risks.reduce((n, r) => n + r.advisories.length + (r.references?.length ?? 0), 0);
  expect(links).toBeLessThanOrEqual(auditLimits.links);
  expect(links).toBeGreaterThan(0);

  const tooMany = Array.from({ length: auditLimits.groups + 1 }, () => fixedOpenssl);
  expect(parseArchAudit(JSON.stringify(tooMany), installed).truncated).toBe(true);
  expect(parseArchAudit(audit, installed).truncated).toBe(false);
});

test('only candidates at or past the fixed version are security updates', () => {
  const risks = risksOf(withFix);
  const flagged = (row: string, r = risks) => parseCheckupdates(row, r)[0]?.security;
  expect(flagged('openssl 4.1.1-1 -> 4.1.1-2')).toBe(false);
  expect(flagged('openssl 4.1.1-1 -> 4.1.2rc1-1')).toBe(false);
  expect(flagged('openssl 4.1.1-1 -> 4.1.2-1')).toBe(true);
  expect(flagged('openssl 4.1.1-1 -> 4.1.2-2')).toBe(true);
  expect(flagged('openssl 4.1.1-1 -> 4.1.10-1')).toBe(true);
  expect(flagged('openssl 4.1.1-1 -> 4.2-1')).toBe(true);
  expect(flagged('openssl 4.1.1-1 -> 1:3.0-1')).toBe(true);
  const epoch = risksOf(JSON.stringify([{ ...fixedOpenssl, fixed: '1:4.0-1' }]));
  expect(flagged('openssl 4.1.1-1 -> 4.9-1', epoch)).toBe(false);
  expect(flagged('openssl 4.1.1-1 -> 1:4.0-1', epoch)).toBe(true);
  // Any fixed advisory reached counts, even when another fix for the package is still ahead.
  const two = risksOf(
    JSON.stringify([fixedOpenssl, { ...fixedOpenssl, name: 'AVG-9002', severity: 'Low', fixed: '4.1.5-1' }]),
  );
  expect(flagged('openssl 4.1.1-1 -> 4.1.2-1', two)).toBe(true);
  expect(flagged('openssl 4.1.1-1 -> 4.1.1-9', two)).toBe(false);
});

test('checkupdates candidates that fix an Arch advisory are security updates and sort first', () => {
  const updates = parseCheckupdates(pending, risksOf(withFix));
  expect(updates.map((u) => [u.name, u.security, u.candidate])).toEqual([
    ['openssl', true, '4.1.2-1'],
    ['git', false, '2.52.1-1'],
    ['yt-dlp', false, '2026.12.12-1'],
  ]);
  // A package with only unfixed advisories gets no security label from an unrelated update.
  expect(parseCheckupdates(pending, risksOf(audit)).some((u) => u.security)).toBe(false);
});

test('a package upgraded to its fix between arch-audit and checkupdates gets a plain update', () => {
  expect(parseCheckupdates(upgraded, risksOf(withFix)).map((u) => [u.name, u.installed, u.security])).toEqual([
    ['git', '2.52.0-1', false],
    ['openssl', '4.1.2-1', false],
  ]);
  const flagged = (row: string) => parseCheckupdates(row, risksOf(withFix))[0]?.security;
  expect(flagged('openssl 4.1.2-1 -> 4.1.3-1')).toBe(false);
  expect(flagged('openssl 4.1.3-1 -> 4.1.4-1')).toBe(false);
  expect(flagged('openssl 4.1.1-9 -> 4.1.3-1')).toBe(true);
});

test('an Arch host uses arch-audit and checkupdates read-only and needs no Trivy without apps or images', async () => {
  const calls: string[][] = [];
  const scan = await scanHost(host, fake(calls), now);
  expect(scan).toMatchObject({ os: 'Omarchy', packageManager: 'pacman', reboot: false, warnings: [] });
  expect(scan.databaseAt).toBeUndefined();
  expect(scan.targets).toHaveLength(1);
  expect(scan.targets[0]).toMatchObject({ kind: 'host', packages: 6, checkedAt: scan.attemptedAt });
  expect(scan.targets[0]?.error).toBeUndefined();
  expect(scan.updates.filter((u) => u.security).map((u) => u.name)).toEqual(['openssl']);
  expect(scan.updatesAt).toBe(scan.attemptedAt);
  expect(calls.some(([tool]) => tool === 'trivy' || tool === 'apt')).toBe(false);
  expect(calls).toContainEqual(['test', '-d', '/usr/lib/modules/6.18.2-arch1-1']);
  expect(calls).toContainEqual(['pacman', '-Q']);
  // Nothing that syncs or changes the system database. The update script syncs only its private copy.
  expect(calls).toContainEqual(['sh', '-c', checkupdatesScript, 'checkupdates']);
  expect(calls.flat().join(' ')).not.toMatch(/-S|-U|-R|--sync|--upgrade|--download|--refresh|install/);
  const findings = scanFindings(scan, 'a');
  const advisories = findings.find((f) => f.id.endsWith('advisories'));
  expect(advisories?.basedOn).toContain('1 pacman security updates');
  expect(advisories?.basedOn.join(' ')).toContain('openssl 4.1.1-1 → 4.1.2-1 · CVE-2026-1001');
  expect(findings.some((f) => f.id.endsWith('updates'))).toBe(true);
});

test('a replaced running kernel means a reboot, and apps still go through Trivy', async () => {
  const calls: string[][] = [];
  const config = { ...host, apps: [{ name: 'Portal', path: '/srv/portal' }] };
  const scan = await scanHost(config, fake(calls, { test: { code: 1, stdout: '' } }), now);
  expect(scan.reboot).toBe(true);
  expect(scanFindings(scan, 'a').find((f) => f.id.endsWith('reboot'))?.basedOn).toContain(
    'Running kernel 6.18.2-arch1-1',
  );
  expect(scan.targets.map((t) => [t.kind, t.packages])).toEqual([
    ['host', 6],
    ['app', 3],
  ]);
  expect(scan.databaseAt).toBe(now.toISOString());
  expect(calls.some((a) => a[0] === 'trivy' && a[1] === 'rootfs')).toBe(false);
});

test('a failed arch-audit keeps the last advisories but leaves fresh updates unclassified', async () => {
  const first = await scanHost(host, fake(), now);
  expect(first.updates.some((u) => u.security)).toBe(true);
  const later = new Date(now.getTime() + 86400_000);
  const scan = await scanHost(host, fake([], { 'arch-audit': { code: -1, stdout: '' } }), later, first);
  expect(scan.targets[0]).toMatchObject({ error: 'Arch advisory check failed', checkedAt: first.attemptedAt });
  expect(scan.targets[0]?.risks).toEqual(first.targets[0]?.risks ?? []);
  // Fresh candidates, but no security label from stale advisories.
  expect(scan.updatesAt).toBe(scan.attemptedAt);
  expect(scan.updates.map((u) => u.name).sort()).toEqual(['git', 'openssl', 'yt-dlp']);
  expect(scan.updates.some((u) => u.security)).toBe(false);
  expect(scan.warnings.join(' ')).toContain('arch-audit is unavailable');
  expect(scan.warnings.join(' ')).toContain('not classified as security updates');
  const findings = scanFindings(scan, 'b');
  expect(findings.find((f) => f.id.endsWith('coverage'))?.basedOn.join(' ')).toContain('not classified');
  expect(findings.find((f) => f.id.endsWith('advisories'))?.basedOn.join(' ')).not.toContain('security updates');

  // With nothing to classify, there is no extra warning.
  const quiet = await scanHost(
    host,
    fake([], { 'arch-audit': { code: 1, stdout: '' }, checkupdates: { code: 2, stdout: '' } }),
    later,
    first,
  );
  expect(quiet.updates).toEqual([]);
  expect(quiet.warnings.join(' ')).not.toContain('not classified');
});

test('a failed checkupdates keeps the last updates while advisories stay current', async () => {
  const first = await scanHost(host, fake(), now);
  const later = new Date(now.getTime() + 86400_000);
  const scan = await scanHost(host, fake([], { checkupdates: { code: -1, stdout: '' } }), later, first);
  expect(scan.targets[0]?.error).toBeUndefined();
  expect(scan.targets[0]?.checkedAt).toBe(scan.attemptedAt);
  expect(scan.updates).toEqual(first.updates);
  expect(scan.updatesAt).toBe(first.attemptedAt);
  expect(scan.warnings).toEqual([
    'Pacman updates unavailable. Install pacman-contrib for checkupdates and check mirror access.',
  ]);
  expect(scanFindings(scan, 'b').some((f) => f.id.endsWith('coverage'))).toBe(true);

  const none = await scanHost(host, fake([], { checkupdates: { code: 2, stdout: '' } }), later, first);
  expect(none.updates).toEqual([]);
  expect(none.warnings).toEqual([]);
  const failed = await scanHost(host, fake([], { checkupdates: { code: 1, stdout: '' } }), later, first);
  expect(failed.warnings.join(' ')).toContain('Pacman updates unavailable');
});

test('both tools failing keeps every last known result and reports both gaps', async () => {
  const first = await scanHost(host, fake(), now);
  const later = new Date(now.getTime() + 86400_000);
  const missing = { code: -1, stdout: '' };
  const scan = await scanHost(host, fake([], { 'arch-audit': missing, checkupdates: missing }), later, first);
  expect(scan.targets[0]).toMatchObject({ error: 'Arch advisory check failed', checkedAt: first.attemptedAt });
  expect(scan.updates).toEqual(first.updates);
  expect(scan.updatesAt).toBe(first.attemptedAt);
  expect(scan.warnings.join(' ')).toMatch(/arch-audit.*pacman-contrib/);
});

test('a host rebuilt with another package manager drops the old updates and host advisories', async () => {
  const later = new Date(now.getTime() + 86400_000);
  const aptScan: SecurityScan = {
    hostId: host.host_id,
    attemptedAt: now.toISOString(),
    os: 'Debian GNU/Linux 13 (trixie)',
    packageManager: 'apt',
    updatesAt: now.toISOString(),
    updates: [{ name: 'openssl', installed: '3.5.1-1', candidate: '3.5.1-1+deb13u1', security: true }],
    targets: [
      {
        kind: 'host',
        id: 'host',
        label: 'Host packages',
        checkedAt: now.toISOString(),
        packages: 400,
        risks: [{ name: 'openssl', installed: '3.5.1-1', fixed: '3.5.1-1+deb13u1', severity: 'HIGH', advisories: [] }],
      },
    ],
    warnings: [],
  };
  const missing = { code: -1, stdout: '' };
  const failing = fake([], { 'arch-audit': missing, checkupdates: missing });
  // Scans from before pacman support omit the package manager: they were APT too.
  for (const previous of [aptScan, { ...aptScan, packageManager: undefined }]) {
    const scan = await scanHost(host, failing, later, previous);
    expect(scan.packageManager).toBe('pacman');
    expect(scan.updates).toEqual([]);
    expect(scan.updatesAt).toBeUndefined();
    expect(scan.targets).toEqual([
      { kind: 'host', id: 'host', label: 'Host packages', packages: 0, risks: [], error: 'Arch advisory check failed' },
    ]);
  }
  // The same package manager still keeps its last results.
  const first = await scanHost(host, fake(), now);
  const kept = await scanHost(host, failing, later, first);
  expect(kept.updates).toEqual(first.updates);
  expect(kept.targets[0]?.risks).toEqual(first.targets[0]?.risks ?? []);
});

test('a root login is refused for updates and says why', async () => {
  const first = await scanHost(host, fake(), now);
  const later = new Date(now.getTime() + 86400_000);
  const scan = await scanHost(host, fake([], { checkupdates: { code: 3, stdout: '' } }), later, first);
  expect(scan.updates).toEqual(first.updates);
  expect(scan.warnings).toEqual(['Pacman updates are not checked over a root login. Use an unprivileged login.']);
});

test('only a silent, successful query means no updates', async () => {
  const first = await scanHost(host, fake(), now);
  const later = new Date(now.getTime() + 86400_000);
  // 2 with output, or the script's own failure codes, keep the last updates.
  for (const result of [{ code: 2, stdout: pending }, ...[4, 5, 6, 7, 124].map((code) => ({ code, stdout: '' }))]) {
    const scan = await scanHost(host, fake([], { checkupdates: result }), later, first);
    expect(scan.updates).toEqual(first.updates);
    expect(scan.updatesAt).toBe(first.attemptedAt);
    expect(scan.warnings.join(' ')).toContain('Pacman updates unavailable');
  }
});

test('ignored packages are skipped like checkupdates does', () => {
  const rows = parseCheckupdates('linux 6.18.1-1 -> 6.18.2-1 [ignored]\ngit 2.52.0-1 -> 2.52.1-1\n', []);
  expect(rows.map((u) => u.name)).toEqual(['git']);
  expect(() => parseCheckupdates('git 2.52.0-1 -> 2.52.1-1 [other]', [])).toThrow('Invalid checkupdates row');
});

/**
 * The real update script under `sh`, with fake `checkupdates`, `pacman` and `id` first on PATH and its own TMPDIR.
 * Each fake records what it saw, so the test can check the private directory and that it is gone afterwards.
 */
function script(fakes: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'kw-checkupdates-'));
  const bin = join(dir, 'bin');
  const temp = join(dir, 'tmp');
  mkdirSync(bin);
  mkdirSync(temp);
  for (const [tool, body] of Object.entries(fakes)) {
    writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const result = spawnSync('sh', ['-c', checkupdatesScript, 'checkupdates'], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: temp, LOG: join(dir, 'log') },
  });
  let log = '';
  try {
    log = readFileSync(join(dir, 'log'), 'utf8');
  } catch {}
  const left = readdirSync(temp);
  rmSync(dir, { recursive: true, force: true });
  return { code: result.status, stdout: result.stdout, log, left };
}

// Records the database directory, its mode and owner, and whether the caller's uid owns it.
const sync = `d="$CHECKUPDATES_DB"; m=$(stat -c '%a %u' "$d" 2>/dev/null || stat -f '%Lp %u' "$d"); echo "sync $d $m $(id -u)" >> "$LOG"`;

test('the update script syncs into a private directory, queries it itself and always removes it', () => {
  const rows = 'git 2.52.0-1 -> 2.52.1-1\nlinux 6.18.1-1 -> 6.18.2-1 [ignored]\n';
  const ok = script({
    checkupdates: `${sync}\necho 'stale row'\nexit 2`,
    pacman: `echo "pacman $*" >> "$LOG"\nprintf '${rows}'`,
  });
  expect(ok.code).toBe(0);
  // Only pacman's rows: checkupdates' own output is discarded.
  expect(ok.stdout).toBe(rows);
  const [syncLine = '', pacmanLine = ''] = ok.log.trim().split('\n');
  const [, db = '', mode, owner, uid] = syncLine.split(' ');
  expect(mode).toBe('700');
  expect(owner).toBe(uid);
  expect(db.split('/').slice(-2, -1)[0]).toBe('tmp');
  expect(pacmanLine).toBe(`pacman -Qu --dbpath ${db} --color never`);
  expect(ok.left).toEqual([]);

  // A silent exit 1 from pacman is no updates.
  expect(script({ checkupdates: sync, pacman: 'exit 1' })).toMatchObject({ code: 2, stdout: '', left: [] });
  // A query that complains is not, even though upstream would report "no updates" here.
  const broken = script({
    checkupdates: `${sync}\nexit 2`,
    pacman: `echo "warning: database file for 'core' does not exist" >&2\nexit 1`,
  });
  expect(broken).toMatchObject({ code: 6, stdout: '', left: [] });
  // A failed sync never queries.
  const offline = script({ checkupdates: `${sync}\nexit 1`, pacman: 'echo "pacman $*" >> "$LOG"' });
  expect(offline).toMatchObject({ code: 5, left: [] });
  expect(offline.log).not.toContain('pacman');
  // Other pacman failures are failures too.
  expect(script({ checkupdates: sync, pacman: 'exit 3' })).toMatchObject({ code: 7, left: [] });
});

test('the update script refuses root before it creates or syncs anything', () => {
  const root = script({ id: 'echo 0', checkupdates: sync, pacman: 'echo "pacman $*" >> "$LOG"' });
  expect(root).toMatchObject({ code: 3, stdout: '', log: '', left: [] });
});

test('update rows are unique per package and bounded in number', () => {
  expect(() => parseCheckupdates('git 2.52.0-1 -> 2.52.1-1\ngit 2.52.0-1 -> 2.52.1-1\n', [])).toThrow('Duplicate');
  const rows = (n: number) => Array.from({ length: n }, (_, i) => `pkg${i} 1.0-1 -> 1.1-1`).join('\n');
  expect(parseCheckupdates(rows(updateLimit), [])).toHaveLength(updateLimit);
  expect(() => parseCheckupdates(rows(updateLimit + 1), [])).toThrow('Too many updates');
  // Several fixed advisories for one package are all considered.
  const risks = [
    { name: 'openssl', installed: '4.1.1-1', fixed: '4.1.2-1', severity: 'HIGH' as const, advisories: [] },
    { name: 'openssl', installed: '4.1.1-1', fixed: '4.1.5-1', severity: 'LOW' as const, advisories: [] },
  ];
  expect(parseCheckupdates('openssl 4.1.3-1 -> 4.1.5-1', risks)[0]?.security).toBe(true);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
const never = new AbortController().signal;
const env = { PATH: '/usr/bin:/bin' };

test('a local command runs in its own group, and the deadline or a cancel ends its children too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-runner-'));
  try {
    // The shell starts a child and waits: killing only the shell would leave the sleep behind.
    const background = (file: string) => ['-c', `sleep 30 & echo $! > ${file}; wait`];
    const late = await execute('sh', background(join(dir, 'a')), env, 300, never);
    expect(late).toEqual({ code: -1, stdout: '' });
    await settle();
    expect(alive(Number(readFileSync(join(dir, 'a'), 'utf8')))).toBe(false);

    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 300);
    expect(await execute('sh', background(join(dir, 'b')), env, 60_000, cancel.signal)).toEqual({
      code: -1,
      stdout: '',
    });
    await settle();
    expect(alive(Number(readFileSync(join(dir, 'b'), 'utf8')))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a local command keeps its exit code and stdout, and too much output is a failure', async () => {
  expect(await execute('sh', ['-c', 'echo rows; exit 2'], env, 5000, never)).toEqual({ code: 2, stdout: 'rows\n' });
  expect(await execute('sh', ['-c', 'head -c 17000000 /dev/zero'], env, 5000, never)).toEqual({ code: -1, stdout: '' });
  expect((await execute('/nonexistent/tool', [], env, 5000, never)).code).toBe(-1);
});

test('the update script still removes its private directory when the local deadline hits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-deadline-'));
  try {
    const bin = join(dir, 'bin');
    const temp = join(dir, 'tmp');
    mkdirSync(bin);
    mkdirSync(temp);
    // A sync that hangs, as on a stalled mirror.
    writeFileSync(join(bin, 'checkupdates'), '#!/bin/sh\nsleep 30\n');
    chmodSync(join(bin, 'checkupdates'), 0o755);
    const run = execute(
      'sh',
      ['-c', checkupdatesScript, 'checkupdates'],
      { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: temp },
      500,
      never,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(readdirSync(temp)).toHaveLength(1);
    expect(await run).toEqual({ code: -1, stdout: '' });
    await settle();
    expect(readdirSync(temp)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
