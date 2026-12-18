/**
 * Runs read-only commands with a deadline, an output cap and a minimal environment (no inherited env reaches them).
 * Tools come only from fixed system directories, never from `PATH`, so a writable directory on `PATH` can't swap one.
 */
import { existsSync, lstatSync, readlinkSync } from 'node:fs';

export type RunResult = { ok: true; code: number; stdout: string } | { ok: false; reason: string };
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
const env = { PATH: trustedDirs.join(':'), LANG: 'C', LC_ALL: 'C' };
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

/** The real file system. On macOS, also each path's ACL: Linux has no `ls -e`, and its ACLs aren't checked. */
export const pathFs = (platform: Platform): PathFs => ({
  lstat: lstatSync,
  readlink: (path) => readlinkSync(path, 'utf8'),
  ...(platform === 'darwin' ? { acl: listAcl } : {}),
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
 * or others. On macOS none of them may have an ACL entry that allows anything (see `aclAllowsNothing`). Every name
 * but the last must be a directory or a link to one, so `file/` or `file/..` is refused, as the kernel would.
 */
function rootControlled(file: string, fs: PathFs): { path: string; stat: Stat } | undefined {
  const safe = (path: string, stat: Stat) =>
    stat.uid === 0 && !(stat.mode & 0o022) && (!fs.acl || aclAllowsNothing(fs.acl(path) ?? ''));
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
      if (name === '..') {
        real.pop(); // A directory already checked, as is its parent.
        continue;
      }
      const path = `/${[...real, name].join('/')}`;
      const stat = fs.lstat(path);
      if (stat.isSymbolicLink()) {
        // Its directory is already checked, so only root can replace it. A symlink's own mode means nothing, but on
        // macOS an ACL on it could let someone delete it.
        if (stat.uid !== 0 || (fs.acl && !aclAllowsNothing(fs.acl(path) ?? '')) || ++hops > maxHops) return;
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
 * waits past the deadline + 3 s, even if the process ignores both signals. A run never throws: a tool that can't be
 * started (permissions, gone, not a program) or whose output breaks off is a failed result.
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
    const timers: ReturnType<typeof setTimeout>[] = [];
    const { promise: backstop, resolve: giveUp } = Promise.withResolvers<RunResult>();
    let timedOut = false;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        proc.kill('SIGTERM');
        reader.cancel().catch(() => {});
        timers.push(setTimeout(() => proc.kill('SIGKILL'), killGraceMs));
        timers.push(setTimeout(() => giveUp({ ok: false, reason: 'timed out' }), killGraceMs + 1000));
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
          return { ok: false, reason: 'output too large' };
        }
        chunks.push(value);
      }
      const code = await proc.exited;
      if (timedOut) return { ok: false, reason: 'timed out' };
      return { ok: true, code, stdout: Buffer.concat(chunks).toString('utf8') };
    };
    const readSafely = () =>
      read().catch((): RunResult => {
        proc.kill('SIGKILL');
        return { ok: false, reason: timedOut ? 'timed out' : 'read failed' };
      });
    try {
      return await Promise.race([readSafely(), backstop]);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  };
}
