/**
 * Runs commands on plain Linux hosts (`actions.ssh.hosts`) through the system ssh client. Argv only: every argument is
 * POSIX-quoted into the one string SSH sends, so nothing from a plan is ever read as shell syntax. The only shell
 * text is the fixed prefix below.
 *
 * Every command runs under `timeout -k 10 <secs>s` on the host, so the host itself stops it at the deadline. If the
 * local ssh process has to be killed, or ssh fails (exit 255) after the command may have started, the step fails with
 * UnknownStateError and the host stays locked until the remote `timeout` must have ended it.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { tail } from './guest-exec';
import { sleep } from './proxmox-writer';
import type { SshHostConfig } from './ssh-config';
import { type HostExec, type SshTarget, UnknownStateError } from './types';

const MAX_OUTPUT = 1024 * 1024;
const MAX_TIMEOUT_MS = 30 * 60_000;
/** `timeout -k 10` needs up to 10 s past the deadline; allow a little more for SSH to report. */
const GRACE_MS = 20_000;
const CONNECT_SECONDS = 10;
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** ssh's own messages for failures before the remote command could start. */
const BEFORE_LOGIN =
  /Could not resolve hostname|Connection refused|Connection timed out|No route to host|Permission denied \(|Host key verification failed/;

const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

export interface SshExecOptions {
  /** The ssh binary. Tests point it at a fake. */
  ssh?: string;
  graceMs?: number;
}

export function sshTarget(host: SshHostConfig, name: string): SshTarget {
  return {
    hostId: host.host_id,
    name,
    ssh: host.ssh,
    sudo: host.sudo,
    units: host.units,
    userUnits: host.user_units,
    unitUser: host.unit_user,
    docker: host.docker,
  };
}

/** argv → ssh's own argv. Exported for tests. */
export function sshArgs(destination: string, argv: string[], seconds: number) {
  if (!argv.length || argv.some((arg) => typeof arg !== 'string' || /[\0\r\n]/.test(arg))) {
    throw new Error('Invalid command');
  }
  // `-` or an option would make ssh read the destination as a flag; config only allows SSH_DESTINATION anyway.
  if (destination.startsWith('-')) throw new Error('Invalid destination');
  const command = ['timeout', '-k', '10', `${seconds}s`, ...argv].map(quote).join(' ');
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `ConnectTimeout=${CONNECT_SECONDS}`,
    '-o',
    'PasswordAuthentication=no',
    '-o',
    'KbdInteractiveAuthentication=no',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'RequestTTY=no',
    '--',
    destination,
    // Fixed text only. XDG_RUNTIME_DIR lets `systemctl --user` reach the SSH user's manager.
    `exec /usr/bin/env -i HOME="$HOME" XDG_RUNTIME_DIR="/run/user/$(id -u)" PATH=${PATH} LC_ALL=C ${command}`,
  ];
}

/** Keeps the last `max` characters of a stream as it arrives. */
function collector(max = MAX_OUTPUT) {
  let text = '';
  let cut = false;
  return {
    add(chunk: Buffer) {
      text += chunk.toString('utf8');
      if (text.length > max * 2) {
        text = text.slice(-max);
        cut = true;
      }
    },
    done() {
      const out = tail(text, max);
      return { text: out.text, cut: cut || out.cut };
    },
  };
}

export function createSshExec(options: SshExecOptions = {}): HostExec {
  const binary = options.ssh ?? '/usr/bin/ssh';
  const graceMs = options.graceMs ?? GRACE_MS;
  return {
    run(target, argv, timeoutMs) {
      const seconds = Math.max(1, Math.ceil(Math.min(timeoutMs, MAX_TIMEOUT_MS) / 1000));
      const args = sshArgs(target.ssh, argv, seconds);
      const home = homedir();
      const env: Record<string, string> = { HOME: home, PATH, LC_ALL: 'C' };
      // The owner's own ssh-agent, if Keepwatch runs with one. Never forwarded to the host (ForwardAgent=no).
      if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
      /** The remote `timeout` has ended the command by then, whatever happened to our connection. */
      const settled = () => sleep(seconds * 1000 + graceMs);
      return new Promise((resolve, reject) => {
        const child = spawn(binary, args, { cwd: '/', env, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = collector();
        const err = collector();
        child.stdout.on('data', out.add);
        child.stderr.on('data', err.add);
        let killed = false;
        const timer = setTimeout(
          () => {
            killed = true;
            child.kill('SIGKILL');
          },
          seconds * 1000 + graceMs,
        );
        child.on('error', (error) => {
          clearTimeout(timer);
          // ssh never started (missing binary): nothing ran.
          reject(new Error(`SSH failed: ${error.message}`));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (killed || code === null) return reject(new UnknownStateError(settled()));
          const stdout = out.done();
          const stderr = err.done();
          if (code === 255) {
            // ssh itself failed. Before login, nothing ran; later, the command may still be running.
            const before = BEFORE_LOGIN.exec(stderr.text);
            if (before && !stdout.text) return reject(new Error(`SSH failed: ${before[0]}`));
            return reject(new UnknownStateError(settled()));
          }
          // 124: `timeout` stopped it at the deadline, so nothing is left running.
          if (code === 124) return reject(new Error(`Command timed out after ${seconds} s`));
          resolve({ exitCode: code, stdout: stdout.text, stderr: stderr.text, truncated: stdout.cut || stderr.cut });
        });
      });
    },
  };
}
