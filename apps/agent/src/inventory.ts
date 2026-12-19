/**
 * Opt-in inventory (`inventory:` in the agent config): systemd units and timers, and code locations (git repos and
 * `.keepwatch-app` markers) under a few scan roots. Sent every ten minutes with a content hash, never with every
 * report. Never file contents, env, command lines or labels: a unit gives its name, state, working directory and the
 * path of its first `ExecStart`; a repo gives its root commit, canonical remote (host/owner/name, no credentials),
 * branch, last commit time and whether tracked files changed.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CodeLocation, Inventory, InventorySource, Unit } from './report';
import type { Platform, Run, RunResult } from './run';

export interface InventoryConfig {
  units: boolean;
  composeDirs: boolean;
  /** Scan roots, `~` expanded. Undefined: locations are off. */
  roots?: string[];
}

/** Where people keep code when nobody said otherwise. Owners should set `roots`: folder names vary. */
export const defaultRoots: Record<Platform, string[]> = {
  darwin: ['~/Developer', '~/Projects', '~/src', '~/code'],
  linux: ['~/src', '~/code', '~/projects', '/opt', '/srv', '/www'],
};

export const inventoryEveryMs = 10 * 60_000;
/** Bounds for one scan. */
export const limits = { depth: 2, locations: 500, units: 400, budgetMs: 30_000, gitConcurrency: 4 };

const expand = (path: string, home = homedir()) =>
  path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;

/**
 * `inventory:` from the agent config, or undefined when it is off (the default). Throws on a malformed block, so a
 * typo doesn't silently turn it off.
 *
 *   inventory:
 *     units: true
 *     compose_dirs: true
 *     locations:              # or `locations: true` for the platform defaults
 *       roots: [~/src, /srv]
 */
export function parseInventoryConfig(
  value: unknown,
  platform: Platform,
  home = homedir(),
): InventoryConfig | undefined {
  if (value === undefined || value === null || value === false) return;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('inventory: use a map.');
  const block = value as Record<string, unknown>;
  for (const key of Object.keys(block))
    if (!['units', 'compose_dirs', 'locations'].includes(key))
      throw new Error('inventory: only units, compose_dirs and locations can be set.');
  const flag = (key: string) => {
    const v = block[key];
    if (v !== undefined && typeof v !== 'boolean') throw new Error(`inventory.${key}: use true or false.`);
    return v === true;
  };
  let roots: string[] | undefined;
  const locations = block.locations;
  if (locations === true) roots = defaultRoots[platform];
  else if (locations && typeof locations === 'object' && !Array.isArray(locations)) {
    const list = (locations as Record<string, unknown>).roots ?? defaultRoots[platform];
    const keys = Object.keys(locations);
    if (keys.some((k) => k !== 'roots')) throw new Error('inventory.locations: only roots can be set.');
    if (!Array.isArray(list) || list.length > 32 || list.some((r) => typeof r !== 'string'))
      throw new Error('inventory.locations.roots: use a list of up to 32 paths.');
    roots = list as string[];
  } else if (locations !== undefined && locations !== false)
    throw new Error('inventory.locations: use true or a map with roots.');
  const expanded = roots?.map((root) => {
    const path = expand(root.trim(), home);
    if (!path.startsWith('/') || path.includes('\n') || path.split('/').includes('..'))
      throw new Error('inventory.locations.roots: use absolute paths or ~/ paths.');
    return resolve(path);
  });
  return { units: flag('units'), composeDirs: flag('compose_dirs'), roots: expanded && [...new Set(expanded)] };
}

/* -------------------------------------------------------------- systemd */

export const unitListArgv = (user: boolean) => [
  'systemctl',
  ...(user ? ['--user'] : []),
  'list-units',
  '--all',
  '--type=service,timer',
  '--no-legend',
  '--plain',
  '--no-pager',
];
export const unitShowArgv = (user: boolean, names: string[]) => [
  'systemctl',
  ...(user ? ['--user'] : []),
  'show',
  '--no-pager',
  '--property=Id,ActiveState,SubState,UnitFileState,WorkingDirectory,ExecStart,Triggers',
  '--',
  ...names,
];

const unitName = /^[\w@.:\\-]{1,200}\.(?:service|timer)$/;
/** Plumbing every machine has: never part of an app. */
const noise =
  /^(?:systemd-|dbus|getty@|serial-getty@|autovt@|user@|user-runtime-dir@|modprobe@|emergency|rescue|kmod-|plymouth|initrd-|dracut-|console-|ldconfig|polkit|sys-)/;

/** `list-units --plain --no-legend`: unit, load, active, sub, description. Loaded units only. */
export function parseUnitList(stdout: string): string[] {
  return stdout.split('\n').flatMap((line) => {
    const [name, load] = line.trim().split(/\s+/);
    return name && load === 'loaded' && unitName.test(name) && !noise.test(name) ? [name] : [];
  });
}

const absolute = (value: string | undefined) =>
  value && /^\/[^\0\r\n]{0,510}$/.test(value) && !value.split('/').includes('..') ? value : undefined;

/**
 * `systemctl show` blocks, one per unit, split by a blank line. Only the first `ExecStart`'s `path=` is kept, never
 * its argv. A unit that is neither active nor enabled and has no working directory is left out: it is noise.
 */
export function parseUnitShow(stdout: string, scope: Unit['scope']): Unit[] {
  return stdout.split(/\n\s*\n/).flatMap((block) => {
    const props = new Map<string, string>();
    for (const line of block.split('\n')) {
      const at = line.indexOf('=');
      if (at > 0 && !props.has(line.slice(0, at))) props.set(line.slice(0, at), line.slice(at + 1));
    }
    const name = props.get('Id');
    if (!name || !unitName.test(name)) return [];
    const state = props.get('ActiveState')?.slice(0, 20) || 'unknown';
    const enabled = props.get('UnitFileState')?.slice(0, 20) || undefined;
    const workingDirectory = absolute(props.get('WorkingDirectory')?.replace(/^[!-]+/, ''));
    const exec = absolute(/^\{ path=([^ ;]+) ;/.exec(props.get('ExecStart') ?? '')?.[1]);
    const triggers = props
      .get('Triggers')
      ?.split(' ')
      .find((t) => unitName.test(t));
    if (state !== 'active' && enabled !== 'enabled' && !workingDirectory) return [];
    // Desktop autostart entries the session generates: never an app's.
    if (enabled === 'generated' && name.startsWith('app-')) return [];
    return [
      {
        name,
        scope,
        state,
        sub: props.get('SubState')?.slice(0, 20) || undefined,
        enabled,
        workingDirectory,
        exec,
        triggers: name.endsWith('.timer') ? triggers : undefined,
      },
    ];
  });
}

const ok = (result: RunResult): result is Extract<RunResult, { ok: true }> => result.ok && result.code === 0;
const why = (result: RunResult) => (result.ok ? `exit ${result.code}` : result.reason);

/** System units, then the agent user's own (as root there are none to read). */
export async function readUnits(run: Run, root: boolean): Promise<{ units: Unit[]; skipped: string[] }> {
  const units: Unit[] = [];
  const skipped: string[] = [];
  for (const user of root ? [false] : [false, true]) {
    const list = await run(unitListArgv(user));
    if (!ok(list)) {
      skipped.push(`${user ? 'user' : 'system'} ${why(list)}`);
      continue;
    }
    const names = parseUnitList(list.stdout).slice(0, limits.units);
    if (!names.length) continue;
    const show = await run(unitShowArgv(user, names));
    if (ok(show)) units.push(...parseUnitShow(show.stdout, user ? 'user' : 'system'));
    else skipped.push(`${user ? 'user' : 'system'} ${why(show)}`);
  }
  return { units: units.sort((a, b) => a.name.localeCompare(b.name)).slice(0, limits.units), skipped };
}

/* ------------------------------------------------------------ locations */

/** Folders never worth walking into. Hidden folders are skipped too. */
const skipDirs = new Set(['node_modules', 'vendor', 'target', 'dist', 'build', '__pycache__', 'venv', 'lost+found']);
const markerFile = '.keepwatch-app';
const markerId = /^[\w.:@/-]{1,180}$/;

interface Found {
  path: string;
  root: string;
  git: boolean;
  marker?: string;
  /** Owner of `.git`: git runs as that user, or not at all. */
  gitOwner?: number;
}

/** What the walk needs from the file system. Swappable for tests. */
export interface WalkFs {
  lstat(path: string): Promise<{ dev: number; uid: number; isDirectory(): boolean; isFile(): boolean }>;
  readdir(path: string): Promise<{ name: string; isDirectory(): boolean }[]>;
  readMarker(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
}

export const walkFs: WalkFs = {
  lstat: (path) => lstat(path),
  readdir: (path) => readdir(path, { withFileTypes: true }),
  readMarker: async (path) => (await readFile(path, 'utf8')).slice(0, 256),
  realpath: (path) => realpath(path),
};

async function probe(fs: WalkFs, path: string) {
  const git = await fs.lstat(join(path, '.git')).catch(() => undefined);
  const marker = await fs
    .lstat(join(path, markerFile))
    .then((s) => (s.isFile() ? fs.readMarker(join(path, markerFile)) : undefined))
    .catch(() => undefined);
  const id = marker?.trim();
  return {
    git: Boolean(git && (git.isDirectory() || git.isFile())),
    gitOwner: git?.uid,
    marker: id && markerId.test(id) && !id.split('/').includes('..') ? id : undefined,
  };
}

/**
 * Git repos and marker folders under `roots`, at most `depth` levels down. A location is never walked into, nor is a
 * hidden folder, a symlink or a folder on another file system than its root. Stops at `max` or at `deadline`.
 */
export async function findLocations(
  roots: string[],
  options: { deadline: number; fs?: WalkFs; depth?: number; max?: number; now?: () => number },
): Promise<{ found: Found[]; truncated: boolean }> {
  const fs = options.fs ?? walkFs;
  const depth = options.depth ?? limits.depth;
  const max = options.max ?? limits.locations;
  const now = options.now ?? Date.now;
  const found: Found[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const root of roots) {
    const top = await fs.realpath(root).catch(() => undefined);
    const info = top ? await fs.lstat(top).catch(() => undefined) : undefined;
    if (!top || !info?.isDirectory()) continue;
    const queue: [string, number][] = [[top, 0]];
    while (queue.length) {
      if (found.length >= max || now() > options.deadline) {
        truncated = true;
        break;
      }
      const [path, level] = queue.shift() as [string, number];
      if (seen.has(path)) continue;
      seen.add(path);
      const here = await probe(fs, path);
      if (here.git || here.marker) {
        found.push({ path, root, ...here });
        continue;
      }
      if (level >= depth) continue;
      const entries = await fs.readdir(path).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || skipDirs.has(entry.name)) continue;
        const child = join(path, entry.name);
        const childInfo = await fs.lstat(child).catch(() => undefined);
        if (childInfo?.isDirectory() && childInfo.dev === info.dev) queue.push([child, level + 1]);
      }
    }
    if (truncated) break;
  }
  return { found, truncated };
}

/**
 * `host/owner/name` for a remote URL, the form T3 Code and forges use as a repo key: lower-case host, no user,
 * password, port, scheme or `.git`. Undefined for local paths and anything odd.
 */
export function canonicalRemote(url: string): string | undefined {
  const value = url.trim();
  let host: string | undefined;
  let path: string | undefined;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(value);
  if (!value.includes('://') && scp) [, host, path] = scp;
  else {
    const parsed = URL.parse(value);
    if (!parsed || !/^(?:https?|ssh|git):$/.test(parsed.protocol)) return;
    host = parsed.hostname;
    path = decodeURIComponent(parsed.pathname);
  }
  const clean = path
    ?.replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/, '')
    .replace(/^~/, '');
  const key = host && clean ? `${host.toLowerCase()}/${clean}` : undefined;
  return key && /^[\w.-]+(?:\/[\w.@~+-]+){1,6}$/.test(key) && key.length <= 200 ? key : undefined;
}

/** Git with nothing from the repo that could run a program while reading: no fsmonitor, no optional locks. */
export const gitArgv = (git: string, path: string, args: string[]) => [
  git,
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-C',
  path,
  ...args,
];

export interface GitRunner {
  /** The git binary from the trusted system directories, or undefined when git isn't installed. */
  git?: string;
  /** The agent's own user id. */
  uid: number;
  platform: Platform;
}

/**
 * How to run git for a repo: as its owner, never as anyone else. A repo's config can name programs (filters, hooks)
 * that `git status` may start, so git runs as the agent's own user only for the agent's own repos. As root on Linux it
 * runs as the repo's owner through `setpriv`; elsewhere a repo of another user gets no git fields.
 */
export function gitCommand(runner: GitRunner, path: string, owner: number | undefined, args: string[]) {
  if (!runner.git || owner === undefined) return;
  // The runner finds `git` (or `setpriv`) in the system directories itself; setpriv gets git's absolute path.
  if (owner === runner.uid) return gitArgv('git', path, args);
  if (runner.uid !== 0 || runner.platform !== 'linux') return;
  return [
    'setpriv',
    `--reuid=${owner}`,
    `--regid=${owner}`,
    '--clear-groups',
    '--',
    ...gitArgv(runner.git, path, args),
  ];
}

const hex = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Root commit, remote, branch, last commit time and dirty flag. Each part that fails is left out. */
export async function gitDetails(
  run: Run,
  runner: GitRunner,
  found: Found,
  cache: Map<string, string>,
): Promise<Partial<CodeLocation> & { gitSkipped?: string }> {
  const command = (args: string[]) => gitCommand(runner, found.path, found.gitOwner, args);
  if (!command([])) return { gitSkipped: runner.git ? 'other owner' : 'git not installed' };
  const go = async (args: string[]) => {
    const result = await run(command(args) ?? []);
    return ok(result) ? result.stdout : undefined;
  };
  const [branch, last, remotes, status] = await Promise.all([
    go(['symbolic-ref', '-q', '--short', 'HEAD']),
    go(['log', '-1', '--format=%H %ct']),
    go(['config', '--get-regexp', '^remote\\..*\\.url$']),
    go(['status', '--porcelain', '-uno', '--ignore-submodules']),
  ]);
  const [head, seconds] = last?.trim().split(' ') ?? [];
  let rootCommit = head && cache.get(`${found.path}\n${head}`);
  if (head && !rootCommit) {
    const roots = (await go(['rev-list', '--max-parents=0', 'HEAD']))?.trim().split('\n');
    rootCommit = roots?.at(-1);
    if (rootCommit && hex.test(rootCommit)) cache.set(`${found.path}\n${head}`, rootCommit);
  }
  const urls = (remotes ?? '').split('\n').flatMap((line) => {
    const [key, url] = line.split(' ');
    return key && url ? [{ origin: key === 'remote.origin.url', url }] : [];
  });
  const remote = (urls.find((u) => u.origin) ?? urls[0])?.url;
  const time = Number(seconds);
  return {
    rootCommit: rootCommit && hex.test(rootCommit) ? rootCommit : undefined,
    remote: remote ? canonicalRemote(remote) : undefined,
    branch: branch?.trim().slice(0, 120) || undefined,
    lastCommit: Number.isFinite(time) && time > 0 ? new Date(time * 1000).toISOString() : undefined,
    dirty: status === undefined ? undefined : status.trim() !== '',
  };
}

/** Runs `work` on each item with at most `limit` in flight, stopping new work at `deadline`. */
async function pool<T, R>(items: T[], limit: number, deadline: number, work: (item: T) => Promise<R>) {
  const out: (R | undefined)[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && Date.now() < deadline) {
        const at = next++;
        out[at] = await work(items[at] as T);
      }
    }),
  );
  return out;
}

/** The hash covers everything but the time, so an unchanged host sends a hash only. */
export function inventoryHash(inventory: Omit<Inventory, 'at' | 'hash'>) {
  return createHash('sha256').update(JSON.stringify(inventory)).digest('hex').slice(0, 32);
}

export interface ScanOptions {
  run: Run;
  config: InventoryConfig;
  platform: Platform;
  uid: number;
  git?: string;
  now?: () => Date;
  fs?: WalkFs;
  budgetMs?: number;
  /** Root commits by path and HEAD, kept between scans. */
  cache?: Map<string, string>;
}

/** One inventory scan within the time budget. Never throws: what failed is listed under `skipped`. */
export async function scanInventory(options: ScanOptions): Promise<Inventory> {
  const started = Date.now();
  const deadline = started + (options.budgetMs ?? limits.budgetMs);
  const skipped: { source: InventorySource; reason: string }[] = [];
  let units: Unit[] | undefined;
  if (options.config.units) {
    if (options.platform !== 'linux') skipped.push({ source: 'units', reason: 'Linux only' });
    else {
      const read = await readUnits(options.run, options.uid === 0).catch(() => ({ units: [], skipped: ['failed'] }));
      units = read.units;
      for (const reason of read.skipped) skipped.push({ source: 'units', reason: reason.slice(0, 120) });
    }
  }
  let locations: CodeLocation[] | undefined;
  let truncated = false;
  const roots = options.config.roots;
  if (roots) {
    const walked = await findLocations(roots, { deadline, fs: options.fs }).catch(() => ({
      found: [],
      truncated: true,
    }));
    truncated = walked.truncated;
    const runner: GitRunner = { git: options.git, uid: options.uid, platform: options.platform };
    const cache = options.cache ?? new Map<string, string>();
    let gitSkips = 0;
    const details = await pool(walked.found, limits.gitConcurrency, deadline, async (found) => {
      if (!found.git) return {};
      const git = await gitDetails(options.run, runner, found, cache).catch(() => ({ gitSkipped: 'failed' }));
      if (git.gitSkipped) gitSkips++;
      return git;
    });
    if (details.some((d) => d === undefined)) truncated = true;
    if (gitSkips) skipped.push({ source: 'git', reason: `${gitSkips} repos not read (other owner or no git)` });
    locations = walked.found.map((found, i) => {
      const { gitSkipped: _skipped, ...git } = details[i] ?? {};
      return { path: found.path, root: found.root, git: found.git, marker: found.marker, ...git };
    });
  }
  const body: Omit<Inventory, 'at' | 'hash'> = {
    roots,
    units,
    locations,
    truncated: truncated || undefined,
    skipped: skipped.length ? skipped : undefined,
  };
  return { at: (options.now?.() ?? new Date()).toISOString(), hash: inventoryHash(body), ...body };
}

/**
 * When to scan and what to attach: the whole inventory after a change, when the server asks for it or once an hour,
 * else only its time and hash. `sent` and `resend` follow each report's answer.
 */
export class InventorySchedule {
  private last?: Inventory;
  private lastFullAt = Number.NEGATIVE_INFINITY;
  private acked?: string;
  private scanning?: Promise<void>;
  private nextAt = 0;

  constructor(
    private readonly scan: () => Promise<Inventory>,
    private readonly everyMs = inventoryEveryMs,
  ) {}

  /** Starts a scan in the background when one is due. Never blocks a report. */
  tick(now = Date.now()) {
    if (this.scanning || now < this.nextAt) return;
    this.nextAt = now + this.everyMs;
    this.scanning = this.scan()
      .then((inventory) => {
        this.last = inventory;
      })
      .catch(() => {})
      .finally(() => {
        this.scanning = undefined;
      });
  }

  /** Waits for a running scan (tests and `--once`). */
  async settle() {
    await this.scanning;
  }

  /** What the next report carries. */
  attach(now = Date.now()): Inventory | undefined {
    const last = this.last;
    if (!last) return;
    if (last.hash !== this.acked || now - this.lastFullAt >= 6 * this.everyMs) return last;
    return { at: last.at, hash: last.hash };
  }

  /** The server accepted the report that carried `inventory`. */
  sent(inventory: Inventory | undefined, now = Date.now()) {
    if (!inventory) return;
    this.acked = inventory.hash;
    if (inventory.locations || inventory.units || inventory.roots) this.lastFullAt = now;
  }

  /** The server didn't know the hash it got: send everything next time. */
  resend() {
    this.acked = undefined;
  }
}
