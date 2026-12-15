import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { archLike, parseArchAudit, parseCheckupdates, parseInstalled } from '../src/security/arch';
import { scanFindings } from '../src/security/findings';
import type { Run } from '../src/security/runner';
import { scanHost } from '../src/security/scan';

// Recorded on an Arch-based host: arch-audit 0.2.0 `--json` (subset) and checkupdates (package names scrubbed).
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const audit = fixture('arch-audit.json');
const pacman = fixture('pacman-q.txt');
const pending = fixture('checkupdates.txt');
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

const now = new Date('2026-12-10T09:00:00Z');
const host = { host_id: 'lab:arch', docker: false, apps: [] };
const release = 'NAME="Omarchy"\nPRETTY_NAME="Omarchy"\nID=omarchy\nID_LIKE=arch\n';
const ok = (stdout = '') => ({ code: 0, stdout });

function fake(calls: string[][] = [], overrides: Record<string, { code: number; stdout: string }> = {}): Run {
  return async (args) => {
    calls.push(args);
    const [tool] = args;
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
});

test('maps Arch advisory groups to packages with installed versions, severities, AVG and CVE ids', () => {
  const risks = parseArchAudit(audit, installed);
  expect(risks.every((r) => !r.fixed)).toBe(true);
  expect(risks.find((r) => r.name === 'pam')).toEqual({
    name: 'pam',
    installed: '1.7.3-1',
    severity: 'HIGH',
    advisories: ['AVG-2901', 'CVE-2025-6020'],
  });
  // Different severities for one package stay separate rows. Unknown sorts last.
  expect(risks.filter((r) => r.name === 'libtiff').map((r) => r.severity)).toEqual(['MEDIUM', 'UNKNOWN']);
  expect(risks.find((r) => r.severity === 'UNKNOWN')?.advisories).toContain('AVG-2842');
  expect(risks.filter((r) => r.name === 'openssl').map((r) => r.severity)).toEqual(['MEDIUM', 'LOW']);

  const fixed = parseArchAudit(withFix, installed);
  expect(fixed[0]).toEqual({
    name: 'openssl',
    installed: '4.1.1-1',
    fixed: '4.1.2-1',
    severity: 'HIGH',
    advisories: ['AVG-9001', 'CVE-2026-1001'],
  });
  // A fix still in [testing] is not available to a stable system yet.
  const testing = JSON.stringify([{ ...fixedOpenssl, status: 'Testing' }]);
  expect(parseArchAudit(testing, installed)[0]?.fixed).toBeUndefined();
  expect(parseArchAudit('[]', installed)).toEqual([]);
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
  ])
    expect(() => parseArchAudit(output, installed)).toThrow();
  expect(() => parseInstalled('openssl')).toThrow();
  expect(() => parseInstalled('openssl 1.0 extra')).toThrow();
  expect(() => parseCheckupdates('openssl 1.0 => 1.1', [])).toThrow();
});

test('checkupdates candidates that fix an Arch advisory are security updates and sort first', () => {
  const updates = parseCheckupdates(pending, parseArchAudit(withFix, installed));
  expect(updates.map((u) => [u.name, u.security, u.candidate])).toEqual([
    ['openssl', true, '4.1.2-1'],
    ['git', false, '2.52.1-1'],
    ['yt-dlp', false, '2026.12.12-1'],
  ]);
  // A package with only unfixed advisories gets no security label from an unrelated update.
  expect(parseCheckupdates(pending, parseArchAudit(audit, installed)).some((u) => u.security)).toBe(false);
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
  // Nothing that syncs or changes the system database.
  expect(calls.flat().join(' ')).not.toMatch(/-S|-U|-R|--sync|--upgrade|--download|--refresh|install/);
  const findings = scanFindings(scan, 'a');
  const advisories = findings.find((f) => f.id.endsWith('advisories'));
  expect(advisories?.basedOn).toContain('1 pacman security updates');
  expect(advisories?.basedOn.join(' ')).toContain('openssl 4.1.1-1 → 4.1.2-1 · AVG-9001');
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

test('a missing arch-audit or checkupdates is a coverage gap that keeps the last known results', async () => {
  const first = await scanHost(host, fake(), now);
  const later = new Date(now.getTime() + 86400_000);
  const missing = { code: -1, stdout: '' };
  const scan = await scanHost(host, fake([], { 'arch-audit': missing, checkupdates: missing }), later, first);
  expect(scan.targets[0]).toMatchObject({ error: 'Arch advisory check failed', checkedAt: first.attemptedAt });
  expect(scan.targets[0]?.risks).toEqual(first.targets[0]?.risks ?? []);
  expect(scan.updates).toEqual(first.updates);
  expect(scan.updatesAt).toBe(first.attemptedAt);
  expect(scan.warnings.join(' ')).toMatch(/arch-audit.*pacman-contrib/);
  expect(scanFindings(scan, 'b').some((f) => f.id.endsWith('coverage'))).toBe(true);

  const none = await scanHost(host, fake([], { checkupdates: { code: 2, stdout: '' } }), later, first);
  expect(none.updates).toEqual([]);
  expect(none.warnings).toEqual([]);
  const failed = await scanHost(host, fake([], { checkupdates: { code: 1, stdout: '' } }), later, first);
  expect(failed.warnings.join(' ')).toContain('Pacman updates unavailable');
});
