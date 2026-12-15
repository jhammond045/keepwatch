/**
 * Maps the synthetic demo lab's runbooks, action history, assistant (MCP) and agents to the phase 3–4 contract.
 * Invented data only. Secrets are names and metadata; there are no values anywhere.
 */
import type {
  ActionPlan,
  ActionRun,
  ActionsView,
  AgentsView,
  Approval,
  AssistantView,
  PowerSchedule,
  Runbook,
  RunbookId,
  SecretMeta,
} from '@keepwatch/shared';
import { backups } from './api';
import { type DemoSet, demoLab } from './index';

const DEMO_NOW = '2026-12-10T21:40:00+13:00';
const at = (hhmm: string) => `2026-12-10T${hhmm}:00+13:00`;

const IDS: Record<string, RunbookId> = {
  apply: 'apply-pending',
  grow: 'grow-disk',
  clean: 'free-space',
  update: 'update-containers',
  restart: 'restart-container',
  run: 'run-command',
  power: 'power-schedule',
  startmedia: 'start-guest',
};
const ICONS: Record<RunbookId, string> = {
  'apply-pending': 'restart',
  'grow-disk': 'disk',
  'free-space': 'broom',
  'update-containers': 'arrow-up',
  'restart-container': 'box',
  'run-command': 'terminal',
  'restart-unit': 'restart',
  'security-updates': 'shield',
  'vacuum-journal': 'broom',
  'power-schedule': 'moon',
  'start-guest': 'play',
  'stop-guest': 'stop',
  snapshot: 'camera',
  'cloud-backup': 'cloud',
};
const SHORT_WHY: Partial<Record<RunbookId, string>> = {
  'apply-pending': 'Needs a full stop/start',
  'grow-disk': 'Inside the guest too',
  'free-space': 'Dry run first',
  'update-containers': 'Rolls back on failure',
  'restart-container': 'Any host, one place',
  'run-command': 'Many hosts at once',
  'power-schedule': 'Off overnight',
  'start-guest': 'More RAM, then start',
};

export function actions(set: DemoSet = 'typical'): ActionsView {
  const L = demoLab[set];
  const runbooks: Runbook[] = L.runbooks
    .filter((r) => r.id !== 'raid')
    .map((r) => {
      const id = IDS[r.id] ?? 'run-command';
      const risk: Runbook['risk'] = /downtime|kicked/.test(r.risk)
        ? 'downtime'
        : r.risk.startsWith('none')
          ? 'none'
          : 'low';
      return {
        id,
        name: r.name,
        icon: ICONS[id],
        why: SHORT_WHY[id] ?? r.why,
        risk,
        targets:
          id === 'grow-disk' || id === 'free-space'
            ? ['devbox']
            : id === 'update-containers'
              ? ['media']
              : id === 'start-guest'
                ? ['media']
                : id === 'power-schedule'
                  ? ['media', 'devbox', 'home']
                  : ['edge', 'media', 'devbox', 'home', 'games'],
        params:
          id === 'grow-disk'
            ? [{ key: 'size', label: 'New size', kind: 'size', unit: 'GB', default: 1000, min: 750, required: true }]
            : id === 'restart-container'
              ? [{ key: 'container', label: 'Container', kind: 'container', required: true }]
              : id === 'run-command'
                ? [
                    { key: 'hosts', label: 'Hosts', kind: 'hosts', required: true },
                    { key: 'command', label: 'Command', kind: 'text', required: true },
                  ]
                : id === 'power-schedule'
                  ? [
                      { key: 'off', label: 'Off at', kind: 'time', required: true, default: '23:30' },
                      { key: 'on', label: 'On at', kind: 'time', required: true, default: '07:00' },
                      { key: 'days', label: 'Days', kind: 'days', required: true, default: WEEKDAYS.join(',') },
                    ]
                  : [],
        snapshot: r.steps.some((s) => /snapshot/i.test(s)),
      };
    });
  runbooks.push(cloudRunbook(set));
  const runs: ActionRun[] = L.actionHistory.map((h, i) => {
    const id =
      Object.entries(IDS).find(([, v]) => L.runbooks.find((r) => r.name === h.name && IDS[r.id] === v))?.[1] ??
      'free-space';
    const status: ActionRun['status'] =
      h.result === 'rolled back' ? 'rolled-back' : h.result === 'ok' ? 'done' : 'failed';
    return {
      id: `run-${i}`,
      planId: `plan-${i}`,
      runbookId: id,
      hostId: h.target.split(' · ')[0] ?? h.target,
      status,
      requestedBy: h.by === 'schedule' ? 'schedule' : h.by.startsWith('assistant') ? 'assistant' : 'owner',
      createdAt: DEMO_NOW,
      finishedAt: DEMO_NOW,
      steps: [],
      progress: 1,
      result: h.detail,
    };
  });
  return {
    runbooks,
    pending: L.pending.map((p) => ({ hostId: p.host, label: p.change, key: 'config' })),
    runs,
    enabled: true,
    schedules: demoSchedules(set),
  };
}

/* ---------------------------------------------------------------------------------------- power schedules */

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

/** The demo lab's power schedules: games sleeps on weeknights (its last stop failed in the incident set). */
export function demoSchedules(set: DemoSet = 'typical'): PowerSchedule[] {
  const games: PowerSchedule = {
    id: 'sched-games',
    hostId: 'games',
    off: '23:30',
    on: '07:00',
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    active: true,
    createdAt: '2026-12-01T09:00:00+13:00',
    nextOff: at('23:30'),
    nextOn: '2026-12-11T07:00:00+13:00',
    lastRun: { action: 'on', slot: at('07:00'), at: at('07:00'), status: 'done' },
  };
  const failed = '2026-12-09T23:30:00+13:00';
  return set === 'incident'
    ? [{ ...games, lastRun: { action: 'off', slot: failed, at: failed, status: 'failed', note: 'Shutdown failed' } }]
    : [games];
}

/** "Every day", "Mon–Fri" or "Mon, Wed" for the demo plan preview. */
function daysText(raw: ActionPlan['params'][string] | undefined): { days: string[]; label: string } {
  const picked = new Set((Array.isArray(raw) ? raw : String(raw ?? '').split(',')).map((d) => d.trim()));
  const days = WEEKDAYS.filter((d) => picked.has(d));
  const title = (d: string) => d.charAt(0).toUpperCase() + d.slice(1);
  const index = days.map((d) => WEEKDAYS.indexOf(d));
  const run = days.length > 1 && index.every((n, i) => i === 0 || n === (index[i - 1] ?? 0) + 1);
  const label =
    days.length === 7
      ? 'Every day'
      : run
        ? `${title(days[0] ?? '')}–${title(days.at(-1) ?? '')}`
        : days.map(title).join(', ');
  return { days, label };
}

/** The demo `power-schedule` plan: one step that saves the schedule (nothing real runs). */
function powerSchedulePlan(hostId: string, params: ActionPlan['params']): ActionPlan {
  const off = String(params.off ?? '23:30');
  const on = String(params.on ?? '07:00');
  const { days, label } = daysText(params.days ?? WEEKDAYS.join(','));
  return {
    id: `plan-power-schedule-${hostId}`,
    runbookId: 'power-schedule',
    hostId,
    params: { off, on, days },
    steps: [
      {
        label: 'Save power schedule',
        where: 'keepwatch',
        command: `Stop ${hostId} at ${off}, start at ${on}, ${label}`,
      },
    ],
    risk: 'downtime',
    estimate: 1,
    snapshot: false,
    expiresAt: '2026-12-10T22:10:00+13:00',
  };
}

/* ------------------------------------------------------------------------------------------- cloud backup */

/** Demo cloud backup runner and remote (invented): rclone runs in a guest called `rclone`. */
const CLOUD_RUNNER = 'rclone';
const CLOUD_REMOTE = 'gdrive:keepwatch';
const CLOUD_MODES = ['enable', 'disable', 'run-now'] as const;

function cloudRunbook(set: DemoSet): Runbook {
  return {
    id: 'cloud-backup',
    name: 'Cloud backup',
    icon: ICONS['cloud-backup'],
    why: 'Off-site copy via rclone',
    risk: 'low',
    targets: [CLOUD_RUNNER],
    params: [
      {
        key: 'item',
        label: 'Item',
        kind: 'select',
        required: true,
        options: backups(set)
          .items.filter((b) => b.cloudReady)
          .map((b) => ({ value: b.id, label: b.name })),
      },
      {
        key: 'mode',
        label: 'Mode',
        kind: 'select',
        required: true,
        default: 'run-now',
        options: [
          { value: 'enable', label: 'Turn on' },
          { value: 'disable', label: 'Turn off' },
          { value: 'run-now', label: 'Sync now' },
        ],
      },
    ],
    snapshot: false,
  };
}

const cloudSync = (item: string) =>
  `rclone sync /srv/backups/${item} ${CLOUD_REMOTE}/${item} --backup-dir ${CLOUD_REMOTE}/_removed/${item} --fast-list --transfers 4 --bwlimit 20M`;

/** The demo `cloud-backup` plan: the real runbook's steps, an invented rclone command and dry run per mode. */
function cloudPlan(hostId: string, set: DemoSet, params: ActionPlan['params']): ActionPlan {
  const item = backups(set).items.find((b) => b.id === params.item);
  const mode = CLOUD_MODES.find((m) => m === params.mode);
  const base = {
    id: `plan-cloud-backup-${hostId}`,
    runbookId: 'cloud-backup' as const,
    hostId,
    params: { item: String(params.item ?? ''), mode: mode ?? '' },
    risk: 'low' as const,
    snapshot: false,
    expiresAt: '2026-12-10T22:10:00+13:00',
  };
  const blocker =
    hostId !== CLOUD_RUNNER
      ? 'Not the cloud backup runner'
      : !item?.cloudReady
        ? 'Not a cloud backup item'
        : !mode
          ? 'Mode must be enable, disable or run-now'
          : undefined;
  if (blocker || !item || !mode) return { ...base, steps: [], blockers: [blocker ?? 'Not a cloud backup item'] };
  if (mode === 'disable')
    return { ...base, steps: [{ label: 'Stop syncing, keep cloud copy', where: 'keepwatch' }], estimate: 1 };
  // First sync copies the whole item; later syncs a small delta.
  const bytes = Math.round(mode === 'enable' ? (item.sizeBytes ?? 0) : (item.sizeBytes ?? 0) * 0.02);
  const files = Math.max(1, Math.round(bytes / (mode === 'enable' ? 6e6 : 3e6)));
  return {
    ...base,
    steps: [
      ...(mode === 'enable' ? [{ label: 'Turn on daily sync', where: 'keepwatch' as const }] : []),
      { label: 'Sync to cloud', where: 'guest', command: cloudSync(item.id) },
    ],
    dryRun: [
      { label: 'To upload', count: files, bytes },
      ...(mode === 'run-now' ? [{ label: 'Moved to _removed', count: 3 }] : []),
    ],
    estimate: Math.min(1800, 30 + Math.round(bytes / 5e6)),
  };
}

/** What each demo step would run, shown in the plan preview (invented, never executed). */
function demoCommand(label: string, vmid: number, kind: string): string | undefined {
  const pve = kind === 'lxc' ? 'pct' : 'qm';
  const commands: Record<string, string> = {
    'Snapshot the VM': `${pve} snapshot ${vmid} kw-20261210-214000-a1b2`,
    'Resize disk in Proxmox': `qm resize ${vmid} scsi0 1000G`,
    'growpart inside the guest': 'growpart /dev/sda 3',
    'pvresize + lvextend': 'pvresize /dev/sda3; lvextend -l +100%FREE /dev/vg0/root',
    'Grow the filesystem': 'resize2fs /dev/vg0/root',
    'Check free space': 'df -B1 --output=avail /',
    'Shut down gracefully': `${pve} shutdown ${vmid} --timeout 120`,
    'Start with new hardware': `${pve} start ${vmid}`,
    'Trim disks (fstrim)': 'fstrim -av',
    'Dry run: list what goes': "docker system df --format '{{json .}}'",
    'Remove dangling images': 'docker image prune -af --filter until=168h',
    'Prune build cache': 'docker builder prune -af',
    'Vacuum logs to 7 days': 'journalctl --vacuum-time=7d',
    'Pull new images': 'docker compose -p media pull',
    'Recreate containers': 'docker compose -p media up -d',
    Restart: 'docker restart jellyfin',
  };
  return commands[label];
}

/** A demo plan for any runbook (free-space and cloud-backup carry a dry run; cloud-backup and power-schedule read params). */
export function plan(
  runbookId: RunbookId,
  hostId: string,
  set: DemoSet = 'typical',
  params: ActionPlan['params'] = {},
): ActionPlan {
  if (runbookId === 'cloud-backup') return cloudPlan(hostId, set, params);
  if (runbookId === 'power-schedule') return powerSchedulePlan(hostId, params);
  const L = demoLab[set];
  const raw = L.runbooks.find((r) => IDS[r.id] === runbookId);
  const dry = (raw as { dry?: { what: string; n: number; gb: number }[] } | undefined)?.dry;
  const host = L.hosts.find((h) => h.id === hostId) as { vmid?: number; kind?: string } | undefined;
  return {
    id: `plan-${runbookId}-${hostId}`,
    runbookId,
    hostId,
    params: {},
    steps: (raw?.steps ?? ['Run']).map((label) => {
      const command = demoCommand(label, host?.vmid ?? 100, host?.kind ?? 'vm');
      return {
        label,
        where: /guest|inside|growpart|pvresize|filesystem|fstrim|prune|vacuum|images|cache|volumes|logs|dry run/i.test(
          label,
        )
          ? 'guest'
          : 'hypervisor',
        ...(command ? { command } : {}),
      };
    }),
    dryRun: dry?.map((d) => ({ label: d.what, count: d.n, bytes: Math.round(d.gb * 1024 ** 3) })),
    risk: 'low',
    estimate: 90,
    snapshot: (raw?.steps ?? []).some((s) => /snapshot/i.test(s)),
    expiresAt: '2026-12-10T22:10:00+13:00',
  };
}

export function assistant(set: DemoSet = 'typical'): AssistantView {
  const L = demoLab[set];
  const approvals: Approval[] =
    set === 'incident'
      ? [
          {
            id: 'appr-1',
            kind: 'mcp-tool',
            status: 'pending',
            requestedBy: { by: 'assistant', client: 'Claude Desktop', at: at('21:40') },
            tool: 'vm.start',
            args: 'media (VM 104)',
            expiresAt: '2026-12-10T22:10:00+13:00',
          },
        ]
      : [
          {
            id: 'appr-1',
            kind: 'mcp-tool',
            status: 'pending',
            requestedBy: { by: 'assistant', client: 'Claude Desktop', at: at('21:40') },
            tool: 'backups.enable_cloud',
            args: 'archive · 380 GB',
            expiresAt: '2026-12-10T22:10:00+13:00',
          },
        ];
  return {
    notes: L.assistant.map((n, i) => ({
      id: `note-${i}`,
      at: at(n.at),
      text: n.text,
      basedOn: n.basedOn.split(/,\s*/),
    })),
    clients: L.mcp.clients.map((c) => ({
      name: c.name,
      transport: c.kind === 'http' ? 'http' : 'stdio',
      connectedSince: at(c.since),
      lastCallAt: at(c.last),
      calls24h: c.calls,
    })),
    tools: L.mcp.tools.map((t) => ({
      name: t.name,
      mode: t.mode === 'write' ? 'write' : 'read',
      enabled: t.on,
      needsApproval: t.mode === 'write',
      calls24h: t.calls,
    })),
    calls: L.mcp.calls.map((c, i) => ({
      id: `call-${i}`,
      at: at(c.at),
      client: c.client,
      tool: c.tool,
      args: c.args,
      durationMs: c.ms ?? undefined,
      result:
        c.result === 'ok'
          ? 'ok'
          : c.result === 'denied'
            ? 'denied'
            : c.result === 'waiting for you'
              ? 'waiting'
              : 'error',
    })),
    approvals,
  };
}

export function agents(set: DemoSet = 'typical'): AgentsView {
  const L = demoLab[set];
  const minutes = (d: string) => Number.parseInt(d, 10) * 60;
  const secrets: SecretMeta[] = L.secrets.map((s) => ({
    name: s.name,
    store: (['env file', 'keychain', 'file', 'vault'] as const).find((x) => x === s.store) ?? 'other',
    scope: s.scope,
    usedBy: s.usedBy,
    lastUsed: s.lastUsed,
    ageDays: s.age,
    flags: s.flag === 'old' || s.flag === 'unused' || s.flag === 'wide' ? [s.flag] : [],
  }));
  return {
    runs: L.agentRuns.map((r) => ({
      id: r.id,
      agent: r.agent,
      model: r.model,
      trigger: r.trigger === 'schedule' || r.trigger === 'webhook' || r.trigger === 'delegated' ? r.trigger : 'manual',
      status: r.status === 'running' || r.status === 'failed' ? r.status : 'done',
      startedAt: at(r.started),
      durationSeconds: minutes(r.dur),
      toolCalls: r.tools,
      project: r.repo,
    })),
    activity: { stepSeconds: 3600, values: L.agentActivity },
    bots: L.bots.map((b) => ({
      name: b.name,
      every: b.every,
      last: b.last === 'failed' ? 'failed' : 'ok',
      next: b.next,
    })),
    secrets,
  };
}
