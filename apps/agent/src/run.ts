/**
 * Runs read-only commands with a deadline, an output cap and a minimal environment (no inherited env reaches them).
 * Tools come only from fixed system directories, never from `PATH`, so a writable directory on `PATH` can't swap one.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';

export type RunResult = { ok: true; code: number; stdout: string } | { ok: false; reason: string };
/** Why a tool isn't used, when it is there but not trusted. */
export type Refused = { reason: string };
export type Run = (argv: string[]) => Promise<RunResult>;

export type Platform = 'linux' | 'darwin';

export const trustedDirs = ['/usr/bin', '/usr/sbin', '/bin', '/sbin'];
/**
 * macOS only, and only for the one tool each: the Application Firewall tool, smartctl from Homebrew and the Docker
 * Desktop CLI. Homebrew directories belong to the Homebrew user, so as root a tool here is only used when root
 * controls its whole path (see `rootControlled`); otherwise set its path in the config (`tools`).
 */
export const darwinToolDirs: Record<string, string[]> = {
  socketfilterfw: ['/usr/libexec/ApplicationFirewall'],
  smartctl: ['/opt/homebrew/sbin', '/usr/local/sbin'],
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
  /** The agent runs as root: a tool from `darwinToolDirs` must pass `controlled`. */
  root?: boolean;
  /** Absolute paths the owner set in the config. Used as given, before any search. */
  paths?: ToolPaths;
  controlled?: (file: string) => boolean;
}

type Lstat = (path: string) => { uid: number; mode: number; isSymbolicLink(): boolean };

/**
 * Whether only root can change what runs at `file`: the file, every directory up to `/`, and the same for the path a
 * symlink resolves to, are owned by root and not writable by group or others. A user who can write anywhere on that
 * path could swap the tool and have root run it.
 */
export function rootControlled(
  file: string,
  lstat: Lstat = lstatSync,
  realpath: (path: string) => string = realpathSync.native,
): boolean {
  const chain = (path: string) => {
    const out = [path];
    for (let at = path; at !== dirname(at); at = dirname(at)) out.push(dirname(at));
    return out;
  };
  try {
    for (const path of new Set([...chain(file), ...chain(realpath(file))])) {
      const stat = lstat(path);
      // A symlink's own mode means nothing; its directory decides who can replace it.
      if (stat.uid !== 0 || (!stat.isSymbolicLink() && stat.mode & 0o022)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * First `dir/command` that exists: the fixed system directories, then on macOS that tool's own directories. As root,
 * a tool from its own directories needs a root-controlled path, or a path set in the config. `exists` and
 * `trust.controlled` are swappable for tests.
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
  if (configured) return exists(configured) ? configured : undefined;
  const system = trustedDirs.map((dir) => `${dir}/${command}`).find(exists);
  if (system) return system;
  const found = own.map((dir) => `${dir}/${command}`).find(exists);
  if (!found || !trust.root || (trust.controlled ?? rootControlled)(found)) return found;
  return { reason: 'not root-owned' };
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
