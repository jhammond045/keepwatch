/**
 * Runbooks for plain Linux hosts over SSH (`actions.ssh.hosts`): restart-unit, security-updates, vacuum-journal. Also
 * the SSH helpers restart-container uses on these hosts.
 *
 * Every command is a fixed argv run through `ctx.ssh`. Params are checked against strict patterns and against the
 * host's config (allowlisted units) before they reach an argv; plans probe read-only and show the exact command,
 * including `sudo -n`, so a sudoers file can allow exactly those lines (docs/security.md#ssh-hosts).
 */
import type { HostDetail, Runbook, RunbookParam } from '@keepwatch/shared';
import { parseUpdates } from '../../security/parse';
import { UNIT } from '../ssh-config';
import {
  type ActionContext,
  ActionError,
  type DescribeContext,
  type ExecStep,
  type RunbookImpl,
  type SshTarget,
} from '../types';
import { blocked, invalid, onlyParams, planned, show } from './disk';

/** How long to wait before checking a restarted unit. Tests shorten it. */
export const hostWaits = { unitMs: 3_000 };

const up = (host: HostDetail) => host.status !== 'down' && host.status !== 'unknown';
const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '');

/** Running Keepwatch hosts that are listed in `actions.ssh.hosts` (and pass `ok`). */
export function sshHosts(ctx: DescribeContext, ok: (target: SshTarget) => boolean = () => true) {
  return ctx
    .hosts()
    .filter((host) => up(host))
    .flatMap((host) => {
      const target = ctx.sshTarget(host.id);
      return target && ok(target) ? [target] : [];
    });
}

export function hostTarget(ctx: DescribeContext, hostId: string): SshTarget {
  const target = ctx.sshTarget(hostId);
  const host = ctx.hosts().find((h) => h.id === hostId);
  if (!target || !host) throw new ActionError('Not an SSH host', 404);
  if (!up(host)) invalid(`${target.name} is not running`);
  return target;
}

/** A command that needs root: `sudo -n` (never prompts) unless the host's SSH user already is allowed to run it. */
export const root = (target: SshTarget, argv: string[]) => (target.sudo ? ['sudo', '-n', ...argv] : argv);

/** Run argv on the host, stream its output into the step log, and throw on a non-zero exit. */
export async function hostExec(
  ctx: ActionContext,
  target: SshTarget,
  argv: string[],
  timeoutMs: number,
  /** The caller checks every line: refuse output that was cut. */
  complete = false,
) {
  const out = await ctx.ssh.run(target, argv, timeoutMs);
  if (complete && out.truncated) throw new Error(`${argv[0]} output too long to check`);
  for (const line of [...lines(out.stdout), ...lines(out.stderr)]) ctx.log(line);
  if (out.exitCode !== 0) {
    const last = lines(out.stderr).at(-1) ?? lines(out.stdout).at(-1) ?? '';
    throw new Error(`${argv[0]} exited ${out.exitCode}${last ? `: ${last}` : ''}`);
  }
  return out.stdout;
}

/** Read-only probe during planning: complete output or undefined. Never throws. */
export async function hostProbe(ctx: ActionContext, target: SshTarget, argv: string[]) {
  try {
    const out = await ctx.ssh.run(target, argv, 30_000);
    return out.exitCode === 0 && !out.truncated ? out.stdout : undefined;
  } catch {
    return undefined;
  }
}

export function hostStep(target: SshTarget, label: string, argv: string[], timeoutMs: number): ExecStep {
  return {
    label,
    where: 'host',
    command: show(argv),
    run: async (ctx) => {
      await hostExec(ctx, target, argv, timeoutMs);
    },
  };
}

/** A bounded wait that stops early when the run is cancelled. */
export function pause(ctx: ActionContext, ms: number) {
  return new Promise<void>((resolve, reject) => {
    if (ctx.signal.aborted) return reject(new Error('Cancelled'));
    const stop = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    ctx.signal.addEventListener('abort', stop, { once: true });
  });
}

/* ------------------------------------------------------------------------------------------- restart-unit */

/** Select values: `nginx.service` (system) or `user/syncthing.service` (the SSH user's manager). */
const UNIT_CHOICE = new RegExp(`^(user/)?(${UNIT.source.slice(1, -1)})$`);

const unitParam: RunbookParam = { key: 'unit', label: 'Service', kind: 'select', required: true };
const restartInfo: Runbook = {
  id: 'restart-unit',
  name: 'Restart a service',
  icon: 'restart',
  why: 'Checks it comes back',
  risk: 'low',
  targets: [],
  params: [unitParam],
  snapshot: false,
};
const unitLabel = (value: string) => (value.startsWith('user/') ? `${value.slice(5)} (user)` : value);

/**
 * How to reach a unit. System units: read as the SSH user, restart as root. The SSH user's own user units: all as the
 * SSH user. Another user's (`unit_user`): all as root through `--machine=<user>@`, which needs root to reach.
 */
function unitScope(target: SshTarget, user: boolean) {
  const self = (argv: string[]) => argv;
  const sudo = (argv: string[]) => root(target, argv);
  if (!user) return { systemctl: ['systemctl'], read: self, write: sudo };
  if (!target.unitUser) return { systemctl: ['systemctl', '--user'], read: self, write: self };
  return { systemctl: ['systemctl', `--machine=${target.unitUser}@`, '--user'], read: sudo, write: sudo };
}

const choices = (target: SshTarget) => [...target.units, ...target.userUnits.map((unit) => `user/${unit}`)];

export const restartUnit: RunbookImpl = {
  id: 'restart-unit',
  describe(ctx) {
    const hosts = sshHosts(ctx, (target) => choices(target).length > 0);
    const values = [...new Set(hosts.flatMap(choices))].sort();
    return {
      ...restartInfo,
      targets: hosts.map((target) => target.hostId),
      params: [{ ...unitParam, options: values.map((value) => ({ value, label: unitLabel(value) })) }],
      unavailable: hosts.length ? undefined : 'No SSH hosts with services',
    };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['unit']);
    const raw = params.unit;
    const match = typeof raw === 'string' ? UNIT_CHOICE.exec(raw) : null;
    const unit = match?.[2];
    if (!match || !unit) invalid('Invalid unit');
    const user = Boolean(match[1]);
    const target = hostTarget(ctx, hostId);
    const clean = { unit: raw as string };
    if (!(user ? target.userUnits : target.units).includes(unit)) {
      return blocked(restartInfo, hostId, clean, 'Service not allowed on this host');
    }
    const { systemctl, read, write } = unitScope(target, user);
    const state = await hostProbe(
      ctx,
      target,
      read([...systemctl, 'show', '--property=LoadState', '--value', '--', unit]),
    );
    if (state === undefined) return blocked(restartInfo, hostId, clean, 'Cannot reach the host');
    if (state.trim() !== 'loaded') return blocked(restartInfo, hostId, clean, 'Service not found');
    const restart = write([...systemctl, 'restart', '--', unit]);
    const check = read([...systemctl, 'is-active', '--', unit]);
    const steps: ExecStep[] = [
      hostStep(target, `Restart ${unit}`, restart, 3 * 60_000),
      {
        label: 'Check it is active',
        where: 'host',
        command: show(check),
        run: async (run) => {
          await pause(run, hostWaits.unitMs);
          const out = await run.ssh.run(target, check, 20_000);
          const status = out.stdout.trim() || 'unknown';
          run.log(status);
          if (out.exitCode !== 0 || status !== 'active') throw new Error(`${unit} is ${status}`);
        },
      },
    ];
    return {
      plan: planned(restartInfo, hostId, clean, steps, { estimate: 15 }),
      steps,
      result: async () => `Restarted ${unit}`,
    };
  },
};

/* --------------------------------------------------------------------------------------- security-updates */

/** Debian package names (policy 5.6.1), so a name can never look like an option. */
const PACKAGE = /^[a-z0-9][a-z0-9+.-]{1,127}$/;
const MAX_PACKAGES = 200;
const APT_LIST = ['apt', 'list', '--upgradable'];

const updatesInfo: Runbook = {
  id: 'security-updates',
  name: 'Apply security updates',
  icon: 'shield',
  why: 'Only what the scan found',
  risk: 'downtime',
  targets: [],
  params: [],
  snapshot: false,
};

const securityNames = (ctx: DescribeContext, hostId: string) =>
  new Set(
    ctx
      .security(hostId)
      ?.updates.filter((update) => update.security)
      .map((update) => update.name) ?? [],
  );

/** The security updates APT lists now, or undefined when the output can't be read. */
async function pendingNow(ctx: ActionContext, target: SshTarget, complete: boolean) {
  const text = complete ? await hostExec(ctx, target, APT_LIST, 60_000, true) : await hostProbe(ctx, target, APT_LIST);
  if (text === undefined) return undefined;
  try {
    return parseUpdates(text);
  } catch {
    return undefined;
  }
}

export const securityUpdates: RunbookImpl = {
  id: 'security-updates',
  describe(ctx) {
    const hosts = sshHosts(ctx, (target) => securityNames(ctx, target.hostId).size > 0);
    return {
      ...updatesInfo,
      targets: hosts.map((target) => target.hostId),
      unavailable: hosts.length ? undefined : 'No security updates',
    };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, []);
    const target = hostTarget(ctx, hostId);
    const scanned = securityNames(ctx, hostId);
    if (!scanned.size) return blocked(updatesInfo, hostId, {}, 'No security updates in the last scan');
    const now = await pendingNow(ctx, target, false);
    if (!now) return blocked(updatesInfo, hostId, {}, 'Cannot read APT updates on the host');
    // What the scan reported that is still pending now, from the security pocket.
    const updates = now.filter((update) => update.security && scanned.has(update.name));
    if (!updates.length) return blocked(updatesInfo, hostId, {}, 'Already up to date');
    if (updates.length > MAX_PACKAGES) return blocked(updatesInfo, hostId, {}, `More than ${MAX_PACKAGES} packages`);
    if (updates.some((update) => !PACKAGE.test(update.name))) {
      return blocked(updatesInfo, hostId, {}, 'Unexpected package name');
    }
    const names = updates.map((update) => update.name).sort();
    const apt = [
      'apt-get',
      '-q',
      '-y',
      '-o',
      'Dpkg::Options::=--force-confdef',
      '-o',
      'Dpkg::Options::=--force-confold',
      'install',
      '--only-upgrade',
      '--',
      ...names,
    ];
    // sudo passes DEBIAN_FRONTEND only when sudoers keeps it (see the sample); without sudo, `env` sets it.
    const install = target.sudo
      ? ['sudo', '-n', 'DEBIAN_FRONTEND=noninteractive', ...apt]
      : ['env', 'DEBIAN_FRONTEND=noninteractive', ...apt];
    const steps: ExecStep[] = [
      hostStep(target, `Update ${names.length} packages`, install, 20 * 60_000),
      {
        label: 'Check none still pending',
        where: 'host',
        command: show(APT_LIST),
        run: async (run) => {
          const after = await pendingNow(run, target, true);
          if (!after) throw new Error('Cannot read APT updates');
          const left = after.filter((update) => names.includes(update.name)).map((update) => update.name);
          if (left.length) throw new Error(`Still pending: ${left.join(', ')}`);
        },
      },
    ];
    return {
      plan: planned(updatesInfo, hostId, { packages: names }, steps, {
        estimate: 60 + 10 * names.length,
        dryRun: updates.map((update) => ({ label: `${update.name} ${update.installed} → ${update.candidate}` })),
      }),
      steps,
      result: async () => `${names.length} ${names.length === 1 ? 'package' : 'packages'} updated`,
    };
  },
};

/* ---------------------------------------------------------------------------------------- vacuum-journal */

/** Fixed sizes, so a sudoers file can list each command exactly. */
export const JOURNAL_SIZES = ['100M', '250M', '500M', '1G'] as const;
const DISK_USAGE = ['journalctl', '--disk-usage'];

const vacuumInfo: Runbook = {
  id: 'vacuum-journal',
  name: 'Shrink the journal',
  icon: 'broom',
  why: 'Keeps recent logs',
  risk: 'low',
  targets: [],
  params: [
    {
      key: 'size',
      label: 'Keep',
      kind: 'select',
      required: true,
      default: '500M',
      options: JOURNAL_SIZES.map((size) => ({ value: size, label: size.replace(/([MG])$/, ' $1B') })),
    },
  ],
  snapshot: false,
};

/** "Archived and active journals take up 1.2G in the file system." → "1.2G". */
export const journalSize = (text: string | undefined) => /take up (\S+) in the file system/.exec(text ?? '')?.[1];

export const vacuumJournal: RunbookImpl = {
  id: 'vacuum-journal',
  describe(ctx) {
    const hosts = sshHosts(ctx);
    return {
      ...vacuumInfo,
      targets: hosts.map((target) => target.hostId),
      unavailable: hosts.length ? undefined : 'No SSH hosts',
    };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['size']);
    const size = JOURNAL_SIZES.find((value) => value === (params.size ?? '500M'));
    if (!size) invalid('Invalid size');
    const target = hostTarget(ctx, hostId);
    const usage = root(target, DISK_USAGE);
    const before = journalSize(await hostProbe(ctx, target, usage));
    if (!before) return blocked(vacuumInfo, hostId, { size }, 'Cannot read journal size');
    const steps: ExecStep[] = [
      hostStep(target, `Keep newest ${size}`, root(target, ['journalctl', `--vacuum-size=${size}`]), 5 * 60_000),
    ];
    let after: string | undefined;
    steps.push({
      label: 'Check journal size',
      where: 'host',
      command: show(usage),
      run: async (run) => {
        after = journalSize(await hostExec(run, target, usage, 60_000));
        if (!after) throw new Error('Cannot read journal size');
      },
    });
    return {
      plan: planned(vacuumInfo, hostId, { size }, steps, {
        estimate: 20,
        dryRun: [{ label: `Journal uses ${before}` }],
      }),
      steps,
      result: async () => (after ? `Journal ${before} → ${after}` : undefined),
    };
  },
};

export const hostRunbooks: RunbookImpl[] = [restartUnit, securityUpdates, vacuumJournal];
