/**
 * Runbooks for plain Linux hosts over SSH (`actions.ssh.hosts`): restart-unit and vacuum-journal. Also the SSH
 * helpers restart-container uses on these hosts.
 *
 * Every command is a fixed argv run through `ctx.ssh`. Params are checked against strict patterns and against the
 * host's config (allowlisted units) before they reach an argv; plans probe read-only and show the exact command,
 * including `sudo -n`, so a sudoers file can allow exactly those lines (docs/security.md#ssh-hosts).
 *
 * Each change step says how to tell, read-only, whether the host settled when its outcome is unknown (`reconcile`):
 * a lost connection or a timeout doesn't prove the work stopped.
 */
import { type HostDetail, parseUnitRef, type Runbook } from '@keepwatch/shared';
import { UNIT } from '../ssh-config';
import {
  type ActionContext,
  ActionError,
  type DescribeContext,
  type ExecStep,
  type Reconciled,
  type RunbookImpl,
  type SshTarget,
  UnknownStateError,
} from '../types';
import { blocked, invalid, onlyParams, planned, show } from './disk';

/**
 * `systemctl` and `journalctl` always with `--no-pager`, so a pager (a shell escape under sudo) never comes into
 * play, whatever the environment or terminal. The sudoers sample lists the same words.
 */
const SYSTEMCTL = ['systemctl', '--no-pager'];

/** How long to wait before checking a restarted unit. Tests shorten it. */
export const hostWaits = { unitMs: 3_000 };

const up = (host: HostDetail) => host.status !== 'down' && host.status !== 'unknown';
const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '');

/** Most host lines a step keeps, and how long each may be. */
const LOG_LINES = 20;
const LOG_CHARS = 200;
/**
 * A host output line as the step log keeps it: printable ASCII only, cut short. The log is redacted too (engine), but
 * a host can print anything, so nothing long or binary reaches run history.
 */
export const logLine = (line: string) => {
  const clean = line.replace(/[^\x20-\x7e]/g, '?').trim();
  return clean.length > LOG_CHARS ? `${clean.slice(0, LOG_CHARS - 1)}…` : clean;
};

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
  for (const line of [...lines(out.stdout), ...lines(out.stderr)].slice(-LOG_LINES)) ctx.log(logLine(line));
  if (out.exitCode !== 0) {
    const last = lines(out.stderr).at(-1) ?? lines(out.stdout).at(-1);
    throw new Error(`${argv[0]} exited ${out.exitCode}${last ? `: ${logLine(last)}` : ''}`);
  }
  return out.stdout;
}

/**
 * Read-only probe during planning: complete output or undefined. Throws only a refusal the owner should see (too many
 * probes at once), never for the host's own failure.
 */
export async function hostProbe(ctx: ActionContext, target: SshTarget, argv: string[]) {
  try {
    const out = await ctx.ssh.run(target, argv, 30_000);
    return out.exitCode === 0 && !out.truncated ? out.stdout : undefined;
  } catch (error) {
    if (error instanceof ActionError) throw error;
    return undefined;
  }
}

/** A step that changes the host. None of these can be undone, and each says how to probe it after an unknown end. */
export function hostStep(
  target: SshTarget,
  label: string,
  argv: string[],
  timeoutMs: number,
  reconcile: (ctx: ActionContext) => Promise<Reconciled>,
): ExecStep {
  return {
    label,
    where: 'host',
    command: show(argv),
    effect: 'change',
    irreversible: true,
    run: async (ctx) => {
      await hostExec(ctx, target, argv, timeoutMs);
    },
    reconcile,
  };
}

/**
 * A step that only reads the host to verify a change. Losing the connection here leaves nothing running, so it is a
 * plain failed check rather than an unknown state.
 */
export function hostCheck(
  target: SshTarget,
  label: string,
  argv: string[],
  verify: (out: { exitCode: number; stdout: string }, ctx: ActionContext) => void,
  waitMs = 0,
): ExecStep {
  return {
    label,
    where: 'host',
    command: show(argv),
    effect: 'check',
    run: async (ctx) => {
      if (waitMs) await pause(ctx, waitMs);
      const out = await ctx.ssh.run(target, argv, 20_000).catch((error: unknown) => {
        throw error instanceof UnknownStateError ? new Error('Lost the host while checking') : error;
      });
      verify(out, ctx);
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

/**
 * Select values: `nginx.service` (a system unit), `user/syncthing.service` (`unit_user`'s, else the SSH user's) or
 * `user/alice/syncthing.service` (alice's), read by the shared unit-reference parser as app components are.
 */
interface UnitChoice {
  unit: string;
  scope: 'system' | 'user';
  /** Named in the entry (`user/<user>/<unit>`): that user's manager, as root. */
  user?: string;
}

function unitChoice(raw: unknown): UnitChoice | undefined {
  if (typeof raw !== 'string' || raw.length > 200) return undefined;
  const ref = parseUnitRef(raw);
  if (!UNIT.test(ref.name)) return undefined;
  if (ref.scope !== 'user') return { unit: ref.name, scope: 'system' };
  return ref.user ? { unit: ref.name, scope: 'user', user: ref.user } : { unit: ref.name, scope: 'user' };
}

const restartInfo: Runbook = {
  id: 'restart-unit',
  name: 'Restart a service',
  icon: 'restart',
  why: 'Checks it comes back',
  risk: 'low',
  targets: [],
  params: [{ key: 'unit', label: 'Service', kind: 'select', required: true }],
  snapshot: false,
};

/** The SSH user when the destination names it (`keepwatch@host`); an ssh_config alias doesn't say. */
const sshUser = (target: SshTarget) => /^([^@]+)@/.exec(target.ssh)?.[1];

/** Whose user unit a choice is: the user it names, else `unit_user`, else the SSH user. */
const ownerOf = (target: SshTarget, choice: UnitChoice) => choice.user ?? target.unitUser;

/** How a unit appears in choices, steps and results: whose it is, for a user unit. */
function unitLabel(target: SshTarget, choice: UnitChoice) {
  if (choice.scope === 'system') return choice.unit;
  const owner = ownerOf(target, choice) ?? sshUser(target);
  return owner ? `${choice.unit} (user ${owner})` : `${choice.unit} (SSH user's)`;
}

/**
 * How to reach a unit. System units: read as the SSH user, restart as root. The SSH user's own user units: all as the
 * SSH user. Another user's (named in the entry, or `unit_user`): all as root through `--machine=<user>@`, which needs
 * root to reach. Same command words as before, so the sudoers sample's lines match.
 */
function unitScope(target: SshTarget, choice: UnitChoice) {
  const self = (argv: string[]) => argv;
  const sudo = (argv: string[]) => root(target, argv);
  if (choice.scope === 'system') return { systemctl: SYSTEMCTL, read: self, write: sudo };
  const owner = ownerOf(target, choice);
  if (!owner) return { systemctl: [...SYSTEMCTL, '--user'], read: self, write: self };
  return { systemctl: [...SYSTEMCTL, `--machine=${owner}@`, '--user'], read: sudo, write: sudo };
}

/** `user_units` entries are `unit` or `user/<user>/<unit>` (ssh-config keeps them so). */
const userChoice = (entry: string) => (entry.startsWith('user/') ? entry : `user/${entry}`);
const choices = (target: SshTarget) => [...target.units, ...target.userUnits.map(userChoice)];

/** Whether the host's config lists this exact choice. */
function allowed(target: SshTarget, choice: UnitChoice) {
  if (choice.scope === 'system') return target.units.includes(choice.unit);
  return target.userUnits.includes(choice.user ? `user/${choice.user}/${choice.unit}` : choice.unit);
}

/** States in which systemd is still working on the unit. */
const MOVING = new Set(['activating', 'deactivating', 'reloading', 'refreshing']);

/** systemd state names (`active`, `start-pre`) and job ids: anything else is not a state we read. */
const STATE_WORD = /^[a-z][a-z-]{0,31}$/;
const JOB_ID = /^(?:\d{1,10})?$/;

/**
 * `systemctl show --property=ActiveState,SubState,Job` → the unit's state, or undefined unless every value is a plain
 * state word (and the job an id or empty), so nothing else from the host reaches the run's log.
 */
export function unitState(text: string | undefined) {
  const found = properties(text);
  const active = found.get('ActiveState') ?? '';
  const sub = found.get('SubState') ?? '';
  const job = found.get('Job');
  if (!STATE_WORD.test(active) || !STATE_WORD.test(sub) || job === undefined || !JOB_ID.test(job)) return;
  return { active, sub, job };
}

/** `systemctl show` output → its properties. */
export const properties = (text: string | undefined) =>
  new Map(
    lines(text ?? '').flatMap((line) => {
      const at = line.indexOf('=');
      return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()] as const] : [];
    }),
  );

export const restartUnit: RunbookImpl = {
  id: 'restart-unit',
  describe(ctx) {
    const hosts = sshHosts(ctx, (target) => choices(target).length > 0);
    // Each host offers only its own units.
    const hostOptions = Object.fromEntries(
      hosts.map((target) => [
        target.hostId,
        choices(target).map((value) => ({ value, label: unitLabel(target, unitChoice(value) as UnitChoice) })),
      ]),
    );
    return {
      ...restartInfo,
      targets: hosts.map((target) => target.hostId),
      params: restartInfo.params.map((param) => ({ ...param, hostOptions })),
      unavailable: hosts.length ? undefined : 'No SSH hosts with services',
    };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['unit']);
    const choice = unitChoice(params.unit);
    if (!choice) invalid('Invalid unit');
    const { unit } = choice;
    const target = hostTarget(ctx, hostId);
    const clean = { unit: params.unit as string };
    if (!allowed(target, choice)) return blocked(restartInfo, hostId, clean, 'Service not allowed on this host');
    // The config refuses this already; a target built some other way still never runs it without sudo.
    if (ownerOf(target, choice) && !target.sudo) {
      return blocked(restartInfo, hostId, clean, "Another user's service needs sudo");
    }
    const label = unitLabel(target, choice);
    const { systemctl, read, write } = unitScope(target, choice);
    const loaded = await hostProbe(
      ctx,
      target,
      read([...systemctl, 'show', '--property=LoadState', '--value', '--', unit]),
    );
    if (loaded === undefined) return blocked(restartInfo, hostId, clean, 'Cannot reach the host');
    if (loaded.trim() !== 'loaded') return blocked(restartInfo, hostId, clean, 'Service not found');
    const restart = write([...systemctl, 'restart', '--', unit]);
    const check = read([...systemctl, 'is-active', '--', unit]);
    const state = read([...systemctl, 'show', '--property=ActiveState,SubState,Job', '--', unit]);
    /** Settled when systemd has no job queued for the unit and it isn't between states. */
    const reconcile = async (run: ActionContext): Promise<Reconciled> => {
      const found = unitState(await hostProbe(run, target, state));
      if (!found) return { settled: false, note: 'cannot read the service' };
      const { active, sub, job } = found;
      run.log(`ActiveState=${active} SubState=${sub} Job=${job}`);
      const settled = !job && !MOVING.has(active);
      return { settled, note: settled ? `${unit} is ${active}` : `${unit} is still ${active}` };
    };
    const steps: ExecStep[] = [
      hostStep(target, `Restart ${label}`, restart, 3 * 60_000, reconcile),
      hostCheck(
        target,
        'Check it is active',
        check,
        (out, run) => {
          const said = out.stdout.trim();
          const status = STATE_WORD.test(said) ? said : 'unknown';
          run.log(status);
          if (out.exitCode !== 0 || status !== 'active') throw new Error(`${unit} is ${status}`);
        },
        hostWaits.unitMs,
      ),
    ];
    return {
      plan: planned(restartInfo, hostId, clean, steps, { estimate: 15 }),
      steps,
      result: async () => `Restarted ${label}`,
    };
  },
};

/* ---------------------------------------------------------------------------------------- vacuum-journal */

/** Fixed sizes, so a sudoers file can list each command exactly. */
export const JOURNAL_SIZES = ['100M', '250M', '500M', '1G'] as const;
const DISK_USAGE = ['journalctl', '--no-pager', '--disk-usage'];
/** The transient unit the vacuum runs in. Fixed, so sudoers can name it and a second vacuum can't start beside it. */
export const VACUUM_UNIT = 'keepwatch-journal-vacuum.service';
/** The vacuum step's own deadline; systemd stops the unit well inside it (`RuntimeMaxSec` + `TimeoutStopSec`). */
const VACUUM_MS = 5 * 60_000;
const VACUUM_RUNTIME_SEC = 240;
const VACUUM_STOP_SEC = 30;
/** Read as the SSH user: unit state comes from systemd over D-Bus, not from /proc, so `hidepid` doesn't hide it. */
export const VACUUM_STATE = [...SYSTEMCTL, 'show', '--property=ActiveState,SubState,Job', '--', VACUUM_UNIT];

/**
 * `journalctl --vacuum-size` as a transient systemd unit. systemd tracks every process of the unit by its cgroup, so
 * the unit is inactive only once every one of them has exited, whatever became of `sudo`, `timeout` or the SSH
 * connection. `RuntimeMaxSec` makes systemd itself stop it (the whole cgroup) before the step's deadline; a process it
 * can't kill (stuck in I/O) keeps the unit `deactivating`, and the host held. `--wait` returns the vacuum's exit code.
 */
export const vacuumCommand = (size: string) => [
  'systemd-run',
  `--unit=${VACUUM_UNIT}`,
  '--collect',
  '--wait',
  '--quiet',
  `--property=RuntimeMaxSec=${VACUUM_RUNTIME_SEC}`,
  `--property=TimeoutStopSec=${VACUUM_STOP_SEC}`,
  '--',
  'journalctl',
  '--no-pager',
  `--vacuum-size=${size}`,
];

/**
 * Positive evidence only: the vacuum's unit is gone or stopped (`inactive` or `failed`) with no job queued. Anything
 * else, including a probe that fails or prints something odd, is not settled.
 */
export const vacuumSettled = (state: ReturnType<typeof unitState>) =>
  Boolean(state && !state.job && (state.active === 'inactive' || state.active === 'failed'));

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

/**
 * "Archived and active journals take up 1.2G in the file system." → "1.2G". Only a bounded number and unit
 * (systemd's `format_bytes`: 512B, 8.0K, 1.2G): anything else on that line is dropped, never stored.
 */
const JOURNAL_SIZE = /^Archived and active journals take up (\d{1,4}(?:\.\d{1,2})?[BKMGTPE]) in the file system\.?$/m;
export const journalSize = (text: string | undefined) => JOURNAL_SIZE.exec((text ?? '').slice(0, 4096))?.[1];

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
    // Another vacuum (one held earlier, or started by hand under this unit name) must be over first.
    const previous = unitState(await hostProbe(ctx, target, VACUUM_STATE));
    if (!previous) return blocked(vacuumInfo, hostId, { size }, 'Cannot reach the host');
    if (!vacuumSettled(previous)) return blocked(vacuumInfo, hostId, { size }, 'A vacuum is still running');
    /** Settled only when systemd says the vacuum's unit has stopped: see `vacuumCommand`. */
    const reconcile = async (run: ActionContext): Promise<Reconciled> => {
      const state = unitState(await hostProbe(run, target, VACUUM_STATE));
      if (!state) return { settled: false, note: 'cannot check the host' };
      run.log(`ActiveState=${state.active} SubState=${state.sub} Job=${state.job}`);
      if (!vacuumSettled(state)) return { settled: false, note: `vacuum still ${state.active}` };
      return { settled: true, note: `journal uses ${journalSize(await hostProbe(run, target, usage)) ?? '?'}` };
    };
    let after: string | undefined;
    const steps: ExecStep[] = [
      hostStep(target, `Keep newest ${size}`, root(target, vacuumCommand(size)), VACUUM_MS, reconcile),
      hostCheck(target, 'Check journal size', usage, (out) => {
        after = out.exitCode === 0 ? journalSize(out.stdout) : undefined;
        if (!after) throw new Error('Cannot read journal size');
      }),
    ];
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

export const hostRunbooks: RunbookImpl[] = [restartUnit, vacuumJournal];
