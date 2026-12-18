import type { ScanTarget, SecurityScan } from '@keepwatch/shared';
import { z } from 'zod';
import { runningApps } from './apps';
import { archLike, archPackages, archReboot, archUpdates, RootLogin } from './arch';
import type { ScanHost } from './config';
import { parseImages, parsePackages, parseUpdates, template } from './parse';
import type { Run } from './runner';

const maxAge = 48 * 3600_000;
const scanner = ['--quiet', '--config=', '--disable-telemetry', '--skip-version-check', '--timeout', '14m'];
const skip = [
  '/home',
  '/root',
  '/run',
  '/proc',
  '/sys',
  '/dev',
  '/mnt',
  '/media',
  '/boot',
  '/tmp',
  '/snap',
  '/var/tmp',
  '/var/log',
  '/var/spool',
  '/var/cache',
  '/var/snap',
  '/var/backups',
  '/var/lib/docker',
  '/var/lib/containerd',
  '/var/lib/lxc',
  '/var/lib/vz',
  '/var/lib/plexmediaserver/Library',
];

type Target = Pick<ScanTarget, 'kind' | 'id' | 'label' | 'containers'> & { path?: string };

function scanArgs({ kind, id, path }: Target) {
  const [mode, options, input] =
    kind === 'image'
      ? (['image', ['--image-src', 'docker'], id] as const)
      : kind === 'app'
        ? (['fs', ['--include-dev-deps'], path ?? ''] as const)
        : (['rootfs', ['--skip-dirs', skip.join(',')], '/'] as const);
  return [
    'trivy',
    mode,
    ...scanner,
    '--offline-scan',
    '--skip-db-update',
    '--ignorefile=',
    '--parallel',
    '2',
    '--scanners',
    'vuln',
    '--format',
    'template',
    '--template',
    template,
    ...(kind === 'app' ? [] : ['--exit-on-eol', '12']),
    ...options,
    input,
  ];
}

async function output(run: Run, ...args: string[]) {
  const result = await run(args);
  if (result.code !== 0) throw new Error('Command failed');
  return result.stdout.trim();
}

/** Some distributions maintain this link after a kernel upgrade. It does not guarantee GRUB's next selection. */
export async function bootKernel(run: Run) {
  const link = await output(run, 'readlink', '-e', '/boot/vmlinuz').catch(() => '');
  return /^\/boot\/vmlinuz-([a-zA-Z0-9.+_-]{1,100})$/.exec(link)?.[1];
}

async function database(run: Run, now: number) {
  await output(run, 'trivy', 'image', ...scanner, '--download-db-only');
  const { VulnerabilityDB } = JSON.parse(await output(run, 'trivy', 'version', '--config=', '--format', 'json'));
  const at = Date.parse(VulnerabilityDB?.UpdatedAt);
  if (!Number.isFinite(at) || at > now + 3600_000 || now - at > maxAge) throw new Error('Old vulnerability database');
  return new Date(at).toISOString();
}

async function inventory(run: Run) {
  const ids = (await output(run, 'docker', 'ps', '--no-trunc', '--quiet')).split('\n').filter(Boolean);
  if (!ids.length) return '';
  if (ids.length > 1024 || !ids.every((id) => /^[0-9a-f]{64}$/.test(id))) throw new Error('Invalid containers');
  const lines = await output(
    run,
    'docker',
    'inspect',
    '--type',
    'container',
    '--format',
    '{{.Name}}\t{{.Image}}\t{{.Config.Image}}',
    ...ids,
  );
  if (lines.split('\n').length !== ids.length) throw new Error('Incomplete Docker inventory');
  return lines;
}

const dockerVersion = (run: Run) => output(run, 'docker', 'version', '--format', '{{.Server.Version}}');
const imageBundle = z.object({
  version: z.string().regex(/^[a-zA-Z0-9.+_-]{1,80}$/),
  updated: z.iso.datetime(),
  inventory: z.string(),
  results: z.record(z.string(), z.object({ code: z.number().int(), stdout: z.string() })),
});

/** Optional socket-activated helper. No input is read, and only the fixed Trivy template reaches the client. */
export async function imageReport(run: Run) {
  const version = await dockerVersion(run);
  const lines = await inventory(run);
  const updated = await database(run, Date.now());
  const results: Record<string, Awaited<ReturnType<Run>>> = {};
  let remaining = 12 * 1024 * 1024;
  for (const image of parseImages(lines)) {
    const result = await run(scanArgs(image));
    if (result.code !== 0 && result.code !== 12) continue;
    remaining -= Buffer.byteLength(result.stdout);
    if (remaining < 0) break;
    results[image.id] = result;
  }
  return { version, updated, inventory: lines, results };
}

async function updates(run: Run, scan: SecurityScan, now: number) {
  scan.updates = parseUpdates(await output(run, 'apt', 'list', '--upgradable'));
  scan.updatesAt = scan.attemptedAt;
  // APT runs independently. Reading old lists must never count as proof the server is current.
  const stamp = await output(run, 'stat', '-c', '%Y', '/var/lib/apt/periodic/update-success-stamp').catch(() => '');
  const age = now - Number(stamp) * 1000;
  if (!stamp || !Number.isFinite(age) || age < -300_000 || age > maxAge)
    scan.warnings.push(
      'APT indexes are over 48 hours old or their last refresh is unknown. Check the host’s update timer.',
    );
}

/** Only a current advisory check can classify security updates. Stale advisories would mislabel fresh candidates. */
async function pacmanUpdates(run: Run, scan: SecurityScan, host: ScanTarget) {
  scan.updates = await archUpdates(run, host.error ? [] : host.risks);
  scan.updatesAt = scan.attemptedAt;
  if (host.error && scan.updates.length)
    scan.warnings.push('Pacman updates are not classified as security updates without a current arch-audit check.');
}

/** Trivy has no Arch Linux data. arch-audit reads the Arch Security Team tracker and the local package database. */
async function archHost(run: Run, scan: SecurityScan, previous?: SecurityScan): Promise<ScanTarget> {
  const target: Target = { kind: 'host', id: 'host', label: 'Host packages' };
  try {
    const { packages, risks, truncated } = await archPackages(run);
    if (truncated)
      scan.warnings.push('arch-audit returned more advisories than Keepwatch keeps. Only the first part is shown.');
    return { ...target, checkedAt: scan.attemptedAt, packages, risks };
  } catch {
    scan.warnings.push(
      'arch-audit is unavailable or failed. Install it from the Arch repositories and allow access to security.archlinux.org.',
    );
    return failed(target, previous, 'Arch advisory check failed');
  }
}

function failed(target: Target, previous: SecurityScan | undefined, error: string): ScanTarget {
  const { path: _path, ...summary } = target;
  const last = previous?.targets.find((t) => t.kind === target.kind && t.id === target.id);
  return { packages: 0, risks: [], ...last, ...summary, error };
}

/** Each source can fail independently. Retain last known issues until a successful check replaces them. */
export async function scanHost(config: ScanHost, run: Run, now: Date, previous?: SecurityScan): Promise<SecurityScan> {
  const attemptedAt = now.toISOString();
  const scan: SecurityScan = {
    hostId: config.host_id,
    attemptedAt,
    targets: [],
    warnings: [],
    updates: previous?.updates ?? [],
    updatesAt: previous?.updatesAt,
  };
  let arch = previous?.packageManager === 'pacman';
  try {
    scan.kernel = (await output(run, 'uname', '-r')).slice(0, 100);
    scan.bootKernel = await bootKernel(run);
    const release = await output(run, 'cat', '/etc/os-release');
    scan.os = /^PRETTY_NAME=["']?([^"'\n]+)/m.exec(release)?.[1]?.slice(0, 100);
    arch = archLike(release);
    if (!scan.kernel || !scan.os) throw new Error('Incomplete versions');
    if (arch) scan.reboot = await archReboot(run, scan.kernel);
    else {
      const reboot = await run(['test', '-f', '/var/run/reboot-required']);
      if (reboot.code !== 0 && reboot.code !== 1) throw new Error('Incomplete versions');
      scan.reboot = reboot.code === 0;
    }
  } catch {
    scan.reboot = previous?.reboot;
    scan.warnings.push('Could not read server versions or reboot status. Check access to the host.');
  }
  scan.packageManager = arch ? 'pacman' : 'apt';
  let prior = previous;
  // Scans from before pacman support have no package manager: they were APT.
  if (previous && (previous.packageManager ?? 'apt') !== scan.packageManager) {
    // The host was rebuilt with another package manager. Its old updates and host advisories no longer apply.
    scan.updates = [];
    delete scan.updatesAt;
    prior = { ...previous, targets: previous.targets.filter((t) => t.kind !== 'host') };
  }
  const archTarget = arch ? await archHost(run, scan, prior) : undefined;
  try {
    if (archTarget) await pacmanUpdates(run, scan, archTarget);
    else await updates(run, scan, now.getTime());
  } catch (e) {
    scan.warnings.push(
      e instanceof RootLogin
        ? 'Pacman updates are not checked over a root login. Use an unprivileged login.'
        : archTarget
          ? 'Pacman updates unavailable. Install pacman-contrib for checkupdates and check mirror access.'
          : 'APT updates unavailable. Check package sources or use the system package manager.',
    );
  }

  const targets: Target[] = [
    { kind: 'host', id: 'host', label: 'Host packages' },
    ...config.apps.map(({ name, path }): Target => ({ kind: 'app', id: name, label: name, path })),
  ];
  if (config.app_roots?.length && !config.ssh) {
    try {
      const active = (await runningApps(config.app_roots)).filter((app) => !targets.some((t) => t.path === app.path));
      if (active.length > 64)
        scan.warnings.push('More than 64 running applications detected. Only the first 64 were checked.');
      targets.push(...active.slice(0, 64));
    } catch {
      scan.warnings.push('Could not check running applications. Verify the configured project directories.');
      for (const target of prior?.targets ?? [])
        if (target.kind === 'app' && target.id.startsWith('running:'))
          scan.targets.push({ ...target, error: 'Application discovery unavailable' });
    }
  }
  let bundle: z.infer<typeof imageBundle> | undefined;
  if (config.docker) {
    try {
      if (config.docker === 'socket') {
        const result = await output(run, 'nc', '-d', '-U', '/run/keepwatch-images.sock');
        bundle = imageBundle.parse(JSON.parse(result));
        const age = now.getTime() - Date.parse(bundle.updated);
        if (age > maxAge || age < -3600_000) throw new Error('Invalid image database age');
        scan.docker = bundle.version;
        targets.push(...parseImages(bundle.inventory));
      } else {
        scan.docker = (await dockerVersion(run)).slice(0, 80);
        targets.push(...parseImages(await inventory(run)));
      }
    } catch {
      scan.warnings.push('Could not list running Docker images. Check Docker access.');
      for (const target of prior?.targets ?? [])
        if (target.kind === 'image') scan.targets.push({ ...target, error: 'Docker inventory unavailable' });
    }
  }
  const trivy = targets.some((t) => !(t.kind === 'host' && archTarget) && !(t.kind === 'image' && bundle));
  try {
    if (trivy) scan.databaseAt = await database(run, now.getTime());
  } catch {
    scan.warnings.push(
      'Trivy or its current advisory database is unavailable. Check the installation and database download.',
    );
  }

  // Serial scans avoid competing for the cache lock or saturating a small host.
  let remainingBytes = 32 * 1024 * 1024;
  for (const target of targets) {
    const { path: _path, ...summary } = target;
    if (target.kind === 'host' && archTarget) {
      scan.targets.push(archTarget);
      continue;
    }
    const viaSocket = target.kind === 'image' && bundle;
    if (!scan.databaseAt && !viaSocket) {
      scan.targets.push(failed(target, prior, 'No current advisory database'));
      continue;
    }
    if (remainingBytes <= 0) {
      scan.targets.push(failed(target, prior, 'Scan output limit reached'));
      continue;
    }
    try {
      const result = viaSocket ? viaSocket.results[target.id] : await run(scanArgs(target));
      if (!result) throw new Error('Image scan unavailable');
      remainingBytes -= Buffer.byteLength(result.stdout);
      if (remainingBytes < 0) throw new Error('Scan output limit reached');
      if (result.code !== 0 && result.code !== 12) throw new Error('Scan failed');
      const { packages, osPackages, risks } = parsePackages(result.stdout);
      if (!packages || (target.kind === 'host' && !osPackages)) {
        scan.targets.push(failed(target, prior, 'No supported package inventory detected'));
        continue;
      }
      scan.targets.push({ ...summary, checkedAt: attemptedAt, packages, risks, eol: result.code === 12 });
    } catch {
      scan.targets.push(failed(target, prior, 'Package scan failed or returned incomplete data'));
    }
  }
  return scan;
}
