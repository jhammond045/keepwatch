import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import type { ScanHost } from './config';

export type Run = (argv: string[]) => Promise<{ code: number; stdout: string }>;

const execute = promisify(execFile);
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
    try {
      const { stdout } = await execute(file, args, {
        encoding: 'utf8',
        cwd: '/',
        env: { HOME: home, PATH: `${path}:${home}/.local/bin`, LC_ALL: 'C', GOMAXPROCS: '2' },
        maxBuffer: 16 * 1024 * 1024,
        timeout: (seconds + 15) * 1000,
        killSignal: 'SIGKILL',
        signal,
      });
      return { code: 0, stdout };
    } catch (e) {
      signal.throwIfAborted();
      const failure = e as { code?: number; stdout?: string; killed?: boolean };
      if (!failure.killed && typeof failure.code === 'number' && typeof failure.stdout === 'string')
        return { code: failure.code, stdout: failure.stdout };
      return { code: -1, stdout: '' };
    }
  };
}
