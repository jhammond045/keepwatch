/**
 * Opt-in inventory (`inventory:` in the agent config): systemd units and timers, and code locations (git repos and
 * `.keepwatch-app` markers) under a few scan roots. Sent every ten minutes with a content hash, never with every
 * report. Never file contents, env, command lines or labels: a unit gives its name, state, working directory and the
 * path of its first `ExecStart`; a repo gives its root commit, canonical remote (host/owner/name, no credentials),
 * branch, last commit time and whether tracked files changed (never checked as root: see `gitDetails`).
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import type { CodeLocation, Inventory, InventorySource, Unit } from './report';
import type { Platform, Run, RunResult } from './run';

export interface InventoryConfig {
  units: boolean;
  composeDirs: boolean;
  /** Scan roots, `~` expanded. Undefined: locations are off. */
  roots?: string[];
  /**
   * As root on Linux, whose user units to read too: every lingering user, or the users named. Undefined: none (as a
   * user, the agent reads its own whatever this says).
   */
  userUnits?: 'lingering' | string[];
}

/** A login name the agent will pass to `systemctl --machine=<name>@`: plain lower-case, as `useradd` makes them. */
export const userName = /^[a-z_][a-z0-9_-]{0,31}$/;

/** Where people keep code when nobody said otherwise. Owners should set `roots`: folder names vary. */
export const defaultRoots: Record<Platform, string[]> = {
  darwin: ['~/Developer', '~/Projects', '~/src', '~/code'],
  linux: ['~/src', '~/code', '~/projects', '/opt', '/srv', '/www'],
};

export const inventoryEveryMs = 10 * 60_000;
/** Bounds for one scan. */
export const limits = {
  depth: 2,
  locations: 500,
  units: 400,
  /** Users whose units one scan reads, and units kept per user. */
  users: 32,
  userUnits: 100,
  budgetMs: 30_000,
  gitConcurrency: 4,
  /** Entries read from one folder: a huge folder is cut off, not enumerated. */
  entries: 2000,
};
/** What the server takes for a path: at most 512 characters, absolute, no newline, NUL or `..`. */
const reportable = (path: string) =>
  path.length <= 512 && /^\/[^\0\r\n]*$/.test(path) && !path.split('/').includes('..');

const expand = (path: string, home = homedir()) =>
  path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;

/**
 * `inventory:` from the agent config, or undefined when it is off (the default). Throws on a malformed block, so a
 * typo doesn't silently turn it off.
 *
 *   inventory:
 *     units: true
 *     user_units: lingering   # or a list of user names; false (the default) for none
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
    if (!['units', 'user_units', 'compose_dirs', 'locations'].includes(key))
      throw new Error('inventory: only units, user_units, compose_dirs and locations can be set.');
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
  return {
    units: flag('units'),
    composeDirs: flag('compose_dirs'),
    roots: expanded && [...new Set(expanded)],
    userUnits: parseUserUnits(block.user_units),
  };
}

function parseUserUnits(value: unknown): InventoryConfig['userUnits'] {
  if (value === undefined || value === null || value === false) return;
  if (value === 'lingering') return 'lingering';
  if (
    !Array.isArray(value) ||
    value.length > limits.users ||
    value.some((name) => typeof name !== 'string' || !userName.test(name))
  )
    throw new Error(`inventory.user_units: use false, lingering or a list of up to ${limits.users} user names.`);
  return [...new Set(value as string[])];
}

/* -------------------------------------------------------------- systemd */

/**
 * `machine`: as root, another user's service manager (`--machine=<user>@ --user`), reached through the system bus
 * without that user's environment.
 */
const scopeArgs = (user: boolean, machine?: string) => [
  ...(machine ? [`--machine=${machine}@`] : []),
  ...(user || machine ? ['--user'] : []),
];
export const unitListArgv = (user: boolean, machine?: string) => [
  'systemctl',
  ...scopeArgs(user, machine),
  'list-units',
  '--all',
  '--type=service,timer',
  '--no-legend',
  '--plain',
  '--no-pager',
];
export const unitShowArgv = (user: boolean, names: string[], machine?: string) => [
  'systemctl',
  ...scopeArgs(user, machine),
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
export function parseUnitShow(stdout: string, scope: Unit['scope'], user?: string): Unit[] {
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
        user: scope === 'user' ? user : undefined,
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

/** What reading other users' units needs from the system. Swappable for tests. */
export interface UserUnitsFs {
  /** Names in `/var/lib/systemd/linger/`, at most `max`. */
  lingering(max: number): Promise<string[]>;
  /** True when `/run/user/<uid>` is a folder that user owns: their service manager runs. */
  managerRuns(uid: number): Promise<boolean>;
}

/** The real folders, or others for tests: lingering users' files and the users' runtime folders. */
export const userUnitsFsAt = (lingerDir = '/var/lib/systemd/linger', runDir = '/run/user'): UserUnitsFs => ({
  lingering: async (max) => {
    const dir = await opendir(lingerDir);
    const names: string[] = [];
    try {
      for (let entry = await dir.read(); entry && names.length < max; entry = await dir.read())
        if (entry.isFile()) names.push(entry.name);
    } finally {
      try {
        await dir.close();
      } catch {
        // Already closed.
      }
    }
    return names;
  },
  managerRuns: async (uid) => {
    const info = await lstat(join(runDir, String(uid))).catch(() => undefined);
    return Boolean(info?.isDirectory() && info.uid === uid);
  },
});

export const userUnitsFs = userUnitsFsAt();

export interface UnitScope {
  /** The agent runs as root: system units, then `users`' units through their managers. */
  root: boolean;
  /** As root: whose user units to read (`inventory.user_units`). */
  users?: InventoryConfig['userUnits'];
  /** As root: login name → uid, from passwd. A user it doesn't list is not read. */
  uids?: Map<string, number>;
  /** As a user: the agent's own login name, for its units' `user`. */
  self?: string;
  fs?: UserUnitsFs;
  /** No new user is read after this (epoch ms). */
  deadline?: number;
}

type UnitRead = { units: Unit[]; skipped: string[]; unitUsers?: string[] };

/** One scope's units: list, then `show` the loaded ones. Undefined units: the list or show failed (`skipped` says). */
async function readScope(run: Run, user: boolean, max: number, machine?: string) {
  const label = machine ? `user ${machine}` : user ? 'user' : 'system';
  const list = await run(unitListArgv(user, machine));
  if (!ok(list)) return { skip: `${label} ${why(list)}` };
  const all = parseUnitList(list.stdout);
  const names = all.slice(0, max);
  if (!names.length) return { units: [] };
  const show = await run(unitShowArgv(user, names, machine));
  if (!ok(show)) return { skip: `${label} ${why(show)}` };
  return { units: parseUnitShow(show.stdout, user || machine ? 'user' : 'system', machine), partial: all.length > max };
}

/**
 * System units, then user units. As a user, its own. As root, those of `users` (every lingering user, or a list),
 * each through `systemctl --machine=<user>@ --user`, only for a user passwd lists whose manager runs. Root's own user
 * units (uid 0) only when `users` lists it by name: a lingering root is left out. At most
 * `limits.userUnits` per user and `limits.units` in all, system units first.
 */
export async function readUnits(run: Run, scope: boolean | UnitScope): Promise<UnitRead> {
  const opts: UnitScope = typeof scope === 'boolean' ? { root: scope } : scope;
  const units: Unit[] = [];
  const skipped: string[] = [];
  const unitUsers: string[] = [];
  const system = await readScope(run, false, limits.units);
  if (system.skip) skipped.push(system.skip);
  units.push(...(system.units ?? []));
  if (!opts.root) {
    const own = await readScope(run, true, limits.units);
    if (own.skip) skipped.push(own.skip);
    else if (opts.self) unitUsers.push(opts.self);
    units.push(...(own.units ?? []).map((u) => ({ ...u, user: opts.self })));
  } else if (opts.users) {
    const fs = opts.fs ?? userUnitsFs;
    const wanted =
      opts.users === 'lingering'
        ? (
            await fs.lingering(limits.users * 4).catch(() => {
              skipped.push('lingering users unreadable');
              return [];
            })
          )
            // Root's own manager (uid 0, whatever its name) only when the list names it: lingering leaves it out.
            .filter((name) => userName.test(name) && name !== 'root' && opts.uids?.get(name) !== 0)
            .sort()
        : opts.users;
    let unknown = 0;
    let idle = 0;
    let failed = 0;
    let late = 0;
    let partial = 0;
    for (const user of wanted.slice(0, limits.users)) {
      const uid = opts.uids?.get(user);
      if (uid === undefined) {
        unknown++;
        continue;
      }
      if (opts.deadline !== undefined && Date.now() > opts.deadline) {
        late++;
        continue;
      }
      if (!(await fs.managerRuns(uid).catch(() => false))) {
        idle++;
        continue;
      }
      const read = await readScope(run, true, limits.userUnits, user);
      if (read.skip) {
        failed++;
        continue;
      }
      if (read.partial) partial++;
      else unitUsers.push(user);
      units.push(...(read.units ?? []));
    }
    const over = wanted.length - Math.min(wanted.length, limits.users);
    if (unknown) skipped.push(`${unknown} users not in passwd`);
    if (idle) skipped.push(`${idle} users skipped (no manager running)`);
    if (failed) skipped.push(`${failed} users' units not read`);
    if (late) skipped.push(`${late} users not read (time budget)`);
    if (over) skipped.push(`${over} users over the limit of ${limits.users}`);
    if (partial) skipped.push(`${partial} users with over ${limits.userUnits} units`);
  }
  const order = (u: Unit) => `${u.scope === 'system' ? 0 : 1}\n${u.user ?? ''}\n${u.name}`;
  const sorted = units.sort((a, b) => order(a).localeCompare(order(b)));
  const kept = sorted.slice(0, limits.units);
  // A user some of whose units were cut is no longer read in full: their units can't count as missing.
  const cut = new Set(sorted.slice(limits.units).flatMap((u) => (u.scope === 'user' && u.user ? [u.user] : [])));
  if (sorted.length > limits.units) skipped.push(`${sorted.length - limits.units} units over the limit`);
  const full = unitUsers.filter((user) => !cut.has(user)).sort();
  return { units: kept, skipped, unitUsers: full.length ? full : undefined };
}

/** The agent's own login name when it is a plain one, for its user units. */
export function ownUserName(): string | undefined {
  try {
    const name = userInfo().username;
    return userName.test(name) ? name : undefined;
  } catch {
    return;
  }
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

interface Stat {
  dev: number;
  ino: number;
  uid: number;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** What the walk needs from the file system. Swappable for tests. */
export interface WalkFs {
  lstat(path: string): Promise<Stat>;
  /**
   * Up to `max` entries of the folder at `path`, which must still be the folder `expected` describes (same device and
   * inode, not a symlink): a folder swapped for a symlink after its lstat is not read. `more` when entries were left.
   */
  readdir(
    path: string,
    expected: Pick<Stat, 'dev' | 'ino'>,
    max: number,
  ): Promise<{ entries: { name: string; isDirectory(): boolean }[]; more: boolean }>;
  /** The first 256 bytes of a regular file, opened without following a symlink. */
  readMarker(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
}

const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export const walkFs: WalkFs = {
  lstat: (path) => lstat(path),
  readdir: async (path, expected, max) => {
    // Open the folder itself (never through a final symlink) and check it is the one the walk saw.
    const handle = await open(path, noFollow | constants.O_DIRECTORY);
    try {
      const info = await handle.stat();
      if (!info.isDirectory() || info.dev !== expected.dev || info.ino !== expected.ino) throw Error('Folder changed');
      // On Linux, read the open folder through its descriptor, so a later swap of the path can't redirect the read.
      const dir = await opendir(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : path);
      const entries: { name: string; isDirectory(): boolean }[] = [];
      let more = false;
      try {
        // dir.read(), not for-await: breaking out of for-await closes the Dir itself, and Bun 1.3's close() then
        // isn't a promise.
        for (let entry = await dir.read(); entry; entry = await dir.read()) {
          if (entries.length >= max) {
            more = true;
            break;
          }
          entries.push(entry);
        }
      } finally {
        try {
          await dir.close();
        } catch {
          // Already closed.
        }
      }
      const after = await lstat(path);
      if (after.dev !== expected.dev || after.ino !== expected.ino) throw Error('Folder changed');
      return { entries, more };
    } finally {
      await handle.close();
    }
  },
  readMarker: async (path) => {
    const handle = await open(path, noFollow);
    try {
      if (!(await handle.stat()).isFile()) throw Error('Not a file');
      const buffer = Buffer.alloc(256);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  },
  realpath: (path) => realpath(path),
};

async function probe(fs: WalkFs, path: string) {
  const git = await fs.lstat(join(path, '.git')).catch(() => undefined);
  // readMarker refuses a symlink and anything but a regular file itself; no lstat-then-read race.
  const marker = await fs.readMarker(join(path, markerFile)).catch(() => undefined);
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
  const late = () => {
    if (now() <= options.deadline) return false;
    truncated = true;
    return true;
  };
  for (const root of roots) {
    const top = await fs.realpath(root).catch(() => undefined);
    const info = top ? await fs.lstat(top).catch(() => undefined) : undefined;
    if (!top || !info?.isDirectory()) continue;
    const queue: [string, number, Pick<Stat, 'dev' | 'ino'>][] = [[top, 0, info]];
    while (queue.length) {
      if (found.length >= max || late()) {
        truncated = true;
        break;
      }
      const [path, level, stat] = queue.shift() as [string, number, Pick<Stat, 'dev' | 'ino'>];
      if (seen.has(path)) continue;
      seen.add(path);
      const here = await probe(fs, path);
      if (here.git || here.marker) {
        found.push({ path, root, ...here });
        continue;
      }
      if (level >= depth) continue;
      const read = await fs.readdir(path, stat, limits.entries).catch(() => ({ entries: [], more: false }));
      if (read.more) truncated = true;
      for (const entry of read.entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (late()) break;
        if (!entry.isDirectory() || entry.name.startsWith('.') || skipDirs.has(entry.name)) continue;
        const child = join(path, entry.name);
        const childInfo = await fs.lstat(child).catch(() => undefined);
        if (childInfo?.isDirectory() && childInfo.dev === info.dev) queue.push([child, level + 1, childInfo]);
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
  /** A user's primary group, from the passwd database; undefined when the user can't be resolved. */
  gidOf?: (uid: number) => number | undefined;
}

/** uid → primary gid, from `/etc/passwd` text. Users only a directory service knows are not in it. */
export function parsePasswd(text: string): Map<number, number> {
  const users = new Map<number, number>();
  for (const line of text.split('\n')) {
    const [, , uid, gid] = line.split(':');
    if (uid && gid && /^\d{1,10}$/.test(uid) && /^\d{1,10}$/.test(gid) && !users.has(Number(uid)))
      users.set(Number(uid), Number(gid));
  }
  return users;
}

/** Login name → uid, from `/etc/passwd` text. Only names `userName` accepts. */
export function parsePasswdNames(text: string): Map<string, number> {
  const users = new Map<string, number>();
  for (const line of text.split('\n')) {
    const [name, , uid] = line.split(':');
    if (name && uid && userName.test(name) && /^\d{1,10}$/.test(uid) && !users.has(name)) users.set(name, Number(uid));
  }
  return users;
}

/** `/etc/passwd`, bounded. Empty when unreadable: then no other user's repo or units are read. */
export async function readPasswdText(path = '/etc/passwd'): Promise<string> {
  try {
    const handle = await open(path, noFollow);
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}

/**
 * How to run git for a repo: as its owner, never as anyone else. A repo's config can name programs (filters) that
 * `git status` may start, so git runs as the agent's own user only for the agent's own repos. As root on Linux it runs
 * as the repo's owner through `setpriv`, with the owner's real primary group from passwd, supplementary groups
 * cleared and the owner's environment; an owner passwd doesn't know gets no git fields, nor does a repo of another
 * user anywhere else. Root's own repos are read without `git status` (see `gitDetails`).
 */
export function gitCommand(runner: GitRunner, path: string, owner: number | undefined, args: string[]) {
  if (!runner.git || owner === undefined) return;
  // The runner finds `git` (or `setpriv`) in the system directories itself; setpriv gets git's absolute path.
  if (owner === runner.uid) return gitArgv('git', path, args);
  if (runner.uid !== 0 || runner.platform !== 'linux') return;
  const gid = runner.gidOf?.(owner);
  if (gid === undefined) return;
  return [
    'setpriv',
    `--reuid=${owner}`,
    `--regid=${gid}`,
    '--clear-groups',
    '--reset-env',
    '--',
    ...gitArgv(runner.git, path, args),
  ];
}

const hex = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The root commit last found for each path, with the HEAD it was found at. One entry per path. */
export type RootCommits = Map<string, { head: string; root: string }>;

/**
 * Root commit, remote, branch, last commit time and dirty flag. Each part that fails is left out. `dirty` is null when
 * it wasn't checked: `git status` can run a repo's filters, so it never runs as root.
 */
export async function gitDetails(
  run: Run,
  runner: GitRunner,
  found: Found,
  cache: RootCommits,
): Promise<Partial<CodeLocation> & { gitSkipped?: string }> {
  const command = (args: string[]) => gitCommand(runner, found.path, found.gitOwner, args);
  if (!command([]))
    return {
      gitSkipped: !runner.git ? 'git not installed' : found.gitOwner === runner.uid ? 'failed' : 'other owner',
    };
  const go = async (args: string[]) => {
    const result = await run(command(args) ?? []);
    return ok(result) ? result.stdout : undefined;
  };
  const asRoot = runner.uid === 0 && found.gitOwner === 0;
  const [branch, last, remotes, status] = await Promise.all([
    go(['symbolic-ref', '-q', '--short', 'HEAD']),
    go(['log', '-1', '--format=%H %ct']),
    go(['config', '--get-regexp', '^remote\\..*\\.url$']),
    asRoot ? Promise.resolve(null) : go(['status', '--porcelain', '-uno', '--ignore-submodules']),
  ]);
  const [head, seconds] = last?.trim().split(' ') ?? [];
  const cached = cache.get(found.path);
  let rootCommit = head && cached?.head === head ? cached.root : undefined;
  if (head && !rootCommit) {
    const roots = (await go(['rev-list', '--max-parents=0', 'HEAD']))?.trim().split('\n');
    rootCommit = roots?.at(-1);
    if (rootCommit && hex.test(rootCommit)) cache.set(found.path, { head, root: rootCommit });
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
    dirty: status === null ? null : status === undefined ? undefined : status.trim() !== '',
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
  /** Root commits by path, kept between scans. */
  cache?: RootCommits;
  /** uid → primary gid (`/etc/passwd`). Read once per scan when the agent is root and this is unset. */
  passwd?: Map<number, number>;
  /** Login name → uid (`/etc/passwd`), for `user_units`. Read once per scan when needed and this is unset. */
  uids?: Map<string, number>;
  /** Lingering users and running managers, for `user_units`. */
  userUnitsFs?: UserUnitsFs;
  /** The agent's own login name (non-root). Defaults to the process user's. */
  self?: string;
}

/** One inventory scan within the time budget. Never throws: what failed is listed under `skipped`. */
export async function scanInventory(options: ScanOptions): Promise<Inventory> {
  const started = Date.now();
  const deadline = started + (options.budgetMs ?? limits.budgetMs);
  const skipped: { source: InventorySource; reason: string }[] = [];
  let units: Unit[] | undefined;
  let unitUsers: string[] | undefined;
  const root = options.uid === 0;
  let passwdText: Promise<string> | undefined;
  const passwdOnce = () => {
    passwdText ??= readPasswdText();
    return passwdText;
  };
  if (options.config.units) {
    if (options.platform !== 'linux') skipped.push({ source: 'units', reason: 'Linux only' });
    else {
      const users = root ? options.config.userUnits : undefined;
      const uids = users ? (options.uids ?? parsePasswdNames(await passwdOnce())) : undefined;
      const scope: UnitScope = {
        root,
        users,
        uids,
        self: root ? undefined : (options.self ?? ownUserName()),
        fs: options.userUnitsFs,
        deadline,
      };
      const read: UnitRead = await readUnits(options.run, scope).catch(() => ({ units: [], skipped: ['failed'] }));
      units = read.units;
      unitUsers = read.unitUsers;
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
    const passwd =
      options.passwd ??
      (options.uid === 0 && options.platform === 'linux' ? parsePasswd(await passwdOnce()) : new Map());
    const runner: GitRunner = {
      git: options.git,
      uid: options.uid,
      platform: options.platform,
      gidOf: (uid) => passwd.get(uid),
    };
    const cache: RootCommits = options.cache ?? new Map();
    // Drop root commits of paths this scan no longer found, so the cache can't grow without bound.
    const paths = new Set(walked.found.map((f) => f.path));
    for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
    let gitSkips = 0;
    const details = await pool(walked.found, limits.gitConcurrency, deadline, async (found) => {
      if (!found.git) return {};
      const git = await gitDetails(options.run, runner, found, cache).catch(() => ({ gitSkipped: 'failed' }));
      if (git.gitSkipped) gitSkips++;
      return git;
    });
    if (details.some((d) => d === undefined)) truncated = true;
    if (gitSkips) skipped.push({ source: 'git', reason: `${gitSkips} repos not read (other owner or no git)` });
    locations = walked.found.flatMap((found, i) => {
      const { gitSkipped: _skipped, ...git } = details[i] ?? {};
      if (!reportable(found.path) || !reportable(found.root)) return [];
      return [{ path: found.path, root: found.root, git: found.git, marker: found.marker, ...git }];
    });
    // One path the server would refuse must not cost the whole report: it is left out and counted.
    const unreportable = walked.found.length - locations.length;
    if (unreportable)
      skipped.push({ source: 'locations', reason: `${unreportable} paths too long or with control characters` });
  }
  const body: Omit<Inventory, 'at' | 'hash'> = {
    roots,
    units,
    unitUsers,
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
  /**
   * The scan the server last took (`source`) and the hash it took it under (`sent`). They differ when the report
   * trimmed the inventory to fit: the server only knows the trimmed one's hash.
   */
  private acked?: { source: string; sent: string };
  /** The scan the last `attach` came from. */
  private attached?: Inventory;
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
    this.attached = last;
    if (!this.acked || last.hash !== this.acked.source || now - this.lastFullAt >= 6 * this.everyMs) return last;
    return { at: last.at, hash: this.acked.sent };
  }

  /** The server accepted the report that carried `inventory` (as sent, perhaps trimmed). */
  sent(inventory: Inventory | undefined, now = Date.now()) {
    if (!inventory || !(inventory.locations || inventory.units || inventory.roots)) return;
    this.acked = { source: this.attached?.hash ?? inventory.hash, sent: inventory.hash };
    this.lastFullAt = now;
  }

  /** The server didn't know the hash it got: send everything next time. */
  resend() {
    this.acked = undefined;
  }
}
