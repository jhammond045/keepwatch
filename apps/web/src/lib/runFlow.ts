/**
 * Pure state logic for the runbook flow (pick → params → plan preview → run → result) and the small mappings the
 * Actions, Assistant and Agents pages share. No React here so it is easy to test.
 */
import type {
  ActionPlan,
  ActionRun,
  ActionsView,
  Approval,
  Runbook,
  RunbookParam,
  RunStatus,
  RunStep,
} from '@keepwatch/shared';
import type { IconName } from './format';

/* ------------------------------------------------------------------ icons */

const RUNBOOK_ICONS: Record<string, IconName> = {
  restart: 'refresh',
  disk: 'disk',
  broom: 'broom',
  'arrow-up': 'cloudUp',
  box: 'cube',
  terminal: 'term',
  moon: 'moon',
  play: 'play',
  stop: 'pause',
  camera: 'camera',
  cloud: 'cloud',
};

export function runbookIcon(icon: string): IconName {
  return RUNBOOK_ICONS[icon] ?? 'bolt';
}

export const WHERE_ICON: Record<ActionPlan['steps'][number]['where'], IconName> = {
  hypervisor: 'server',
  guest: 'cube',
  host: 'server',
  nas: 'nas',
  router: 'router',
  keepwatch: 'spark',
};

export const RISK_LABEL: Record<Runbook['risk'], string> = {
  none: 'No risk',
  low: 'Low',
  downtime: 'Downtime',
  data: 'Data',
};

export const RISK_TONE: Record<Runbook['risk'], 'ok' | 'sky' | 'warn' | 'crit'> = {
  none: 'ok',
  low: 'sky',
  downtime: 'warn',
  data: 'crit',
};

/** Chip tone, icon and 1–2 word label per run status. */
export const RUN_STATUS: Record<
  RunStatus,
  { tone: 'ok' | 'warn' | 'crit' | 'sky' | 'ai' | 'off'; icon: IconName; label: string }
> = {
  'awaiting-approval': { tone: 'ai', icon: 'hand', label: 'Needs you' },
  running: { tone: 'sky', icon: 'play', label: 'Running' },
  done: { tone: 'ok', icon: 'check', label: 'Done' },
  failed: { tone: 'crit', icon: 'x', label: 'Failed' },
  'rolled-back': { tone: 'warn', icon: 'refresh', label: 'Rolled back' },
  denied: { tone: 'off', icon: 'ban', label: 'Denied' },
  cancelled: { tone: 'off', icon: 'ban', label: 'Cancelled' },
};

/* ----------------------------------------------------------------- params */

export type ParamValue = string | number | string[];
export type ParamValues = Record<string, ParamValue>;

/** A select's choices on this host: its own when they differ per host, else the shared list. */
export function paramOptions(param: RunbookParam, hostId?: string) {
  return param.hostOptions ? (param.hostOptions[hostId ?? ''] ?? []) : param.options;
}

/** Starting values for a runbook's form: the param default, the first option, or empty. */
export function paramDefaults(runbook: Runbook, hostId?: string): ParamValues {
  const values: ParamValues = {};
  for (const p of runbook.params) {
    const first = paramOptions(p, hostId)?.[0];
    if (p.kind === 'hosts') values[p.key] = hostId ? [hostId] : [];
    else if (p.default !== undefined) values[p.key] = p.default;
    else if (p.kind === 'select' && first) values[p.key] = first.value;
    else values[p.key] = '';
  }
  return values;
}

/** Values that belong to one host (its services, its containers) start over when the host changes. */
export function forHost(runbook: Runbook, values: ParamValues, hostId: string): ParamValues {
  const fresh = paramDefaults(runbook, hostId);
  const next = { ...values };
  for (const p of runbook.params) if (p.hostOptions || p.kind === 'container') next[p.key] = fresh[p.key] ?? '';
  return next;
}

/** The server includes the primary host in the plan. It must be one of the current selections. */
export function planHost(runbook: Runbook, hostId: string, values: ParamValues): string | undefined {
  const multi = runbook.params.find((p) => p.kind === 'hosts');
  const ids = multi ? values[multi.key] : [hostId];
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !runbook.targets.includes(id))) return undefined;
  return ids[0];
}

/** First problem with the form, as a short line, or null when it can be planned. */
export function paramError(params: RunbookParam[], values: ParamValues): string | null {
  for (const p of params) {
    const v = values[p.key];
    const empty = v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (p.required) return `${p.label} needed`;
      continue;
    }
    if (p.kind === 'number' || p.kind === 'size') {
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) return `${p.label}: a number`;
      if (p.min !== undefined && n < p.min) return `${p.label}: at least ${p.min}${p.unit ? ` ${p.unit}` : ''}`;
      if (p.max !== undefined && n > p.max) return `${p.label}: at most ${p.max}${p.unit ? ` ${p.unit}` : ''}`;
    }
  }
  return null;
}

/** Form values → the body the server expects (numbers as numbers, blanks dropped). */
export function planParams(params: RunbookParam[], values: ParamValues): ParamValues {
  const out: ParamValues = {};
  for (const p of params) {
    const v = values[p.key];
    if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    out[p.key] = (p.kind === 'number' || p.kind === 'size') && typeof v === 'string' ? Number(v) : v;
  }
  return out;
}

/* ---------------------------------------------------------- plan + run */

/** Seconds until the plan expires (0 when expired or unreadable). */
export function secondsLeft(plan: Pick<ActionPlan, 'expiresAt'>, nowMs = Date.now()): number {
  const at = Date.parse(plan.expiresAt);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.floor((at - nowMs) / 1000));
}

export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Why the Run button is off, or null when the owner can approve this plan by clicking it. */
export function runBlockedReason(
  enabled: ActionsView['enabled'],
  plan: Pick<ActionPlan, 'expiresAt' | 'blockers'>,
  nowMs = Date.now(),
): string | null {
  if (!enabled) return 'Actions are off';
  if (plan.blockers && plan.blockers.length > 0) return plan.blockers[0] ?? 'Blocked';
  if (secondsLeft(plan, nowMs) <= 0) return 'Plan expired';
  return null;
}

export function isRunActive(run: Pick<ActionRun, 'status'> | undefined): boolean {
  return run?.status === 'running' || run?.status === 'awaiting-approval';
}

/** Polling cap for one run: 2 s × 450 = 15 min, then SSE alone keeps it fresh. */
export const RUN_POLL_MS = 2000;
export const RUN_POLL_MAX = 450;

export function runPollInterval(run: Pick<ActionRun, 'status'> | undefined, polls: number): number | false {
  if (!run || !isRunActive(run) || polls >= RUN_POLL_MAX) return false;
  return RUN_POLL_MS;
}

/** Index of the step running now (or the last one), for the live output line. */
export function currentStepIndex(steps: RunStep[]): number {
  const running = steps.findIndex((s) => s.state === 'running');
  if (running >= 0) return running;
  const failed = steps.findIndex((s) => s.state === 'failed');
  if (failed >= 0) return failed;
  const firstPending = steps.findIndex((s) => s.state === 'pending');
  return firstPending >= 0 ? Math.max(0, firstPending - 1) : Math.max(0, steps.length - 1);
}

/** The last output line of the current step, or the step label when there is no output yet. */
export function liveLine(run: Pick<ActionRun, 'steps'>): string {
  const step = run.steps[currentStepIndex(run.steps)];
  if (!step) return '';
  return step.output?.at(-1) ?? `${step.label} …`;
}

export function canRollBack(run: Pick<ActionRun, 'rollback' | 'status'>, nowMs = Date.now()): boolean {
  if (run.status !== 'done' || !run.rollback?.available) return false;
  if (!run.rollback.until) return true;
  const until = Date.parse(run.rollback.until);
  return Number.isNaN(until) || until > nowMs;
}

/** A plan with a step that can't be undone warns before it is approved, wherever it is reviewed. */
export function cantBeUndone(plan: Pick<ActionPlan, 'steps'>): boolean {
  return plan.steps.some((step) => step.irreversible);
}

/** Only once Keepwatch has stopped checking the host and handed it to the owner. */
export function canRelease(run: Pick<ActionRun, 'held'>): boolean {
  return run.held === 'awaiting-release';
}

/** A held run's chip and notice: what the host is waiting on. */
export function holdLabel(run: Pick<ActionRun, 'held'>): string | undefined {
  if (run.held === 'checking') return 'Checking host';
  if (run.held === 'awaiting-release') return 'Host held';
  return undefined;
}

/** Runbooks that fit one host (its own targets list), for the host detail Actions tab. */
export function runbooksForHost(runbooks: Runbook[], hostId: string): Runbook[] {
  return runbooks.filter((r) => r.targets.includes(hostId));
}

export function pendingApprovals(approvals: Approval[] | undefined): Approval[] {
  return (approvals ?? []).filter((a) => a.status === 'pending');
}

/* ----------------------------------------------------------- demo runs */

/** Seconds each simulated step takes in the browser demo. */
export const DEMO_STEP_MS = 1500;

/**
 * Browser-demo run progress, worked out from the time since it started (no timers to leak): each step takes
 * DEMO_STEP_MS, the command shown in the plan becomes the step's output line.
 */
export function simulateRun(run: ActionRun, plan: ActionPlan, startedMs: number, nowMs: number): ActionRun {
  if (run.status !== 'running') return run;
  const n = plan.steps.length || 1;
  const elapsed = Math.max(0, nowMs - startedMs);
  const done = Math.min(n, Math.floor(elapsed / DEMO_STEP_MS));
  const finished = done >= n;
  const iso = (ms: number) => new Date(ms).toISOString();
  const steps: RunStep[] = plan.steps.map((s, i) => ({
    label: s.label,
    state: i < done ? 'done' : i === done && !finished ? 'running' : 'pending',
    startedAt: i <= done ? iso(startedMs + i * DEMO_STEP_MS) : undefined,
    finishedAt: i < done ? iso(startedMs + (i + 1) * DEMO_STEP_MS) : undefined,
    output: i <= done ? [s.command ?? `${s.label.toLowerCase()} · ok`] : undefined,
  }));
  return {
    ...run,
    steps,
    status: finished ? 'done' : 'running',
    progress: finished ? 1 : Math.min(0.99, elapsed / (n * DEMO_STEP_MS) || 0),
    finishedAt: finished ? iso(startedMs + n * DEMO_STEP_MS) : undefined,
    result: finished ? 'Simulated · nothing changed' : undefined,
    rollback: plan.snapshot
      ? { available: finished, until: iso(startedMs + 3 * 86_400_000), snapshot: 'kw-demo' }
      : undefined,
  };
}
