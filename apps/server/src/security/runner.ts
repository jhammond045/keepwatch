import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import type { ScanHost } from './config';

export type Run = (argv: string[]) => Promise<{ code: number; stdout: string }>;

const maxBuffer = 16 * 1024 * 1024;
const path = '/usr/local/bin:/usr/bin:/bin';
/** Both fetch fresh data: the Arch security tracker, and a private copy of the sync databases. */
const slow: Record<string, number> = { 'arch-audit': 120, checkupdates: 300 };
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

/** No shell locally. SSH accepts a single shell string, so quote every argument including the fixed Go template. */
export function command(ssh: string | undefined, argv: string[], seconds: number) {
  if (!ssh) return argv;
  const args = ['/usr/bin/timeout', '-k', '5', String(seconds), ...argv].map(quote).join(' ');
  return [
    '/usr/bin/ssh',
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ForwardAgent=no',
    '--',
    ssh,
    `exec /usr/bin/env -i HOME="$HOME" PATH="${path}:$HOME/.local/bin" LC_ALL=C GOMAXPROCS=2 ${args}`,
  ];
}

/**
 * Runs in its own process group, so a deadline, cancel or output overflow also ends its children (fakeroot, pacman
 * and the like). SIGTERM first lets cleanup traps run, SIGKILL follows 5 seconds later.
 */
export function execute(file: string, args: string[], env: Record<string, string>, ms: number, signal: AbortSignal) {
  return new Promise<{ code: number; stdout: string }>((resolve) => {
    const child = spawn(file, args, { cwd: '/', env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped = false;
    const group = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {}
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      group('SIGTERM');
      // Not cleared on exit: a child that ignores SIGTERM can outlive the group leader.
      setTimeout(() => group('SIGKILL'), 5000).unref();
    };
    const timer = setTimeout(stop, ms);
    signal.addEventListener('abort', stop, { once: true });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(stopped || code === null ? { code: -1, stdout: '' } : { code, stdout: Buffer.concat(chunks).toString() });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) stop();
      else chunks.push(chunk);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

/** Neither stderr, command lines, nor the Keepwatch environment enter the report. */
export function runner(host: ScanHost, signal: AbortSignal): Run {
  const home = homedir();
  return async (argv) => {
    signal.throwIfAborted();
    // A fixed `sh -c` script is named by its `$0`.
    const tool = (argv[0] === 'sh' ? argv[3] : argv[0]) ?? '';
    const seconds = tool === 'nc' ? 3600 : tool.endsWith('trivy') ? 900 : (slow[tool] ?? 30);
    const [file, ...args] = command(host.ssh, argv, seconds);
    if (!file) throw new Error('Missing command');
    const env = { HOME: home, PATH: `${path}:${home}/.local/bin`, LC_ALL: 'C', GOMAXPROCS: '2' };
    const result = await execute(file, args, env, (seconds + 15) * 1000, signal);
    signal.throwIfAborted();
    return result;
  };
}
