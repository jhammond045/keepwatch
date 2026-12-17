/**
 * Keepwatch API contract, phases 3–4: actions (runbooks with approval), cloud backup, the assistant (MCP clients,
 * tools, calls, approvals) and agents (runs, bots, secrets as names and metadata only). Same conventions as types.ts.
 *
 * Safety model: nothing changes the lab without a plan the owner can read and an explicit approval. The owner's own
 * clicks approve their own plan; anything the assistant (MCP) or a schedule requests waits as an Approval.
 */
import type { PendingChange, Series, ServiceSummary } from './types';

/* -------------------------------------------------------------- runbooks */

/** Every runbook id, at runtime too: the HTTP API and MCP validate against this one list. */
export const RUNBOOK_IDS = [
  'apply-pending',
  'grow-disk',
  'free-space',
  'update-containers',
  'restart-container',
  'run-command',
  'restart-unit',
  'vacuum-journal',
  'power-schedule',
  'start-guest',
  'stop-guest',
  'snapshot',
  'cloud-backup',
] as const;

export type RunbookId = (typeof RUNBOOK_IDS)[number];

/**
 * Whether a service is a container `restart-container` may offer. Docker and Beszel report only containers; the agent
 * also reports listening daemons (`<host>:proc:<name>`), which are not. Demo services are all containers. The server
 * and the form's container picker both use this.
 */
export function isContainer(service: Pick<ServiceSummary, 'id' | 'source'>): boolean {
  if (service.source === 'agent') return !service.id.includes(':proc:');
  return service.source === 'docker' || service.source === 'beszel' || service.source === 'demo';
}

export interface RunbookParam {
  key: string;
  /** 1–3 words. */
  label: string;
  kind: 'number' | 'size' | 'select' | 'hosts' | 'container' | 'text' | 'time' | 'days';
  required?: boolean;
  default?: string | number;
  options?: { value: string; label: string }[];
  /** Choices that depend on the host: host id → options. The form shows only the picked host's. */
  hostOptions?: Record<string, { value: string; label: string }[]>;
  /** For size/number: unit shown next to the field ("GB"). */
  unit?: string;
  min?: number;
  max?: number;
}

export interface Runbook {
  id: RunbookId;
  name: string;
  /** Glyph key for the tile. */
  icon: string;
  /** ≤ 4 words: why Proxmox alone can't do it. */
  why: string;
  risk: 'none' | 'low' | 'downtime' | 'data';
  /** Hosts it can run on right now. */
  targets: string[];
  params: RunbookParam[];
  /** True when the runbook takes a snapshot first and can roll back. */
  snapshot: boolean;
  /** Set when disabled for this lab, with a short reason ("No guest agent"). */
  unavailable?: string;
}

export interface PlanStep {
  /** ≤ 6 words. */
  label: string;
  /** What will actually run (shown in the preview, mono). Never contains secrets. */
  command?: string;
  /** `host`: a plain Linux host over SSH (`actions.ssh`). */
  where: 'hypervisor' | 'guest' | 'host' | 'nas' | 'router' | 'keepwatch';
  /** Nothing can undo this step: the preview warns before approval. */
  irreversible?: boolean;
}

export interface ActionPlan {
  id: string;
  runbookId: RunbookId;
  hostId: string;
  params: Record<string, string | number | string[]>;
  steps: PlanStep[];
  /** Dry-run findings ("12 unused preview volumes · 28.4 GB"). */
  dryRun?: { label: string; count?: number; bytes?: number }[];
  risk: Runbook['risk'];
  /** Seconds, rough. */
  estimate?: number;
  snapshot: boolean;
  /** Plans expire so a stale preview can't be approved later. */
  expiresAt: string;
  /** Problems that block running ("Guest agent off"). */
  blockers?: string[];
}

export type RunStatus = 'awaiting-approval' | 'running' | 'done' | 'failed' | 'rolled-back' | 'denied' | 'cancelled';

export interface RunStep {
  label: string;
  state: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  startedAt?: string;
  finishedAt?: string;
  /** Last lines of output, trimmed. */
  output?: string[];
}

export interface ActionRun {
  id: string;
  planId: string;
  runbookId: RunbookId;
  hostId: string;
  status: RunStatus;
  requestedBy: 'owner' | 'assistant' | 'schedule';
  /** MCP client name when requestedBy = assistant. */
  client?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  steps: RunStep[];
  /** 0..1 */
  progress: number;
  /** ≤ 6 words ("41 GB freed", "750 → 1000 GB"). */
  result?: string;
  rollback?: { available: boolean; until?: string; snapshot?: string };
  /** How the run reaches its host, recorded when it is created: a restart recovers it by this, not by config. */
  via?: 'ssh';
  /**
   * A command's outcome is unknown, so the run's hosts stay locked. `checking`: Keepwatch is probing the host,
   * read-only, to see whether it settled. `awaiting-release`: it could not prove that; the owner checks the host, then
   * releases it (`POST /api/actions/runs/:id/release`).
   */
  held?: RunHold;
}

export type RunHold = 'checking' | 'awaiting-release';

export interface ActionsView {
  runbooks: Runbook[];
  pending: PendingChange[];
  /** Held runs first, however old, then the newest. */
  runs: ActionRun[];
  /** Whether this Keepwatch is allowed to change anything at all (config `actions.enabled`). */
  enabled: boolean;
  /** Power schedules (owner-approved stop/start times). */
  schedules?: PowerSchedule[];
}

/* ------------------------------------------------------- power schedules */

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

export interface ScheduleRun {
  action: 'off' | 'on';
  /** The slot it was for (ISO). */
  slot: string;
  at: string;
  status: 'running' | 'done' | 'skipped' | 'failed';
  /** ≤ 6 words ("Already off", "Missed: …"). */
  note?: string;
  runId?: string;
}

/** Stop a guest at `off` and start it at `on` (lab time "HH:MM") on `days`. */
export interface PowerSchedule {
  id: string;
  hostId: string;
  off: string;
  on: string;
  days: Weekday[];
  /** False while paused. */
  active: boolean;
  createdAt: string;
  /** Next stop and start (ISO), only while active. */
  nextOff?: string;
  nextOn?: string;
  lastRun?: ScheduleRun;
}

/* ----------------------------------------------------------- approvals */

export interface Approval {
  id: string;
  kind: 'action' | 'mcp-tool';
  status: 'pending' | 'approved' | 'denied' | 'expired';
  requestedBy: { by: 'assistant' | 'schedule'; client?: string; at: string };
  /** For MCP tools: tool name + short args summary. */
  tool?: string;
  args?: string;
  /** For actions: the plan to run once approved. */
  plan?: ActionPlan;
  runId?: string;
  decidedAt?: string;
  expiresAt: string;
}

/* ------------------------------------------------------------ assistant */

export interface McpClient {
  name: string;
  transport: 'stdio' | 'http';
  connectedSince?: string;
  lastCallAt?: string;
  calls24h: number;
}

export interface McpTool {
  name: string;
  mode: 'read' | 'write';
  enabled: boolean;
  /** Write tools always need approval; read tools never do. */
  needsApproval: boolean;
  calls24h: number;
}

export interface McpCall {
  id: string;
  at: string;
  client: string;
  tool: string;
  /** Short, redacted summary of the arguments. */
  args: string;
  durationMs?: number;
  result: 'ok' | 'error' | 'denied' | 'waiting';
}

export interface AssistantNote {
  id: string;
  at: string;
  /** ≤ 12 words. */
  text: string;
  basedOn: string[];
  client?: string;
}

export interface AssistantView {
  notes: AssistantNote[];
  clients: McpClient[];
  tools: McpTool[];
  calls: McpCall[];
  approvals: Approval[];
}

/* --------------------------------------------------------------- agents */

export interface AgentRun {
  id: string;
  agent: string;
  model?: string;
  trigger: 'manual' | 'delegated' | 'schedule' | 'webhook';
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  durationSeconds?: number;
  toolCalls?: number;
  /** Repo or project it worked in, when known. */
  project?: string;
}

export interface Bot {
  name: string;
  /** Human schedule ("daily 20:00"). */
  every: string;
  last: 'ok' | 'failed' | 'never';
  next?: string;
}

/** A secret's NAME and metadata. Keepwatch never reads, stores or returns secret values. */
export interface SecretMeta {
  name: string;
  store: 'env file' | 'keychain' | 'file' | 'vault' | 'other';
  scope?: string;
  usedBy: string[];
  lastUsed?: string;
  ageDays?: number;
  flags: ('old' | 'unused' | 'wide')[];
}

export interface AgentsView {
  /** False when the agents collector is switched off in config. */
  enabled?: boolean;
  runs: AgentRun[];
  /** Runs started per hour over the last 24 h. */
  activity: Series;
  bots: Bot[];
  secrets: SecretMeta[];
}

/* ------------------------------------------------------------------ api */

export interface ActionRoutes {
  'GET /api/actions': ActionsView;
  /** Body: { runbookId, hostId, params }. Builds a plan (incl. dry run); changes nothing. */
  'POST /api/actions/plan': ActionPlan;
  /** Body: { planId }. The owner approves their own plan by calling this. */
  'POST /api/actions/run': ActionRun;
  'GET /api/actions/runs/:id': ActionRun;
  'POST /api/actions/runs/:id/rollback': ActionRun;
  'POST /api/actions/runs/:id/cancel': ActionRun;
  'POST /api/actions/runs/:id/release': ActionRun;
  'GET /api/approvals': Approval[];
  /** Body: { decision: 'approve' | 'deny' }. */
  'POST /api/approvals/:id': Approval;
  'GET /api/assistant': AssistantView;
  /** Body: { enabled }. */
  'PATCH /api/assistant/tools/:name': McpTool;
  'GET /api/agents': AgentsView;
  'GET /api/schedules': PowerSchedule[];
  /** Body: { hostId, off, on, days }. Plans `power-schedule` (changes nothing); approve with POST /api/actions/run. */
  'POST /api/schedules': ActionPlan;
  /** Body: { active }. Pause/resume: the owner's click, no approval. */
  'PATCH /api/schedules/:id': PowerSchedule;
  'DELETE /api/schedules/:id': { ok: true };
}
