/**
 * Action engine: plans, runs, approvals, rollback, progress events. Owner: Builder G.
 *
 * Safety: nothing runs unless config `actions.enabled` is true (live) and the run was approved: the owner's own run
 * of their plan, or an owner decision on an Approval for assistant/schedule requests. Plans expire and run once.
 * Planning gets a writer that refuses every change and an SSH executor that runs read-only probes only. One run per
 * host at a time; failed runs undo finished steps in reverse. A step whose outcome is unknown (timeout, lost
 * connection) keeps its hosts locked until read-only probes prove they settled, or the owner releases them. Demo mode
 * simulates on timers and never talks to anything.
 */

import { randomUUID } from 'node:crypto';
import type { DemoSet } from '@keepwatch/fixtures';
import { actions as demoActions, assistant as demoAssistant, plan as demoPlan } from '@keepwatch/fixtures/actions';
import type {
  ActionPlan,
  ActionRun,
  ActionsView,
  Approval,
  HostDetail,
  LogLine,
  RunbookId,
  RunStep,
  ServiceSummary,
} from '@keepwatch/shared';
import { readPasswordHash } from '../auth';
import type { Config } from '../config';
import { createGuestExec } from './guest-exec';
import { limitProbes, type ProbeLimits } from './probe-limit';
import { createProxmoxWriter, refusingWriter, rollbackTo, sleep } from './proxmox-writer';
import { redact } from './redact';
import { runbooks as allRunbooks } from './runbooks';
import { describeDestination, NO_HOST_KEY, sameDestination } from './ssh-destination';
import { createSshExec, readOnlyExec, sshTarget } from './ssh-exec';
import { ActionStore } from './store';
import {
  type ActionContext,
  ActionError,
  type DescribeContext,
  type ExecStep,
  type GuestExec,
  type GuestTarget,
  type HostExec,
  type PlannedRunbook,
  type ProxmoxWriter,
  type RunbookImpl,
  type SshTarget,
  UnknownStateError,
} from './types';

export { redact } from './redact';
export { ActionError } from './types';

export interface PlanInput {
  runbookId: RunbookId;
  hostId: string;
  params: Record<string, string | number | string[]>;
}

/** What the store hands the engine. Lead-owned seam: ask under "Lead wiring" if you need more. */
export interface EngineDeps {
  /** Directory for the engine's own SQLite file (runs, approvals). */
  dataDir: string;
  memory?: boolean;
  demoSet(): DemoSet;
  details(): HostDetail[];
  services(): ServiceSummary[];
  /** Tell the web (SSE) that actions changed. */
  changed(): void;
  /** Every audit line also goes to the log store. */
  audit?(line: LogLine): void;
  /** Demo: a simulated `cloud-backup` run finished `done`. Flips the demo switch; returns the run's result line. */
  demoCloud?(plan: ActionPlan, startedAt: string, finishedAt: string): string | undefined;
  /** Demo: a simulated `power-schedule` run finished `done`. Saves the schedule; returns the run's result line. */
  demoSchedule?(plan: ActionPlan): string | undefined;
}

/** Test seams. Live defaults come from config (Proxmox writer + guest agent); demo never uses them. */
export interface EngineOptions {
  proxmox?: ProxmoxWriter;
  guest?: GuestExec;
  /** Commands on `actions.ssh.hosts`. Default: the system ssh client. */
  ssh?: HostExec;
  runbooks?: RunbookImpl[];
  now?: () => Date;
  /** Demo: how long each simulated step takes. */
  demoStepMs?: number;
  /** Shutdown: how long `close()` waits for running undo and the sweep. */
  drainMs?: number;
  /** After an unknown outcome: how often, and how far apart, to probe whether the host settled. */
  reconcileTries?: number;
  reconcileMs?: number;
  /**
   * Another process (stdio MCP) that shares the database: it reads, plans and lists approvals but never acts, so it
   * doesn't recover (mark the server's runs interrupted), sweep, run, decide, roll back or cancel.
   */
  passive?: boolean;
  /** Schedule requests the owner approved in advance (cloud backup, power schedules). Default: none. */
  preApproved?: (plan: ActionPlan) => boolean;
  /**
   * Whether an owner password is set. Without one, live planning on SSH hosts is refused (it runs real probes, and
   * loopback MCP needs no token then), like the HTTP actions routes. Default: read from config.
   */
  ownerLogin?: boolean;
  /** Caps on concurrent read-only SSH probes. Default: `PROBE_LIMITS`. */
  probeLimits?: ProbeLimits;
}

interface Planned {
  plan: ActionPlan;
  steps: ExecStep[];
  result?: PlannedRunbook['result'];
  /** Who made the plan: the owner runs only their own; assistant plans go through an Approval. */
  createdBy: 'owner' | 'assistant';
  /** Every host the run touches (the plan's host first). All are locked while it runs. */
  hosts: string[];
  /** An SSH plan's host, bound to where it resolved when planned: run and approve check it still resolves there. */
  bound?: SshTarget;
}

interface Active {
  run: ActionRun;
  controller: AbortController;
  done: Promise<void>;
}

/** Started once the run is saved: each resolves when its hosts may be unlocked. */
type Holds = (() => Promise<void>)[];

const SNAPSHOT_KEEP_MS = 3 * 86_400_000;
const SWEEP_MS = 3_600_000;
const TASK_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LINES = 20;
const RECENT_RUNS = 50;
const AUDIT_LINES = 200;
const DRAIN_MS = 60_000;
const RECONCILE_TRIES = 3;
const RECONCILE_MS = 15_000;

/**
 * What the owner approves is exactly what runs: previews and pending approvals show commands and params unredacted.
 * Once an approval is decided or expires it becomes history, and history keeps no credentials.
 */
const redactPlan = (plan: ActionPlan): ActionPlan => ({
  ...plan,
  params: Object.fromEntries(
    Object.entries(plan.params).map(([key, value]) => [
      key,
      typeof value === 'string' ? redact(value) : Array.isArray(value) ? value.map(redact) : value,
    ]),
  ),
  steps: plan.steps.map((step) => (step.command ? { ...step, command: redact(step.command) } : step)),
});
const settledApproval = (approval: Approval): Approval =>
  approval.plan ? { ...approval, plan: redactPlan(approval.plan) } : approval;

/** The HTTP actions routes' refusal without an owner login, word for word. */
export const NO_OWNER = 'Set an owner password before using actions';

/** True when an owner password is configured and readable. Anything else (unset, unreadable, malformed) is false. */
function hasOwnerLogin(config: Config) {
  try {
    return readPasswordHash(config) !== undefined;
  } catch {
    return false;
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : 'Step failed');
const noGuest: GuestExec = {
  available: async () => false,
  run: () => Promise.reject(new Error('Proxmox is not configured')),
};

export class ActionEngine {
  private readonly demo: boolean;
  private readonly store: ActionStore;
  private readonly proxmox: ProxmoxWriter;
  private readonly guest: GuestExec;
  private readonly ssh: HostExec;
  /** The SSH executor planning and reconciliation probe through: read-only, and capped. */
  private readonly probes: HostExec;
  private readonly ownerLogin: boolean;
  private readonly runbooks: RunbookImpl[];
  private readonly now: () => Date;
  private readonly demoStepMs: number;
  private readonly drainMs: number;
  private readonly reconcileTries: number;
  private readonly reconcileMs: number;
  private readonly plans = new Map<string, Planned>();
  /** Approval id → the plan it will run once approved. */
  private readonly waiting = new Map<string, Planned>();
  private readonly active = new Map<string, Active>();
  /** Hosts a run (or the sweep) is working on. Checked and taken synchronously, so locking is atomic. */
  private readonly busy = new Set<string>();
  /** Runs whose hosts stay locked after an unknown outcome → those hosts. Only the owner's release clears them. */
  private readonly held = new Map<string, string[]>();
  /** Run id → every host it locked, until they are unlocked. */
  private readonly locks = new Map<string, string[]>();
  /** Reconciliations in progress (tests and shutdown wait for them). */
  private readonly reconciling = new Set<Promise<boolean>>();
  private readonly demoApprovals = new Map<DemoSet, Approval[]>();
  private readonly audit: LogLine[] = [];
  private readonly sweepTimer?: ReturnType<typeof setInterval>;
  private readonly passive: boolean;
  private readonly preApproved: (plan: ActionPlan) => boolean;
  private sweeping?: Promise<number>;
  private lastSweep = Number.NEGATIVE_INFINITY;
  private lastPing = 0;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly config: Config,
    private readonly deps: EngineDeps,
    options: EngineOptions = {},
  ) {
    this.demo = config.mode === 'demo';
    this.store = new ActionStore(deps.dataDir, this.demo || deps.memory);
    this.now = options.now ?? (() => new Date());
    this.demoStepMs = options.demoStepMs ?? 1500;
    this.drainMs = options.drainMs ?? DRAIN_MS;
    this.reconcileTries = options.reconcileTries ?? RECONCILE_TRIES;
    this.reconcileMs = options.reconcileMs ?? RECONCILE_MS;
    this.runbooks = options.runbooks ?? allRunbooks;
    const pve = config.collectors.proxmox;
    this.proxmox =
      options.proxmox ?? (pve.enabled ? createProxmoxWriter(pve) : refusingWriter('Proxmox is not configured'));
    this.guest = options.guest ?? (pve.enabled ? createGuestExec(pve) : noGuest);
    this.ssh = options.ssh ?? createSshExec();
    this.probes = readOnlyExec(limitProbes(this.ssh, options.probeLimits));
    this.ownerLogin = options.ownerLogin ?? hasOwnerLogin(config);
    this.passive = options.passive ?? false;
    this.preApproved = options.preApproved ?? (() => false);
    if (this.passive) return;
    // A run cut off on an SSH host may have left a command or a daemon's job going there: recovery holds it like a
    // lost connection. A restart doesn't make an unknown outcome known either: held hosts stay locked until released.
    for (const run of this.store.recover(this.iso())) this.hold(run.id, [run.hostId]);
    if (!this.demo && config.actions.enabled) {
      this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
      this.sweepTimer.unref?.();
    }
  }

  /* ------------------------------------------------------------- reads */

  view(): ActionsView {
    this.expireApprovals();
    if (this.demo) {
      const fixture = demoActions(this.deps.demoSet());
      return { ...fixture, runs: [...this.recentRuns(), ...fixture.runs] };
    }
    const ctx = this.describeContext();
    return {
      runbooks: this.runbooks.flatMap((impl) => {
        try {
          return [impl.describe(ctx)];
        } catch {
          return [];
        }
      }),
      pending: this.deps.details().flatMap((host) => host.pending ?? []),
      runs: this.recentRuns(),
      enabled: this.config.actions.enabled,
    };
  }

  get(runId: string): ActionRun | undefined {
    const active = this.active.get(runId)?.run;
    return active ? structuredClone(active) : this.store.run(runId);
  }

  /** The newest approvals, then any older one still pending: the owner must always be able to decide it. */
  approvals(): Approval[] {
    this.expireApprovals();
    const recent = this.store.approvals();
    const ids = new Set(recent.map((approval) => approval.id));
    const stored = [...recent, ...this.store.pendingApprovals().filter((approval) => !ids.has(approval.id))];
    return this.demo ? [...stored, ...this.fixtureApprovals()] : stored;
  }

  /** One line per state change ("Grow disk on devbox: approved by owner"), newest last. */
  auditLines(): LogLine[] {
    return [...this.audit];
  }

  /* -------------------------------------------------------------- plan */

  /** Plans are the assistant's unless the owner's own route says otherwise. */
  async plan(input: PlanInput, createdBy: Planned['createdBy'] = 'assistant'): Promise<ActionPlan> {
    this.prunePlans();
    const expiresAt = new Date(this.now().getTime() + this.config.actions.plan_ttl * 1000).toISOString();
    const planned = this.demo ? this.demoPlanned(input) : await this.livePlan(input);
    const bound = planned.bound?.bound;
    const plan: ActionPlan = {
      ...planned.plan,
      id: randomUUID(),
      runbookId: input.runbookId,
      hostId: input.hostId,
      // The runbook's cleaned params. Not redacted: the preview shows exactly what will run.
      params: planned.plan.params,
      steps: planned.steps.map(({ label, where, command, irreversible }) => ({
        label,
        where,
        ...(command ? { command } : {}),
        ...(irreversible ? { irreversible } : {}),
      })),
      // Where SSH steps will connect, so the owner approves the machine too.
      ...(bound ? { dryRun: [{ label: describeDestination(bound) }, ...(planned.plan.dryRun ?? [])] } : {}),
      expiresAt,
    };
    this.plans.set(plan.id, { ...planned, plan, createdBy, hosts: [...new Set([input.hostId, ...planned.hosts])] });
    return plan;
  }

  private async livePlan(input: PlanInput): Promise<Omit<Planned, 'createdBy'>> {
    const impl = this.runbooks.find((r) => r.id === input.runbookId);
    if (!impl) throw new ActionError('Unknown runbook', 404);
    // Planning on an SSH host logs in and runs probes there (`sudo -n` ones too). Without an owner login, loopback
    // MCP needs no token: refuse, as the HTTP actions routes do. First, before anything else is looked at.
    if (!this.ownerLogin && this.sshTarget(input.hostId)) throw new ActionError(NO_OWNER, 403);
    const unavailable = impl.describe(this.describeContext()).unavailable;
    if (unavailable) throw new ActionError(unavailable, 409);
    // An SSH host: bind the plan to where its alias resolves now (address, port, user and known host keys). Every
    // step and probe gets that bound target, and checks it again before connecting.
    const bound = await this.bindSsh(input.hostId);
    // Planning is read-only: the writer refuses every change and SSH runs read-only probes only.
    const ctx = this.probeContext(() => {}, bound);
    try {
      const result = await impl.plan(ctx, input.hostId, input.params);
      return {
        plan: { ...result.plan, id: '', expiresAt: '' },
        steps: result.steps,
        result: result.result,
        hosts: result.hosts ?? [],
        bound,
      };
    } catch (error) {
      if (error instanceof ActionError) throw error;
      throw new ActionError(message(error), 400);
    }
  }

  /** The SSH target for `hostId`, bound to where it resolves now. Undefined for hosts that aren't SSH hosts. */
  private async bindSsh(hostId: string): Promise<SshTarget | undefined> {
    const target = this.sshTarget(hostId);
    if (!target) return;
    try {
      return { ...target, bound: await this.ssh.resolve(target) };
    } catch (error) {
      // Only our own short messages: a spawn error could carry paths.
      const known = message(error) === NO_HOST_KEY;
      throw new ActionError(known ? NO_HOST_KEY : 'Cannot resolve the SSH host', 409);
    }
  }

  /**
   * Before an SSH plan runs or is approved: it must still resolve where it was planned. Else the plan is dropped and
   * the owner plans again. Each command checks again before it connects, too.
   */
  private async mustResolveAsPlanned(planned: Planned) {
    const target = planned.bound;
    if (!target?.bound) return;
    const now = await this.ssh.resolve(target).catch(() => undefined);
    if (!now || !sameDestination(now, target.bound)) {
      throw new ActionError('SSH host changed since the plan: plan again', 409);
    }
  }

  private demoPlanned(input: PlanInput): Omit<Planned, 'createdBy'> {
    const plan = demoPlan(input.runbookId, input.hostId, this.deps.demoSet(), input.params);
    let startedAt: string | undefined;
    const steps = plan.steps.map(
      (step): ExecStep => ({
        ...step,
        run: async (ctx) => {
          startedAt ??= this.iso();
          await sleep(this.demoStepMs, ctx.signal);
          ctx.log(`${step.label}: simulated`);
        },
      }),
    );
    // Only a finished (done) run asks for its result: that is when a demo cloud sync flips the switch.
    const result = async () =>
      (plan.runbookId === 'cloud-backup' && this.deps.demoCloud?.(plan, startedAt ?? this.iso(), this.iso())) ||
      (plan.runbookId === 'power-schedule' && this.deps.demoSchedule?.(plan)) ||
      'Simulated · nothing changed';
    return { plan, steps, result, hosts: [] };
  }

  /* --------------------------------------------------------------- run */

  /** Owner runs start at once; assistant/schedule runs wait as an Approval (status awaiting-approval). */
  async run(planId: string, requestedBy: ActionRun['requestedBy'] = 'owner', client?: string): Promise<ActionRun> {
    this.mustAct();
    this.mustBeEnabled();
    const planned = this.plans.get(planId);
    if (!planned) throw new ActionError('Plan not found', 404);
    const { plan } = planned;
    if (Date.parse(plan.expiresAt) <= this.now().getTime()) {
      this.plans.delete(planId);
      throw new ActionError('Plan expired: make a new one', 409);
    }
    if (requestedBy === 'owner' && planned.createdBy !== 'owner') {
      throw new ActionError('The assistant made this plan: approve its request instead', 403);
    }
    if (plan.blockers?.length) throw new ActionError(plan.blockers[0] ?? 'Plan is blocked', 409);
    try {
      await this.mustResolveAsPlanned(planned);
    } catch (error) {
      this.plans.delete(planId);
      throw error;
    }
    // Checked again after the await: the plan may have been run (or expired) meanwhile. A plan runs once.
    if (this.plans.get(planId) !== planned) throw new ActionError('Plan not found', 404);
    // The owner's own click, or a schedule the owner approved in advance, starts now; anything else waits.
    const startNow = requestedBy === 'owner' || (requestedBy === 'schedule' && this.preApproved(plan));
    if (startNow) this.mustBeFree(planned.hosts);
    // A plan runs (or is requested) once.
    this.plans.delete(planId);
    const run: ActionRun = {
      id: randomUUID(),
      planId,
      runbookId: plan.runbookId,
      hostId: plan.hostId,
      status: startNow ? 'running' : 'awaiting-approval',
      requestedBy,
      client: requestedBy === 'assistant' ? client : undefined,
      createdAt: this.iso(),
      // Recorded now: after a restart, recovery holds an interrupted SSH run whatever the config says by then.
      ...(planned.steps.some((step) => step.where === 'host') ? { via: 'ssh' as const } : {}),
      steps: plan.steps.map((step) => ({ label: step.label, state: 'pending' })),
      progress: 0,
    };
    if (startNow) {
      this.start(run, planned, planned.hosts, requestedBy === 'owner' ? 'started by owner' : 'started by schedule');
      return structuredClone(run);
    }
    const approval: Approval = {
      id: randomUUID(),
      kind: 'action',
      status: 'pending',
      requestedBy: { by: requestedBy, client: run.client, at: run.createdAt },
      plan,
      runId: run.id,
      expiresAt: plan.expiresAt,
    };
    this.waiting.set(approval.id, planned);
    this.store.saveApproval(approval);
    this.change(run, `requested by ${run.client ?? requestedBy}, awaiting approval`);
    return run;
  }

  async decide(approvalId: string, decision: 'approve' | 'deny'): Promise<Approval> {
    this.mustAct();
    this.expireApprovals();
    const fixture = this.demo ? this.fixtureApprovals().find((a) => a.id === approvalId) : undefined;
    const approval = fixture ?? this.store.approval(approvalId);
    if (!approval) throw new ActionError('Approval not found', 404);
    if (approval.status !== 'pending') throw new ActionError(`Approval already ${approval.status}`, 409);
    const planned = this.waiting.get(approvalId);
    const run = approval.runId ? this.store.run(approval.runId) : undefined;
    if (decision === 'approve' && approval.kind === 'action') {
      if (!planned || !run) throw new ActionError('Plan expired: ask again', 409);
      this.mustBeEnabled();
      await this.mustResolveAsPlanned(planned);
      // Checked again after the await: decided meanwhile, or no longer pending.
      if (this.waiting.get(approvalId) !== planned || this.store.approval(approvalId)?.status !== 'pending') {
        throw new ActionError('Approval already decided', 409);
      }
      this.mustBeFree(planned.hosts);
    }
    const decided: Approval = {
      ...approval,
      status: decision === 'approve' ? 'approved' : 'denied',
      decidedAt: this.iso(),
    };
    if (fixture) {
      Object.assign(fixture, decided);
      this.ping(true);
      return decided;
    }
    this.waiting.delete(approvalId);
    this.store.saveApproval(settledApproval(decided));
    if (run && planned && decision === 'approve') {
      this.start({ ...run, status: 'running' }, planned, planned.hosts, 'approved by owner');
    } else if (run) {
      this.change({ ...run, status: 'denied', finishedAt: this.iso(), result: 'Denied by owner' }, 'denied by owner');
    } else {
      this.ping(true);
    }
    return decided;
  }

  async cancel(runId: string): Promise<ActionRun> {
    this.mustAct();
    const active = this.active.get(runId);
    if (active) {
      if (!active.controller.signal.aborted) {
        active.controller.abort();
        this.log(active.run, 'cancel requested by owner');
      }
      return structuredClone(active.run);
    }
    const run = this.store.run(runId);
    if (!run) throw new ActionError('Run not found', 404);
    if (run.status !== 'awaiting-approval') throw new ActionError('Run is not running', 409);
    const approval = this.store.pendingApprovals().find((a) => a.runId === runId);
    if (approval) {
      this.waiting.delete(approval.id);
      this.store.saveApproval(settledApproval({ ...approval, status: 'denied', decidedAt: this.iso() }));
    }
    const cancelled: ActionRun = { ...run, status: 'cancelled', finishedAt: this.iso(), result: 'Cancelled by owner' };
    this.change(cancelled, 'cancelled by owner');
    return cancelled;
  }

  /** Roll a finished run back to the `kw-` snapshot it took, while the rollback window is open. */
  async rollback(runId: string): Promise<ActionRun> {
    this.mustAct();
    this.mustBeEnabled();
    const run = this.get(runId);
    if (!run) throw new ActionError('Run not found', 404);
    const snapshot = run.rollback?.snapshot;
    if (run.status !== 'done' || !run.rollback?.available || !snapshot) {
      throw new ActionError('No snapshot to roll back to', 409);
    }
    if (run.rollback.until && Date.parse(run.rollback.until) <= this.now().getTime()) {
      throw new ActionError('Rollback window has passed', 409);
    }
    const target = this.target(run.hostId);
    if (!target) throw new ActionError('Host not found', 409);
    this.mustBeFree([run.hostId]);
    const step: ExecStep = {
      label: 'Roll back to snapshot',
      where: 'hypervisor',
      run: async (ctx) => {
        // A disk-only rollback leaves the guest stopped: bring it back if Proxmox says it is running right now.
        const wasRunning = await ctx.proxmox.isRunning(target);
        await rollbackTo(ctx.proxmox, target, snapshot, wasRunning);
        ctx.log(wasRunning ? `Rolled back to ${snapshot} and started` : `Rolled back to ${snapshot}`);
      },
    };
    const next: ActionRun = {
      ...run,
      status: 'running',
      finishedAt: undefined,
      rollback: { ...run.rollback, available: false },
      steps: [...run.steps, { label: step.label, state: 'pending' }],
    };
    this.start(next, { steps: [step] }, [run.hostId], 'rollback started by owner', {
      from: run.steps.length,
      rollback: true,
    });
    return structuredClone(next);
  }

  /**
   * The owner checked a host held after an unknown outcome and lets actions run on it again. Only the owner (the API),
   * never MCP: the assistant can't vouch for a host's state.
   */
  async release(runId: string): Promise<ActionRun> {
    this.mustAct();
    const run = this.get(runId);
    if (!run) throw new ActionError('Run not found', 404);
    const hosts = this.held.get(runId);
    if (!hosts) {
      throw new ActionError(run.held === 'checking' ? 'Still checking the host' : 'Nothing is held for this run', 409);
    }
    const released: ActionRun = { ...run, held: undefined, result: 'State unknown · released by owner' };
    // Save the decision first: if it can't be saved, the hosts stay locked (and stay held after a restart).
    this.store.saveRun(released);
    this.held.delete(runId);
    this.locks.delete(runId);
    for (const host of hosts) this.busy.delete(host);
    this.log(released, 'host released by owner');
    this.ping(true);
    return structuredClone(released);
  }

  /** Delete expired `kw-` snapshots (three days, or the rollback window). Runs at most hourly. */
  sweep(): Promise<number> {
    const now = this.now().getTime();
    const off = this.passive || this.demo || !this.config.actions.enabled || this.closing || this.sweeping;
    if (off || now - this.lastSweep < SWEEP_MS) return Promise.resolve(0);
    this.lastSweep = now;
    // Tracked so shutdown waits for it before closing the database.
    this.sweeping = this.sweepNow(now)
      .catch(() => 0)
      .finally(() => {
        this.sweeping = undefined;
      });
    return this.sweeping;
  }

  private async sweepNow(now: number) {
    let deleted = 0;
    for (const row of this.store.expiredSnapshots(new Date(now).toISOString())) {
      const target = this.target(row.hostId);
      if (!target || this.closing || this.busy.has(row.hostId)) continue;
      this.busy.add(row.hostId);
      try {
        const task = await this.proxmox.deleteSnapshot(target, row.name);
        const result = await this.proxmox.waitTask(target.node, task, TASK_TIMEOUT_MS);
        if (!result.ok) continue;
        this.store.removeSnapshot(row.hostId, row.name);
        this.addAudit(row.hostId, `Snapshot ${row.name} on ${this.hostName(row.hostId)}: deleted after 3 days`);
        deleted++;
      } catch {
        // Try again next sweep.
      } finally {
        this.busy.delete(row.hostId);
      }
    }
    if (deleted) this.ping(true);
    return deleted;
  }

  /** Resolves when every running action has finished and every reconciliation has decided (tests, shutdown). */
  async idle() {
    while (this.active.size || this.reconciling.size) {
      await Promise.all([...[...this.active.values()].map((a) => a.done), ...this.reconciling]);
    }
  }

  /**
   * Stop accepting runs and sweeps, cancel running ones and wait (bounded) for their undo and any sweep in flight
   * before closing the database.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (this.sweepTimer) clearInterval(this.sweepTimer);
      for (const active of this.active.values()) active.controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = Promise.all([this.idle(), this.sweeping]);
      await Promise.race([drained, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.drainMs)))]);
      clearTimeout(timer);
      this.closed = true;
      this.store.close();
    })();
    return this.closing;
  }

  /* ---------------------------------------------------------- execution */

  /** Callers check `mustBeFree(hosts)` first, with no await in between, so taking the locks here is atomic. */
  private start(
    run: ActionRun,
    planned: Pick<Planned, 'steps' | 'result'>,
    hosts: string[],
    why: string,
    options: { from?: number; rollback?: boolean } = {},
  ) {
    for (const host of hosts) this.busy.add(host);
    this.locks.set(run.id, hosts);
    const release = () => {
      this.locks.delete(run.id);
      for (const host of hosts) this.busy.delete(host);
    };
    const controller = new AbortController();
    const active: Active = { run, controller, done: Promise.resolve() };
    this.active.set(run.id, active);
    run.startedAt ??= this.iso();
    try {
      this.change(run, why);
    } catch (error) {
      // Nothing ran: give the hosts back.
      this.active.delete(run.id);
      release();
      throw error;
    }
    const holds: Holds = [];
    active.done = this.execute(run, planned, controller.signal, holds, options)
      .catch(() => {
        run.status = 'failed';
        run.finishedAt = this.iso();
      })
      .finally(() => {
        try {
          this.active.delete(run.id);
          if (!this.closed) this.change(run);
        } catch {
          // The final save failed; the hosts are still released below.
        } finally {
          // A command in an unknown state keeps its hosts locked until it has really finished (and, over SSH, until
          // probes prove the host settled; else until the owner releases them).
          if (holds.length) void Promise.allSettled(holds.map((hold) => hold())).then(release);
          else release();
        }
      });
  }

  private async execute(
    run: ActionRun,
    planned: Pick<Planned, 'steps' | 'result'>,
    signal: AbortSignal,
    holds: Holds,
    { from = 0, rollback = false }: { from?: number; rollback?: boolean },
  ) {
    let current: RunStep | undefined;
    const log = (line: string) => {
      if (!current) return;
      current.output = [...(current.output ?? []), ...redact(line).split('\n')].slice(-OUTPUT_LINES);
      this.ping();
    };
    const ctx = this.context(signal, log, this.recording(run));
    const finished: ExecStep[] = [];
    let failure: number | undefined;
    let unknown: { step: ExecStep; error: UnknownStateError } | undefined;
    for (const [index, step] of planned.steps.entries()) {
      if (signal.aborted) break;
      current = run.steps[from + index];
      if (!current) break;
      current.state = 'running';
      current.startedAt = this.iso();
      this.change(run);
      try {
        await step.run(ctx);
        current.state = 'done';
        finished.push(step);
      } catch (error) {
        current.state = 'failed';
        failure = index + 1;
        if (error instanceof UnknownStateError) {
          unknown = { step, error };
          const settled = error.settled;
          holds.push(step.reconcile ? () => this.settle(run, step, settled) : () => settled);
        }
        log(signal.aborted && !holds.length ? 'Cancelled' : message(error));
      }
      current.finishedAt = this.iso();
      run.progress = (index + 1) / planned.steps.length;
      if (failure !== undefined) break;
      this.change(run);
    }
    for (const step of run.steps) if (step.state === 'pending') step.state = 'skipped';

    if (failure === undefined && finished.length === planned.steps.length) {
      run.status = rollback ? 'rolled-back' : 'done';
      run.progress = 1;
      run.result = rollback
        ? `Rolled back to ${run.rollback?.snapshot ?? 'snapshot'}`
        : await planned.result?.(ctx).catch(() => undefined);
      const snapshot = run.rollback?.snapshot;
      if (!rollback && snapshot) {
        const until = new Date(this.now().getTime() + SNAPSHOT_KEEP_MS).toISOString();
        run.rollback = { available: true, snapshot, until };
        // The sweep keeps the snapshot as long as it is offered for rollback.
        this.store.setSnapshotExpiry(run.hostId, snapshot, until);
      }
    } else if (holds.length) {
      // Undoing on top of a command that may still be running would make things worse: stop and tell the owner.
      run.status = 'failed';
      if (unknown?.step.reconcile) {
        run.held = 'checking';
        run.result = 'State unknown: checking the host';
      } else {
        run.result =
          unknown?.step.where === 'host' ? 'State unknown: check the host' : 'State unknown: check the guest';
      }
    } else {
      const undo = await this.undo(finished, signal.aborted ? undefined : current, run, holds);
      const cancelled = signal.aborted;
      const failed = failure === undefined ? undefined : planned.steps[failure - 1];
      // Steps that say what they do let the result tell what is left on the host when nothing was undone.
      const changed = undo === 'none' && finished.some((step) => step.effect === 'change');
      run.status = undo === 'failed' ? 'failed' : cancelled ? 'cancelled' : undo === 'done' ? 'rolled-back' : 'failed';
      run.result =
        undo === 'failed'
          ? 'Undo failed: check the guest'
          : cancelled && changed
            ? 'Cancelled after a change was made'
            : cancelled
              ? 'Cancelled by owner'
              : undo === 'done'
                ? 'Rolled back after a failure'
                : changed && failed?.effect === 'check'
                  ? 'Applied, but the check failed'
                  : changed
                    ? `Partly applied: failed at step ${failure ?? finished.length + 1}`
                    : `Failed at step ${failure ?? finished.length + 1}`;
      if (run.rollback && undo === 'done') run.rollback = { ...run.rollback, available: false };
    }
    run.finishedAt = this.iso();
    this.log(run, this.describeStatus(run));
  }

  /** Undo finished steps in reverse. `none` when nothing had an undo. */
  private async undo(finished: ExecStep[], step: RunStep | undefined, run: ActionRun, holds: Holds) {
    const undoable = finished.filter((s) => s.undo).reverse();
    if (!undoable.length) return 'none' as const;
    const output = step ?? run.steps.findLast((s) => s.state === 'done' || s.state === 'failed');
    const log = (line: string) => {
      if (output) output.output = [...(output.output ?? []), redact(line)].slice(-OUTPUT_LINES);
    };
    // Undo must finish even when the run was cancelled.
    const ctx = this.context(new AbortController().signal, log, this.proxmox);
    for (const s of undoable) {
      try {
        log(`Undo: ${s.label}`);
        await s.undo?.(ctx);
      } catch (error) {
        if (error instanceof UnknownStateError) {
          const settled = error.settled;
          holds.push(() => settled);
        }
        log(`Undo failed: ${message(error)}`);
        return 'failed' as const;
      }
    }
    return 'done' as const;
  }

  /**
   * After a step ended in an unknown state: wait until its command must have exited, then probe (read-only) whether
   * the host settled. Resolves once it did; otherwise the hosts stay held and only `release` frees them.
   */
  private async settle(run: ActionRun, step: ExecStep, settled: Promise<void>) {
    const check = settled.then(() => this.reconcile(run, step));
    this.reconciling.add(check);
    const ok = await check.catch(() => false).finally(() => this.reconciling.delete(check));
    // Never resolves: release() unlocks the hosts directly.
    if (!ok) await new Promise<never>(() => {});
  }

  private async reconcile(run: ActionRun, step: ExecStep): Promise<boolean> {
    const output = run.steps.findLast((s) => s.state === 'failed');
    const ctx = this.probeContext((line) => {
      if (output) output.output = [...(output.output ?? []), redact(line)].slice(-OUTPUT_LINES);
    });
    let note = 'cannot check the host';
    for (let attempt = 0; attempt < this.reconcileTries && !this.closing; attempt++) {
      if (attempt) await sleep(this.reconcileMs);
      const found = await step.reconcile?.(ctx).catch(() => undefined);
      if (found) note = found.note;
      if (found?.settled) {
        // The hosts unlock only once the decision is on disk: else a restart would forget the host settled.
        const settled: ActionRun = { ...run, held: undefined, result: `State unknown, now ${note}` };
        if (!(await this.saveDecision(settled))) return false;
        Object.assign(run, settled);
        this.log(run, `host settled: ${note}`);
        this.ping(true);
        return true;
      }
    }
    // Couldn't prove it: the owner checks the host and releases it. Saved first, so release is offered only once the
    // database says so too. Until then the hosts stay locked by the run itself.
    const awaiting: ActionRun = { ...run, held: 'awaiting-release', result: `State unknown: ${note}` };
    if (!(await this.saveDecision(awaiting))) return false;
    this.hold(run.id, this.locks.get(run.id) ?? [run.hostId]);
    Object.assign(run, awaiting);
    this.log(run, 'host held until the owner releases it');
    this.ping(true);
    return false;
  }

  /**
   * Save what reconciling decided, trying again until it sticks. False if Keepwatch stops first: the database still
   * says `checking`, which the next start turns into a hold for the owner.
   */
  private async saveDecision(run: ActionRun): Promise<boolean> {
    for (;;) {
      // A closed store drops writes without an error: that is not a saved decision.
      if (this.closed) return false;
      try {
        this.store.saveRun(run);
        return true;
      } catch {
        if (this.closing) return false;
        await sleep(this.reconcileMs);
      }
    }
  }

  /** Keep these hosts locked for this run until the owner releases them. */
  private hold(runId: string, hosts: string[]) {
    const unique = [...new Set(hosts)];
    this.held.set(runId, unique);
    for (const host of unique) this.busy.add(host);
  }

  /**
   * Records the `kw-` snapshots a run takes, once their Proxmox task finished OK, so it can roll back and the sweep can
   * delete them later. The manual `snapshot` runbook's snapshots are the owner's: rollback yes, sweep never.
   */
  private recording(run: ActionRun): ProxmoxWriter {
    const base = this.proxmox;
    const taking = new Map<string, { hostId: string; name: string }>();
    return {
      isRunning: (t) => base.isRunning(t),
      start: (t) => base.start(t),
      shutdown: (t, seconds) => base.shutdown(t, seconds),
      stop: (t) => base.stop(t),
      snapshot: async (t, name, description) => {
        const task = await base.snapshot(t, name, description);
        taking.set(task, { hostId: t.hostId, name });
        return task;
      },
      rollback: (t, name) => base.rollback(t, name),
      deleteSnapshot: (t, name) => base.deleteSnapshot(t, name),
      resizeDisk: (t, disk, size, expectBytes) => base.resizeDisk(t, disk, size, expectBytes),
      setConfig: (t, changes) => base.setConfig(t, changes),
      waitTask: async (node, task, ms) => {
        const result = await base.waitTask(node, task, ms);
        const snapshot = taking.get(task);
        if (snapshot && result.ok) {
          taking.delete(task);
          run.rollback = { available: false, snapshot: snapshot.name };
          if (run.runbookId !== 'snapshot') {
            const expiresAt = new Date(this.now().getTime() + SNAPSHOT_KEEP_MS).toISOString();
            this.store.addSnapshot({ ...snapshot, expiresAt });
          }
        }
        return result;
      },
    };
  }

  /* ------------------------------------------------------------ helpers */

  private context(
    signal: AbortSignal,
    log: (line: string) => void,
    proxmox: ProxmoxWriter,
    ssh: HostExec = this.ssh,
  ): ActionContext {
    return {
      proxmox,
      guest: this.guest,
      ssh,
      ...this.describeContext(),
      now: () => this.now(),
      signal,
      log,
    };
  }

  /**
   * Planning and reconciliation: every executor refuses changes; SSH runs read-only probes only. While planning, the
   * plan's SSH host is the bound one.
   */
  private probeContext(log: (line: string) => void, bound?: SshTarget): ActionContext {
    const ctx = this.context(
      new AbortController().signal,
      log,
      refusingWriter('Planning cannot change anything'),
      this.probes,
    );
    if (!bound) return ctx;
    return { ...ctx, sshTarget: (hostId) => (hostId === bound.hostId ? bound : this.sshTarget(hostId)) };
  }

  private describeContext(): DescribeContext {
    return {
      hosts: () => this.deps.details(),
      services: () => this.deps.services(),
      target: (hostId) => this.target(hostId),
      sshTarget: (hostId) => this.sshTarget(hostId),
    };
  }

  /** Only hosts listed in `actions.ssh.hosts` can be reached over SSH. */
  private sshTarget(hostId: string): SshTarget | undefined {
    const host = this.config.actions.ssh.hosts.find((h) => h.host_id === hostId);
    return host && sshTarget(this.config.actions.ssh, host, this.hostName(hostId));
  }

  /** `pve:qemu:<vmid>` / `pve:lxc:<vmid>` with parent `pve:node:<name>` → a Proxmox guest. */
  private target(hostId: string): GuestTarget | undefined {
    const match = /^pve:(qemu|lxc):(\d+)$/.exec(hostId);
    if (!match) return;
    const host = this.deps.details().find((h) => h.id === hostId);
    const node = /^pve:node:(.+)$/.exec(host?.parentId ?? '')?.[1];
    if (!host || !node) return;
    return { node, kind: match[1] === 'lxc' ? 'lxc' : 'qemu', vmid: Number(match[2]), hostId, name: host.name };
  }

  /** Only the server's engine acts; a passive one (stdio MCP) only reads and plans. */
  private mustAct() {
    if (this.passive) throw new ActionError('Actions run in the Keepwatch server', 409);
  }

  private mustBeEnabled() {
    if (!this.demo && !this.config.actions.enabled) {
      throw new ActionError('Actions are off: set actions.enabled in config', 403);
    }
  }

  private mustBeFree(hosts: string[]) {
    if (this.closing) throw new ActionError('Keepwatch is shutting down', 409);
    const held = [...this.held.values()].some((locked) => hosts.some((host) => locked.includes(host)));
    if (held) throw new ActionError('Host held after an unknown result: check it, then release it', 409);
    if (hosts.some((host) => this.busy.has(host))) {
      throw new ActionError('Another action is running on this host', 409);
    }
  }

  private expireApprovals() {
    // Expiring writes to the shared database: leave it to the server.
    if (this.passive) return;
    const now = this.now().getTime();
    for (const approval of this.store.pendingApprovals()) {
      if (Date.parse(approval.expiresAt) > now) continue;
      this.waiting.delete(approval.id);
      this.store.saveApproval(settledApproval({ ...approval, status: 'expired' }));
      const run = approval.runId ? this.store.run(approval.runId) : undefined;
      if (run?.status === 'awaiting-approval') {
        this.change({ ...run, status: 'cancelled', finishedAt: this.iso(), result: 'Approval expired' }, 'expired');
      }
    }
  }

  private prunePlans() {
    const now = this.now().getTime();
    for (const [id, { plan }] of this.plans) if (Date.parse(plan.expiresAt) <= now) this.plans.delete(id);
  }

  private fixtureApprovals(): Approval[] {
    const set = this.deps.demoSet();
    let list = this.demoApprovals.get(set);
    if (!list) {
      list = demoAssistant(set).approvals;
      this.demoApprovals.set(set, list);
    }
    return list;
  }

  /** Held runs first, however old (their hosts stay locked until the owner acts), then the newest. */
  private recentRuns(): ActionRun[] {
    const held = this.store.heldRuns();
    const ids = new Set(held.map((run) => run.id));
    const recent = this.store.runs(RECENT_RUNS).filter((run) => !ids.has(run.id));
    return [...held, ...recent].map((run) => this.get(run.id) ?? run);
  }

  /** Save, audit (when `what` is given) and tell the web. */
  private change(run: ActionRun, what?: string) {
    this.store.saveRun(run);
    if (what) this.log(run, what);
    this.ping(true);
  }

  /** One audit line for this run. */
  private log(run: ActionRun, what: string) {
    const level = run.status === 'failed' ? 'error' : run.status === 'rolled-back' ? 'warn' : 'info';
    this.addAudit(run.hostId, `${this.runbookName(run.runbookId)} on ${this.hostName(run.hostId)}: ${what}`, level);
  }

  private addAudit(hostId: string, text: string, level: LogLine['level'] = 'info') {
    const line: LogLine = { id: randomUUID(), time: this.iso(), hostId, source: 'keepwatch', level, message: text };
    this.audit.push(line);
    // After close the log store may be gone (an undo that outlived the drain).
    if (!this.closed) this.deps.audit?.(line);
    if (this.audit.length > AUDIT_LINES) this.audit.splice(0, this.audit.length - AUDIT_LINES);
  }

  private describeStatus(run: ActionRun) {
    return run.result ? `${run.status.replace('-', ' ')} · ${run.result}` : run.status.replace('-', ' ');
  }

  private runbookName(id: RunbookId) {
    const impl = this.runbooks.find((r) => r.id === id);
    try {
      if (impl) return impl.describe(this.describeContext()).name;
    } catch {
      // Fall through to the id.
    }
    return this.demo ? (demoActions(this.deps.demoSet()).runbooks.find((r) => r.id === id)?.name ?? id) : id;
  }

  private hostName(hostId: string) {
    return this.deps.details().find((h) => h.id === hostId)?.name ?? hostId;
  }

  /** Tell the web; log-line bursts are throttled to one event per 500 ms. */
  private ping(force = false) {
    if (this.closed) return;
    const now = Date.now();
    if (!force && now - this.lastPing < 500) return;
    this.lastPing = now;
    this.deps.changed();
  }

  private iso() {
    return this.now().toISOString();
  }
}
