/**
 * Runs commands on plain Linux hosts (`actions.ssh.hosts`) through the system ssh client. Argv only: every argument is
 * POSIX-quoted into the one string SSH sends, so nothing from a plan is ever read as shell syntax. The only shell
 * text is the fixed prefix below.
 *
 * Every command runs under `timeout -k 10 <secs>s` on the host, so the host itself stops the process at the deadline.
 * That doesn't prove nothing is still happening: `systemctl` and `docker` hand work to a daemon that carries on. So
 * whenever the outcome isn't a plain exit from the command, the step fails with UnknownStateError:
 *
 * - exit 255. ssh failed, but nothing local says reliably whether that was before or after the command started.
 *   Its stderr carries the remote command's stderr too, so matching text in it proves nothing.
 * - exit 124 or 137. The remote `timeout` stopped the process; whatever it asked a daemon to do may still run.
 * - the local deadline passed. ssh runs in its own process group: the whole group is killed, and the step settles
 *   at once as unknown, even if something outside the group still holds ssh's pipes open.
 *
 * The engine then keeps the host locked until the remote `timeout` must have ended the process, and after that until
 * the step's read-only probes prove the host settled, or the owner releases it. Only a failure to start ssh at all
 * (no binary) proves nothing ran.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { quoteArgv } from './argv';
import { tail } from './guest-exec';
import { sleep } from './proxmox-writer';
import { type SshActionsConfig, type SshHostConfig, UNIT, USER } from './ssh-config';
import { resolveDestination, sameDestination } from './ssh-destination';
import { type HostExec, type SshDestination, type SshTarget, UnknownStateError } from './types';

const MAX_OUTPUT = 1024 * 1024;
const MAX_TIMEOUT_MS = 30 * 60_000;
/** `timeout -k 10` needs up to 10 s past the deadline; allow a little more for SSH to report. */
const GRACE_MS = 20_000;
const CONNECT_SECONDS = 10;
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** `timeout`'s exit codes when it stopped the command: TERM (124), or KILL after `-k` (137). */
const TIMED_OUT = new Set([124, 137]);
const UNKNOWN = 'State unknown: check the host';

export interface SshExecOptions {
  /** The ssh and ssh-keygen binaries. Tests point them at fakes. */
  ssh?: string;
  keygen?: string;
  graceMs?: number;
  /** After an unknown end, how long until the remote command must have exited. Default: its timeout plus grace. */
  settleMs?: number;
  /** Where a target resolves now. Default: `ssh -G` and `ssh-keygen -F` (ssh-destination.ts). */
  resolve?: (target: SshTarget) => Promise<SshDestination>;
}

/** `~/x` → `$HOME/x`. Config only allows absolute paths and `~/`. */
const expand = (path: string) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

export function sshTarget(config: SshActionsConfig, host: SshHostConfig, name: string): SshTarget {
  return {
    hostId: host.host_id,
    name,
    ssh: host.ssh,
    sudo: host.sudo,
    units: host.units,
    userUnits: host.user_units,
    unitUser: host.unit_user,
    docker: host.docker,
    // The schema makes sure one of the two is set.
    identityFile: expand(host.identity_file ?? config.identity_file ?? ''),
    knownHostsFile: expand(host.known_hosts_file ?? config.known_hosts_file),
  };
}

/**
 * The `-o` options every ssh call gets, resolving (`ssh -G`) included. Only the configured key is offered
 * (`IdentitiesOnly`), only the configured known_hosts file is read, and ssh never writes to it.
 */
export function sshOptions(target: Pick<SshTarget, 'identityFile' | 'knownHostsFile'>) {
  for (const path of [target.identityFile, target.knownHostsFile]) {
    if (!path.startsWith('/') || /[\s"'=%\\]/.test(path)) throw new Error('Invalid SSH file path');
  }
  return [
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    `ConnectTimeout=${CONNECT_SECONDS}`,
    'PasswordAuthentication=no',
    'KbdInteractiveAuthentication=no',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
    'RequestTTY=no',
    // Never share or leave behind a connection: each command gets its own, with exactly these options.
    'ControlMaster=no',
    'ControlPath=none',
    'ControlPersist=no',
    'IdentitiesOnly=yes',
    `IdentityFile=${target.identityFile}`,
    `UserKnownHostsFile=${target.knownHostsFile}`,
    'GlobalKnownHostsFile=/dev/null',
    'UpdateHostKeys=no',
    'CheckHostIP=no',
  ].flatMap((option) => ['-o', option]);
}

/**
 * argv → ssh's own argv, connecting only where the plan resolved to: its address, port and user are passed
 * explicitly, so a changed alias can't redirect the command. Exported for tests.
 */
export function sshArgs(target: SshTarget, argv: string[], seconds: number) {
  if (!argv.length || argv.some((arg) => typeof arg !== 'string' || /[\0\r\n]/.test(arg))) {
    throw new Error('Invalid command');
  }
  // `-` or an option would make ssh read the destination as a flag; config only allows SSH_DESTINATION anyway.
  if (target.ssh.startsWith('-')) throw new Error('Invalid destination');
  const bound = target.bound;
  if (!bound) throw new Error('SSH host not resolved: plan again');
  const command = quoteArgv(['timeout', '-k', '10', `${seconds}s`, ...argv]);
  return [
    '-T',
    ...sshOptions(target),
    '-o',
    `HostName=${bound.hostname}`,
    '-o',
    `Port=${bound.port}`,
    '-o',
    `User=${bound.user}`,
    '--',
    target.ssh,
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

/** The local environment for ssh and ssh-keygen. */
function localEnv() {
  const env: Record<string, string> = { HOME: homedir(), PATH, LC_ALL: 'C' };
  // The owner's ssh-agent, if Keepwatch runs with one: with IdentitiesOnly it may only sign for identity_file's key.
  // Never forwarded to the host (ForwardAgent=no).
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  return env;
}

export function createSshExec(options: SshExecOptions = {}): HostExec {
  const binary = options.ssh ?? '/usr/bin/ssh';
  const keygen = options.keygen ?? '/usr/bin/ssh-keygen';
  const graceMs = options.graceMs ?? GRACE_MS;
  const resolve =
    options.resolve ??
    ((target: SshTarget) =>
      resolveDestination(target, { ssh: binary, keygen, env: localEnv(), options: sshOptions(target) }));
  return {
    resolve,
    async run(target, argv, timeoutMs) {
      const seconds = Math.max(1, Math.ceil(Math.min(timeoutMs, MAX_TIMEOUT_MS) / 1000));
      const args = sshArgs(target, argv, seconds);
      // Before connecting, nothing has run: a host that resolves elsewhere now is a plain refusal.
      const now = await resolve(target).catch(() => undefined);
      if (!now || !target.bound || !sameDestination(now, target.bound)) {
        throw new Error('SSH host changed since the plan: plan again');
      }
      const env = localEnv();
      /** The remote `timeout` has ended the command by then, whatever happened to our connection. */
      const settled = () => sleep(options.settleMs ?? seconds * 1000 + graceMs);
      return new Promise((ok, reject) => {
        // Its own process group (detached), so the deadline stops ssh and anything it started: a ProxyCommand, say.
        const child = spawn(binary, args, { cwd: '/', env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        const out = collector();
        const err = collector();
        child.stdout.on('data', out.add);
        child.stderr.on('data', err.add);
        let done = false;
        const finish = (settle: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          settle();
        };
        const timer = setTimeout(
          () => {
            killGroup(child.pid);
            // Settle now: a straggler outside the group can hold the pipes open, and `close` would never come.
            finish(() => {
              child.stdout.destroy();
              child.stderr.destroy();
              reject(new UnknownStateError(settled(), UNKNOWN));
            });
          },
          seconds * 1000 + graceMs,
        );
        child.on('error', (error) => {
          // ssh never started (missing binary): nothing ran.
          finish(() => reject(new Error(`SSH failed: ${error.message}`)));
        });
        child.on('close', (code) =>
          finish(() => {
            // Lost connection (255), a signal, or stopped by the remote `timeout`: no proof of what happened.
            if (code === null || code === 255) return reject(new UnknownStateError(settled(), UNKNOWN));
            if (TIMED_OUT.has(code)) {
              return reject(new UnknownStateError(settled(), `Timed out after ${seconds} s: check the host`));
            }
            const stdout = out.done();
            const stderr = err.done();
            ok({ exitCode: code, stdout: stdout.text, stderr: stderr.text, truncated: stdout.cut || stderr.cut });
          }),
        );
      });
    },
  };
}

/** SIGKILL a whole process group. Gone already (ESRCH) is fine. */
function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

/** One word of a probe's argv: fixed text, or the pattern an operand must match. */
type Word = string | RegExp;

/** Whose units: system, the SSH user's, or another user's (`--machine=<user>@ --user`, as root). */
const SCOPES: Word[][] = [[], ['--user'], [new RegExp(`^--machine=${USER.source.slice(1, -1)}@$`), '--user']];
/** A container name or full ID, as the runbook checked it. */
const CONTAINER_REF = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
/** `docker inspect` line for one container: full ID, name, state, when it last started. */
export const CONTAINER_FORMAT = '{{.Id}} {{.Name}} {{.State.Status}} {{.State.StartedAt}}';

/**
 * Every read-only probe the SSH runbooks issue while planning or reconciling, word for word: each option, its value
 * and each operand's position. An option that takes the next word as its value (`--property show`) can't move the
 * verb, because nothing but these exact shapes passes.
 */
const PROBES: Word[][] = [
  ...SCOPES.flatMap((scope) => [
    ['systemctl', '--no-pager', ...scope, 'show', '--property=LoadState', '--value', '--', UNIT],
    ['systemctl', '--no-pager', ...scope, 'show', '--property=ActiveState,SubState,Job', '--', UNIT],
  ]),
  ['journalctl', '--no-pager', '--disk-usage'],
  ['docker', 'inspect', '--type', 'container', '--format', CONTAINER_FORMAT, '--', CONTAINER_REF],
];

const fits = (argv: string[], shape: Word[]) =>
  argv.length === shape.length &&
  shape.every((word, i) => {
    const arg = argv[i] ?? '';
    return typeof word === 'string' ? arg === word : word.test(arg);
  });

/**
 * True only for the exact probes above, optionally as `sudo -n <argv>`. Anything else is refused, so a runbook's plan
 * or reconciliation can't change a host even by mistake.
 */
export function isReadOnly(argv: string[]) {
  const command = argv[0] === 'sudo' && argv[1] === '-n' ? argv.slice(2) : argv;
  return PROBES.some((shape) => fits(command, shape));
}

/** The executor planning and reconciliation get: read-only probes only. */
export function readOnlyExec(exec: HostExec): HostExec {
  return {
    resolve: (target) => exec.resolve(target),
    run: (target, argv, timeoutMs) =>
      isReadOnly(argv)
        ? exec.run(target, argv, timeoutMs)
        : Promise.reject(new Error('Planning cannot change anything')),
  };
}
