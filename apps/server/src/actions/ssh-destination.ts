/**
 * Where an SSH host's `ssh` value really goes. A plan binds to it, and every command checks it again before it
 * connects: if the alias now resolves to another address, port or user, or known_hosts holds other keys for it, the
 * command is refused and the owner plans again. Only local commands (`ssh -G`, `ssh-keygen -F`): nothing connects.
 */
import { spawn } from 'node:child_process';
import type { SshDestination, SshTarget } from './types';

const LOCAL_MS = 10_000;
const MAX_LOCAL_OUTPUT = 256 * 1024;
const HOSTNAME = /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/;
const USER = /^[a-zA-Z0-9_][\w.-]{0,63}$/;
const FINGERPRINT = /SHA256:[A-Za-z0-9+/]{43}/g;
export const NO_HOST_KEY = 'No known host key for this SSH host';

export type LocalRun = (
  binary: string,
  args: string[],
  env: Record<string, string>,
) => Promise<{ code: number | null; stdout: string }>;

/** Run a local command with a deadline; stdout only, capped. */
export const runLocal: LocalRun = (binary, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: '/', env, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_LOCAL_OUTPUT) stdout += chunk.toString('utf8');
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), LOCAL_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
  });

/** `ssh -G` output → hostname, port and user. Undefined unless each is there once and plain. */
export function parseResolved(text: string) {
  const found = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const at = line.indexOf(' ');
    if (at <= 0) continue;
    const key = line.slice(0, at).toLowerCase();
    found.set(key, [...(found.get(key) ?? []), line.slice(at + 1).trim()]);
  }
  const one = (key: string) => {
    const values = found.get(key);
    return values?.length === 1 ? values[0] : undefined;
  };
  const hostname = one('hostname');
  const port = Number(one('port'));
  const user = one('user');
  const alias = one('hostkeyalias');
  if (!hostname || !HOSTNAME.test(hostname) || !user || !USER.test(user)) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  if (alias !== undefined && !HOSTNAME.test(alias)) return;
  return { hostname, port, user, alias };
}

/** The name ssh looks a host key up under: HostKeyAlias, else `host`, or `[host]:port` off port 22. */
export const keyName = ({ hostname, port, alias }: { hostname: string; port: number; alias?: string }) =>
  alias ?? (port === 22 ? hostname : `[${hostname}]:${port}`);

/** `ssh-keygen -l -F` output → its SHA256 fingerprints, sorted and unique. */
export const fingerprints = (text: string) => [...new Set(text.match(FINGERPRINT) ?? [])].sort();

export const sameDestination = (a: SshDestination, b: SshDestination) =>
  a.hostname === b.hostname && a.port === b.port && a.user === b.user && a.keys.join(' ') === b.keys.join(' ');

/** `user@host:port · SHA256:…` for the plan preview. */
export const describeDestination = (d: SshDestination) =>
  `SSH ${d.user}@${d.hostname}:${d.port} · ${d.keys.join(', ')}`;

export interface ResolveOptions {
  ssh: string;
  keygen: string;
  env: Record<string, string>;
  /** ssh's pinned `-o` options, so `-G` resolves exactly as the command will. */
  options: string[];
  run?: LocalRun;
}

export async function resolveDestination(target: SshTarget, opts: ResolveOptions): Promise<SshDestination> {
  const run = opts.run ?? runLocal;
  if (target.ssh.startsWith('-')) throw new Error('Invalid destination');
  const resolved = await run(opts.ssh, ['-G', ...opts.options, '--', target.ssh], opts.env);
  const where = resolved.code === 0 ? parseResolved(resolved.stdout) : undefined;
  if (!where) throw new Error('Cannot resolve the SSH host');
  const known = await run(opts.keygen, ['-l', '-F', keyName(where), '-f', target.knownHostsFile], opts.env);
  const keys = known.code === 0 ? fingerprints(known.stdout) : [];
  if (!keys.length) throw new Error(NO_HOST_KEY);
  return { hostname: where.hostname, port: where.port, user: where.user, keys };
}
