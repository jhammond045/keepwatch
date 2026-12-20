/**
 * Runs read-only commands with a deadline, an output cap and a minimal environment (no inherited env reaches them).
 * Tools come only from fixed system directories, never from `PATH`, so a writable directory on `PATH` can't swap one.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync } from 'node:fs';

/**
 * `exited` settles once the child has really exited. A failed run that started a child carries it: on the deadline the
 * runner stops waiting, but a child stuck in uninterruptible I/O can outlive SIGKILL.
 */
export type RunResult =
  | { ok: true; code: number; stdout: string }
  | { ok: false; reason: string; exited?: Promise<unknown> };
/** Why a tool isn't used, when it is there but not trusted. */
export type Refused = { reason: string };
export type Run = (argv: string[]) => Promise<RunResult>;

export type Platform = 'linux' | 'darwin';

export const trustedDirs = ['/usr/bin', '/usr/sbin', '/bin', '/sbin'];
/**
 * macOS only, and only for the one tool each: the Application Firewall tool, smartctl from Homebrew and the Docker
 * Desktop CLI. Homebrew directories belong to the Homebrew user, so as root a tool here is only used when root
 * controls its whole path (see `rootControlledPath`).
 */
export const darwinToolDirs: Record<string, string[]> = {
  socketfilterfw: ['/usr/libexec/ApplicationFirewall'],
  // Homebrew's formula installs it to `bin` (`--sbindir=#{bin}`); `sbin` is kept for older or hand-made installs.
  smartctl: ['/opt/homebrew/bin', '/usr/local/bin', '/opt/homebrew/sbin', '/usr/local/sbin'],
  docker: ['/usr/local/bin'],
};
/**
 * As a user, also that user's runtime folder (from the user id, never the inherited env), so `systemctl --user` can
 * reach the user's own service manager. Root gets none: it reads system units only.
 */
const uid = process.getuid?.();
const env: Record<string, string> = {
  PATH: trustedDirs.join(':'),
  LANG: 'C',
  LC_ALL: 'C',
  ...(uid !== undefined && uid !== 0 && process.platform === 'linux' ? { XDG_RUNTIME_DIR: `/run/user/${uid}` } : {}),
};
const killGraceMs = 2000;

export const currentPlatform = (): Platform => (process.platform === 'darwin' ? 'darwin' : 'linux');

/** Bun.spawn throws when the file can't be executed (permissions, gone, not a program). */
function start(argv: string[]) {
  try {
    return Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env });
  } catch {
    return undefined;
  }
}

/** The tools whose path the config may set (macOS only): the ones from `darwinToolDirs`. */
export type ToolPaths = Partial<Record<string, string>>;

export interface ToolTrust {
  /** The agent runs as root: a tool from `darwinToolDirs` or the config must pass `controlled`. */
  root?: boolean;
  /** Absolute paths the owner set in the config. Used before any search. */
  paths?: ToolPaths;
  /** The verified real path of a file only root can change, or undefined. `rootControlledPath` unless swapped. */
  controlled?: (file: string) => string | undefined;
}

/** What `rootControlledPath` needs from the file system. Swappable for tests. */
export interface PathFs {
  lstat(path: string): {
    uid: number;
    mode: number;
    isSymbolicLink(): boolean;
    isFile(): boolean;
    isDirectory(): boolean;
  };
  readlink(path: string): string;
  /** macOS only: what `ls -lde` prints for the path (with its ACL entries), or undefined when it fails. */
  acl?(path: string): string | undefined;
  /**
   * macOS only: true when the path is on a volume mounted with ownership ignored (`noowners`, MNT_IGNORE_OWNERSHIP),
   * or when that can't be told. There, stat shows the caller (root) as the owner of every file.
   */
  ownershipIgnored?(path: string): boolean;
}

/** `ls -lde path`: one line for the path, then one per ACL entry. A bounded, synchronous run of a SIP-guarded tool. */
function listAcl(path: string): string | undefined {
  try {
    const result = Bun.spawnSync(['/bin/ls', '-lde', path], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      env,
      timeout: 2000,
      maxBuffer: 64 * 1024,
    });
    return result.success ? result.stdout.toString('utf8') : undefined;
  } catch {
    return;
  }
}

/** `mount`: one line per mounted volume, with its flags. Bounded and synchronous, like `listAcl`. */
function listMounts(): string | undefined {
  try {
    const result = Bun.spawnSync(['/sbin/mount'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      env,
      timeout: 2000,
      maxBuffer: 1024 * 1024,
    });
    return result.success ? result.stdout.toString('utf8') : undefined;
  } catch {
    return;
  }
}

/** The data volume's own path for what macOS firmlinks into the root (`/Users`, `/Volumes`, `/private`, ...). */
const dataVolume = '/System/Volumes/Data';

/**
 * Where volumes mounted with ownership ignored are mounted, from macOS `mount` output. A line reads
 * `<device> on <mount point> (<type>, <flag>, ...)`, and `noowners` is MNT_IGNORE_OWNERSHIP. Either name may hold
 * ` on `, so every way to split the line counts, and each point is listed as seen from `/` and from the data volume.
 * That can only list too many. A line that doesn't parse is skipped: it is a piece of a name with a newline in it,
 * and `rootControlled` refuses any path with a newline, so no mount point it could reach is hidden that way.
 */
export function noOwnersMounts(listing: string): string[] {
  const points = new Set<string>();
  for (const line of listing.split('\n')) {
    const match = / \(([^()]*)\)$/.exec(line);
    if (!match?.[1]?.split(', ').includes('noowners')) continue;
    const names = line.slice(0, match.index);
    for (let at = names.indexOf(' on '); at >= 0; at = names.indexOf(' on ', at + 1)) {
      const point = names.slice(at + 4);
      if (!point.startsWith('/')) continue;
      points.add(point);
      if (point === dataVolume || point.startsWith(`${dataVolume}/`)) points.add(point.slice(dataVolume.length) || '/');
      else points.add(point === '/' ? dataVolume : `${dataVolume}${point}`);
    }
  }
  return [...points];
}

/** True when `path` is a mount point in `points` or under one. */
export const underMount = (path: string, points: string[]) =>
  points.some((point) => point === '/' || path === point || path.startsWith(`${point}/`));

/** `ownershipIgnored` from one `mount` listing, read on first use. No listing: every path counts as on such a volume. */
export function ownershipCheck(list: () => string | undefined = listMounts): (path: string) => boolean {
  let points: string[] | null | undefined;
  return (path) => {
    if (points === undefined) {
      const listing = list();
      points = listing === undefined ? null : noOwnersMounts(listing);
    }
    return points === null || underMount(path, points);
  };
}

/** The real file system. On macOS, also each path's ACL and volume flags: Linux has neither `ls -e` nor `noowners`. */
export const pathFs = (platform: Platform): PathFs => ({
  lstat: lstatSync,
  readlink: (path) => readlinkSync(path, 'utf8'),
  ...(platform === 'darwin' ? { acl: listAcl, ownershipIgnored: ownershipCheck() } : {}),
});

/**
 * True when an `ls -lde` listing has no ACL entry that allows anything: only `deny` entries, which take rights away
 * and never give any. An `allow` entry can let another user write, add or delete entries, or change the owner or the
 * ACL itself, whatever the mode bits say. Anything that isn't a well-formed `deny` entry (including the rest of a name
 * with a newline in it) counts as unsafe.
 */
export function aclAllowsNothing(listing: string): boolean {
  const lines = listing.split('\n').filter(Boolean);
  return lines.length > 0 && lines.slice(1).every((line) => /^ *\d+: .+ deny [a-z_,]+$/.test(line));
}

/** More symlink hops than this is refused. Docker Desktop's CLI takes one, Homebrew's tools two. */
export const maxHops = 8;

type Stat = ReturnType<PathFs['lstat']>;

/**
 * The real path and lstat of `file` when only root can change what is there, else undefined. It resolves the path
 * itself, one name at a time from `/`: every directory it passes through, the final file, and every symlink on the
 * way (and so the directory holding each one) must be owned by root, and none but a symlink may be writable by group
 * or others. On macOS none of them may have an ACL entry that allows anything (see `aclAllowsNothing`), nor be on a
 * volume that ignores ownership, where every file looks like root's. Every name but the last must be a directory or
 * a link to one, so `file/` or `file/..` is refused, as the kernel would. A name with a newline is refused.
 */
function rootControlled(file: string, fs: PathFs): { path: string; stat: Stat } | undefined {
  const trusted = (path: string) => (!fs.acl || aclAllowsNothing(fs.acl(path) ?? '')) && !fs.ownershipIgnored?.(path);
  const safe = (path: string, stat: Stat) => stat.uid === 0 && !(stat.mode & 0o022) && trusted(path);
  if (!file.startsWith('/')) return;
  try {
    let last = fs.lstat('/');
    if (!last.isDirectory() || !safe('/', last)) return;
    let real: string[] = [];
    const pending = file.split('/');
    let hops = 0;
    for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
      // Anything after a name (even `/`, `.` or `..`) needs that name to be a directory.
      if (!last.isDirectory()) return;
      if (name === '' || name === '.') continue;
      if (name.includes('\n')) return;
      if (name === '..') {
        real.pop(); // A directory already checked, as is its parent.
        continue;
      }
      const path = `/${[...real, name].join('/')}`;
      const stat = fs.lstat(path);
      if (stat.isSymbolicLink()) {
        // Its directory is already checked, so only root can replace it. A symlink's own mode means nothing.
        // macOS: an ACL on it could let someone delete it, and on a volume that ignores ownership anyone can.
        if (stat.uid !== 0 || !trusted(path) || ++hops > maxHops) return;
        const target = fs.readlink(path);
        if (target.startsWith('/')) real = [];
        pending.unshift(...target.split('/'));
        // The target resolves from the link's directory, and `last` (a directory, like `/`) stays as it was.
        continue;
      }
      if (!safe(path, stat)) return;
      real.push(name);
      last = stat;
    }
    return last.isFile() ? { path: `/${real.join('/')}`, stat: last } : undefined;
  } catch {
    return;
  }
}

/**
 * The real path of `file` when only root can change what runs there (see `rootControlled`), else undefined. A user
 * who can write anywhere on that path could swap the tool and have root run it. Spawn the returned path, never
 * `file`: resolving `file` again could follow a link that was swapped after the check.
 */
export function rootControlledPath(file: string, fs: PathFs = pathFs(currentPlatform())): string | undefined {
  return rootControlled(file, fs)?.path;
}

/** As `rootControlledPath`, for a secret: the file must also be unreadable by group and others. */
export function rootSecretPath(file: string, fs: PathFs = pathFs(currentPlatform())): string | undefined {
  const found = rootControlled(file, fs);
  return found && !(found.stat.mode & 0o044) ? found.path : undefined;
}

/** What `readRootFile` needs from the file system. Swappable for tests. */
export interface OpenFs {
  /** Opens for reading, never following a symlink at the last name, never blocking (a FIFO). */
  open(path: string): number;
  fstat(fd: number): { uid: number; mode: number; isFile(): boolean };
  read(fd: number): string;
  close(fd: number): void;
}

export const openFs: OpenFs = {
  open: (path) => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  fstat: fstatSync,
  read: (fd) => readFileSync(fd, 'utf8'),
  close: closeSync,
};

/**
 * Reads a config (or, with `secret`, a token) file that `rootControlledPath` or `rootSecretPath` returned, as root.
 * It checks what it opened, not the path again: the descriptor must be a regular file owned by root and writable by
 * no one else (with `secret`, readable by no one else), and what is read comes from that same descriptor. Undefined
 * when the file is gone; any other failure throws.
 */
export function readRootFile(file: string, secret = false, fs: OpenFs = openFs): string | undefined {
  let fd: number;
  try {
    fd = fs.open(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`Cannot read ${file}`);
  }
  try {
    const stat = fs.fstat(fd);
    if (!stat.isFile() || stat.uid !== 0 || stat.mode & (secret ? 0o066 : 0o022))
      throw new Error(`As root, ${file} must be a file only root can change${secret ? ' or read' : ''}.`);
    return fs.read(fd);
  } finally {
    fs.close(fd);
  }
}

/**
 * First `dir/command` that exists: the fixed system directories, then on macOS that tool's own directories. As root,
 * a tool from its own directories or the config needs a root-controlled path, and the verified real path is what
 * runs. The system directories are trusted as they are (on macOS, System Integrity Protection guards them).
 * `exists` and `trust.controlled` are swappable for tests.
 */
export function resolveTool(
  command: string,
  exists: (file: string) => boolean = existsSync,
  platform: Platform = currentPlatform(),
  trust: ToolTrust = {},
): string | Refused | undefined {
  if (!/^[\w.+-]+$/.test(command)) return;
  const own = platform === 'darwin' ? (darwinToolDirs[command] ?? []) : [];
  const configured = own.length ? trust.paths?.[command] : undefined;
  const system = configured ? undefined : trustedDirs.map((dir) => `${dir}/${command}`).find(exists);
  if (system) return system;
  const found = configured
    ? exists(configured)
      ? configured
      : undefined
    : own.map((d) => `${d}/${command}`).find(exists);
  if (!found || !trust.root) return found;
  return (trust.controlled ?? rootControlledPath)(found) ?? { reason: 'not root-owned' };
}

/**
 * On the deadline the command gets SIGTERM, then SIGKILL after 2 s, and its output is no longer read: a run never
 * waits past the deadline + 3 s, even if the process ignores both signals (its result's `exited` says when the child is
 * really gone). A run never throws: a tool that can't be started (permissions, gone, not a program) or whose output
 * breaks off is a failed result.
 */
export function commandRunner(
  timeoutMs = 10_000,
  maxBytes = 4 * 1024 * 1024,
  resolve: (command: string) => string | Refused | undefined = resolveTool,
): Run {
  return async ([command = '', ...args]) => {
    const file = resolve(command);
    if (typeof file !== 'string') return { ok: false, reason: file?.reason ?? 'not installed' };
    const proc = start([file, ...args]);
    if (!proc) return { ok: false, reason: 'cannot start' };
    const reader = proc.stdout.getReader();
    const exited = proc.exited.catch(() => {});
    const timers: ReturnType<typeof setTimeout>[] = [];
    const { promise: backstop, resolve: giveUp } = Promise.withResolvers<RunResult>();
    let timedOut = false;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        proc.kill('SIGTERM');
        reader.cancel().catch(() => {});
        timers.push(setTimeout(() => proc.kill('SIGKILL'), killGraceMs));
        timers.push(setTimeout(() => giveUp({ ok: false, reason: 'timed out', exited }), killGraceMs + 1000));
      }, timeoutMs),
    );
    const read = async (): Promise<RunResult> => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done || timedOut) break;
        size += value.byteLength;
        if (size > maxBytes) {
          proc.kill('SIGKILL');
          reader.cancel().catch(() => {});
          return { ok: false, reason: 'output too large', exited };
        }
        chunks.push(value);
      }
      const code = await proc.exited;
      if (timedOut) return { ok: false, reason: 'timed out', exited };
      return { ok: true, code, stdout: Buffer.concat(chunks).toString('utf8') };
    };
    const readSafely = () =>
      read().catch((): RunResult => {
        proc.kill('SIGKILL');
        return { ok: false, reason: timedOut ? 'timed out' : 'read failed', exited };
      });
    try {
      return await Promise.race([readSafely(), backstop]);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  };
}
