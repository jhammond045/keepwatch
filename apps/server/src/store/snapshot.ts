import { join } from 'node:path';
import type { DemoSet } from '@keepwatch/fixtures';
import { agents as demoAgents, demoSchedules } from '@keepwatch/fixtures/actions';
import {
  metricRange as demoMetricRange,
  security as demoSecurity,
  mutes as demoStartMutes,
} from '@keepwatch/fixtures/api';
import {
  discovery as demoDiscovery,
  fleet as demoFleet,
  fleetProposal as demoFleetProposal,
  hostInventories as demoHostInventories,
  t3Read as demoT3Read,
  workloads as demoWorkloads,
  wyze as demoWyze,
} from '@keepwatch/fixtures/fleet';
import { logs as demoLogs, network as demoNetwork } from '@keepwatch/fixtures/network';
import type {
  ActionPlan,
  AgentsView,
  ApiRoutes,
  App,
  AssistantView,
  BackupItem,
  BackupJob,
  BackupsView,
  CollectorStatus,
  Drift,
  FleetAppsState,
  HistoryMetric,
  HistoryRange,
  HostDetail,
  HostSummary,
  KeepwatchEvent,
  LogsQuery,
  LogsView,
  Monitor,
  Mute,
  MutesView,
  NetworkView,
  RangeSeries,
  SecurityView,
  Series,
} from '@keepwatch/shared';
import { ActionEngine } from '../actions/engine';
import { runbooks } from '../actions/runbooks';
import { cloudRunbooks, formatBytes } from '../actions/runbooks/cloud';
import { powerScheduleRunbook } from '../actions/runbooks/power';
import { type AppModelInput, resolveApps } from '../app-model';
import { acceptSuggestion, configApps, makeApp, mergeApps, visibleSuggestions } from '../apps';
import { Assistant } from '../assistant';
import { CloudBackup } from '../cloud';
import { AgentInbox, agentCollector, filesystemMetricPrefix, maxFilesystemSeries } from '../collectors/agent';
import { agentsCollector } from '../collectors/agents';
import { asusCollector } from '../collectors/asus';
import { beszelCollector } from '../collectors/beszel';
import { checksCollector } from '../collectors/checks';
import { demoSnapshot } from '../collectors/demo';
import { modemCollector } from '../collectors/modem';
import { nginxCollector } from '../collectors/nginx';
import { probeCollector, probeFindings } from '../collectors/probe';
import { proxmoxCollector } from '../collectors/proxmox';
import { proxmoxFirewallCollector } from '../collectors/proxmox-firewall';
import { proxmoxLogsCollector } from '../collectors/proxmox-logs';
import { Scheduler } from '../collectors/scheduler';
import { synologyCollector } from '../collectors/synology';
import { suggestedRoots, T3State, t3codeCollector } from '../collectors/t3code';
import { tplinkCollector } from '../collectors/tplink';
import type { Collection, Collector } from '../collectors/types';
import type { AppInput, AppPatch, Config } from '../config';
import {
  activeMutes,
  aliasMap,
  configMutes,
  type HostAliases,
  hostMuteFor,
  type MuteInput,
  muteId,
  nextExpiry,
  sameTargetMute,
  splitFindings,
  suppressNotification,
} from '../mutes';
import { buildNetworkView } from '../network';
import { createNotifier, type Notifier } from '../notify';
import { notifySchema } from '../notify/config';
import { linearDrift, ruleFindings } from '../rules';
import { type DriftTrend, driftFindings, drifts, scheduleSeconds } from '../rules-drift';
import { modemFindings } from '../rules-modem';
import { nasFindings } from '../rules-nas';
import { networkFindings } from '../rules-network';
import { PowerSchedules, parseDays } from '../schedules';
import { SecurityChecks } from '../security';
import { bucket, DAY, epoch, HOUR, recentDays } from '../time';
import { History } from './db';
import { InventoryStore } from './inventory';
import { agentHistoryIds, agentsByHost, aliasesByHost, mergeLiveHosts, uniqueHost, withAgent } from './live-hosts';
import { LogStore } from './logs';
import { historyRanges, planRange } from './ranges';

type EventAreas = Extract<KeepwatchEvent, { type: 'snapshot' }>['changed'];
const eventAreas = [
  'hosts',
  'services',
  'apps',
  'monitors',
  'backups',
  'findings',
  'collectors',
] as const satisfies EventAreas;

type Snapshot = {
  overview: ApiRoutes['GET /api/overview'];
  hosts: HostSummary[];
  details: HostDetail[];
  services: ApiRoutes['GET /api/services'];
  apps: ApiRoutes['GET /api/apps'];
  monitors: ApiRoutes['GET /api/monitors'];
  backups: BackupsView;
  findings: ApiRoutes['GET /api/findings'];
  collectors: CollectorStatus[];
  mutes: MutesView;
  /** Fleet applications with their code, deployments and suggestions resolved (app-model.ts). */
  fleetApps: FleetAppsState;
  metricIds?: Map<string, string>;
  /** Host id → the other ids paired with it (a Beszel system's for a Proxmox guest), for its agent history. */
  aliases?: Map<string, string[]>;
};

/** setTimeout's longest delay (~24.8 days). */
const MAX_DELAY = 2 ** 31 - 1;

const hasValues = (series: Series) => series.values.some((value) => value !== null);
const nonEmpty = (series: Series) => (hasValues(series) ? series : undefined);
const hostUp = (host: HostSummary) => host.status !== 'down' && host.status !== 'unknown';
const emptyBackup: BackupsView = { items: [], jobs: [], destinations: [] };

/** How a host's metrics map to other history ids, as the last build found them. */
type MetricLinks = Pick<Snapshot, 'metricIds' | 'aliases'>;

/**
 * The history ids a host's (or monitor's, or the lab's) metrics are read from, weakest first: where several hold a
 * reading for the same bucket, the last one wins. Beszel's readings win over the host's own, and keepwatch-agent's
 * only fill gaps in both. The agent's ids come from the host id and its aliases, not from live reports, so stored
 * agent history stays readable after a quiet agent's last report is pruned. Every metric read goes through here (the
 * host and overview series, drift, `GET /api/metrics` and its tier choice), so a new source is added in one place.
 */
function metricSources(id: string, links: MetricLinks): string[] {
  const beszel = links.metricIds?.get(id);
  return [...agentHistoryIds(id, links.aliases?.get(id)), id, ...(beszel ? [beszel] : [])];
}

function monitorHost(check: Monitor, hosts: HostDetail[]) {
  const target =
    check.kind === 'ping'
      ? check.target
      : URL.parse(check.kind === 'tcp' ? `tcp://${check.target}` : check.target)?.hostname.replace(/^\[|\]$/g, '');
  if (!target) return;
  const address = target.toLowerCase();
  return uniqueHost(hosts, (host) => host.ip === address || host.name.toLowerCase() === address)?.id;
}

function groups(hosts: HostSummary[]) {
  const byId = new Map<string, { id: string; name: string; hostIds: string[] }>();
  for (const host of hosts) {
    const root = host.parentId && hosts.find(({ id }) => id === host.parentId);
    const id = root ? root.id : host.kind === 'hypervisor' ? host.id : host.kind === 'nas' ? 'storage' : 'network';
    const name = root
      ? root.name
      : host.kind === 'hypervisor'
        ? host.name
        : host.kind === 'nas'
          ? 'Storage'
          : 'Network';
    const group = byId.get(id) ?? { id, name, hostIds: [] };
    group.hostIds.push(host.id);
    byId.set(id, group);
  }
  return [...byId.values()];
}

function summarize(detail: HostDetail): HostSummary {
  const {
    pools: _pools,
    disks: _disks,
    volumes: _volumes,
    pending: _pending,
    services: _services,
    history: _history,
    backups: _backups,
    snapshots: _snapshots,
    agentReport: _agentReport,
    modem: _modem,
    ...summary
  } = detail;
  return summary;
}

export class Keepwatch {
  private readonly history: History;
  /** Fleet map inventory, in its own `inventory.db`. */
  readonly inventory: InventoryStore;
  readonly sessions: Pick<History, 'createSession' | 'renewSession' | 'hasSession' | 'deleteSession'>;
  private readonly scheduler: Scheduler;
  private readonly securityChecks?: SecurityChecks;
  private readonly collection = new Map<string, Collection>();
  private readonly statuses = new Map<string, CollectorStatus>();
  private readonly listeners = new Set<(event: KeepwatchEvent) => void>();
  private readonly configured: App[];
  private snapshot: Snapshot;
  private set: DemoSet = 'typical';
  /** Demo cloud backup: switches flipped and syncs run this session. Only for the current demo set. */
  private demoCloud = { on: new Map<string, boolean>(), jobs: [] as BackupJob[] };
  private lastMaintenance = -Infinity;
  /** Rebuilds when the next mute ends, so its findings come back on time. */
  private muteTimer?: ReturnType<typeof setTimeout>;
  /** Demo mutes, per set like the browser demo's, for this process only. */
  private readonly demoMutes: Record<DemoSet, Mute[]> = {
    typical: demoStartMutes('typical'),
    incident: demoStartMutes('incident'),
  };
  /**
   * Beszel systems matched to Proxmox guests, saved in keepwatch.db, so a mute follows the host while one source is
   * away, across restarts too. Keyed `system\nguest`.
   */
  private aliasPairs = new Map<string, [string, string]>();
  private hostAliases: HostAliases = new Map();
  private readonly logStore: LogStore;
  readonly actions: ActionEngine;
  readonly assistantStore: Assistant;
  readonly cloud: CloudBackup;
  readonly schedules: PowerSchedules;
  readonly notifier: Notifier;
  /** Only the server process notifies: the stdio MCP process must not send a second copy. */
  private readonly notifies: boolean;
  /** Latest keepwatch-agent report per host, filled by `POST /api/agent/report`. */
  readonly agentInbox: AgentInbox;
  /** T3 Code environments and projects (`t3code`), the last good read per server. */
  readonly t3: T3State;

  constructor(
    readonly config: Config,
    /** `actionsPassive`: another process (stdio MCP) that reads and plans actions but never runs them. */
    option: { memory?: boolean; actionsPassive?: boolean } = {},
  ) {
    const dataDir = config.mode === 'demo' ? join(config.server.data_dir, 'demo') : config.server.data_dir;
    const { history } = config;
    this.history = new History(dataDir, option.memory, history);
    this.aliasPairs = new Map(this.history.hostAliases().map((pair) => [pair.join('\n'), pair]));
    this.hostAliases = aliasMap(this.aliasPairs.values());
    // Demo edits last for this process only, like demo mutes.
    // Demo mode never reads the live files, even when their paths are set.
    const demo = config.mode === 'demo';
    this.inventory = new InventoryStore(
      dataDir,
      demo || option.memory,
      demo
        ? {
            demo: demoFleet,
            demoDiscovery: demoDiscovery(),
            demoWorkloads,
            demoWyze: () => demoWyze(),
            demoHosts: demoHostInventories(),
          }
        : {
            seed: config.fleet.inventory,
            discovery: config.fleet.discovery,
            development: config.fleet.development,
            wyze: config.fleet.wyze,
          },
    );
    // Import the seed (bounded, async) at startup; snapshots read only stored revisions.
    void this.inventory.seed().catch(() => undefined);
    this.sessions = this.history;
    const inventory = this.inventory;
    this.t3 =
      config.mode === 'demo'
        ? new T3State(
            [{ id: 't3', url: 'https://t3.example.test', token_file: '', hosts: {}, grouping: 'repository' }],
            {
              load: () => [demoT3Read()],
              save: () => {},
            },
          )
        : new T3State(config.t3code.servers, {
            load: () => inventory.t3Reads(),
            save: (read) => inventory.saveT3Read(read),
          });
    this.logStore = new LogStore(dataDir, option.memory, history.log_lines, history.logs / DAY);
    // One report per half server interval per host.
    this.agentInbox = new AgentInbox(config.collectors.keepwatch_agent.interval * 500, (host, inventory, at) =>
      this.inventory.recordHostInventory(host, inventory, at),
    );
    this.cloud = new CloudBackup(config.cloud_backup, {
      dataDir,
      memory: option.memory,
      timezone: config.lab.timezone,
    });
    this.schedules = new PowerSchedules({
      dataDir,
      memory: config.mode === 'demo' || option.memory,
      timezone: config.lab.timezone,
    });
    this.actions = new ActionEngine(
      config,
      {
        dataDir,
        memory: option.memory,
        demoSet: () => this.set,
        details: () => this.snapshot.details,
        services: () => this.snapshot.services,
        // Cloud runs change what Backups shows too: rebuild so the switches and last sync are current.
        changed: () => {
          this.changed('actions');
          // The engine can report while the store is still being built (recovering old runs).
          if (this.snapshot) this.publish(new Date());
        },
        audit: (line) => this.logStore.add([line]),
        demoCloud: (plan, startedAt, finishedAt) => this.finishDemoCloud(plan, startedAt, finishedAt),
        demoSchedule: (plan) => {
          const { off, on, days } = plan.params;
          this.schedules.create({ hostId: plan.hostId, off: String(off), on: String(on), days: parseDays(days) });
          return `${off} off · ${on} on`;
        },
      },
      {
        passive: option.actionsPassive,
        runbooks: [...runbooks, ...cloudRunbooks(this.cloud), powerScheduleRunbook(this.schedules)],
        preApproved: (plan) => this.cloud.preApproved(plan) || this.schedules.preApproved(plan),
      },
    );
    if (config.mode === 'live' && !option.actionsPassive) {
      this.cloud.start(this.actions);
      this.schedules.start(this.actions);
    }
    if (config.mode === 'demo') this.schedules.seed(demoSchedules(this.set));
    this.notifies = !option.actionsPassive;
    // Demo mode shows notifications working on invented channels (sends are simulated, nothing is contacted).
    const notify =
      config.mode === 'demo' && !config.notify.channels.length
        ? notifySchema.parse({
            enabled: true,
            quiet_hours: '22:00-07:00',
            channels: [
              { kind: 'ntfy', url: 'https://ntfy.example.test', topic: 'homelab' },
              { kind: 'webhook', url: 'https://hooks.example.test/keepwatch' },
            ],
          })
        : config.notify;
    this.notifier = createNotifier(notify, {
      dataDir,
      memory: option.memory,
      timezone: config.lab.timezone,
      publicUrl: config.server.public_url,
      demo: config.mode === 'demo',
      log: (line) => console.warn(line),
      // Asked right before each send, and when a finding clears.
      suppress: (subject) =>
        suppressNotification(subject, activeMutes(this.snapshot.mutes.mutes, new Date()), this.hostAliases),
    });
    this.assistantStore = new Assistant(config, { dataDir, memory: option.memory });
    // The demo inventory lasts for this process only, so its proposals do too.
    if (config.mode === 'demo') {
      this.assistantStore.clearInventoryProposals();
      this.assistantStore.queueInventory(demoFleetProposal);
    }
    this.configured = configApps(config.apps);
    const enabled: Collector[] = [];
    if (config.mode === 'live') {
      const { proxmox, beszel, nginx, checks, synology, asus, modem, tplink, probe, agents, keepwatch_agent } =
        config.collectors;
      const security = config.collectors.security;
      if (security.enabled) {
        this.securityChecks = new SecurityChecks(security.hosts, dataDir, Boolean(option.memory));
        // Stdio MCP reads saved results. Only the server owns the daily schedule.
        if (!option.actionsPassive) enabled.push(this.securityChecks);
        this.statuses.set('security', this.securityChecks.status());
        if (this.securityChecks.nextRunAt()) this.collection.set('security', {});
      }
      if (proxmox.enabled) {
        enabled.push(proxmoxCollector(proxmox, config.lab.timezone));
        if (proxmox.firewall) enabled.push(proxmoxFirewallCollector(proxmox));
        if (proxmox.logs) enabled.push(proxmoxLogsCollector(proxmox, config.lab.timezone));
      }
      if (beszel.enabled) enabled.push(beszelCollector(beszel));
      if (nginx.enabled) enabled.push(nginxCollector(nginx));
      if (checks.enabled)
        enabled.push(
          checksCollector(checks, config.lab.timezone, config.rules.checks.down_after, this.history.lastCheckStatus()),
        );
      if (synology.enabled) enabled.push(synologyCollector(synology, config.lab.timezone));
      if (asus.enabled) enabled.push(asusCollector(asus));
      if (modem.enabled) enabled.push(modemCollector(modem));
      if (tplink.enabled) {
        const key = 'tplink:rejected';
        const rejections = {
          get: () => this.history.collectorState(key),
          set: (marker: string | undefined) => this.history.setCollectorState(key, marker),
        };
        enabled.push(
          tplinkCollector(tplink, {
            rejections,
            observe: (items, at) => this.inventory.observe(items, Date.now(), { source: 'Deco', at }),
          }),
        );
      }
      if (probe.enabled) enabled.push(probeCollector(probe));
      if (config.t3code.servers.length)
        enabled.push(t3codeCollector(config.t3code.servers, this.t3, { intervalSeconds: config.t3code.interval }));
      if (agents.enabled) enabled.push(agentsCollector(agents));
      if (keepwatch_agent.enabled)
        enabled.push(
          agentCollector(this.agentInbox, {
            intervalSeconds: keepwatch_agent.interval,
            tokensFile: keepwatch_agent.tokens_file,
            // Peers resolve against every host Keepwatch shows, not only Proxmox's.
            knownHosts: () => this.snapshot.details,
          }),
        );
      for (const [id, name, source] of [
        ['proxmox', 'Proxmox', proxmox],
        ['proxmox-firewall', 'Proxmox firewall', { ...proxmox, enabled: proxmox.enabled && proxmox.firewall }],
        ['proxmox-logs', 'Proxmox logs', { ...proxmox, enabled: proxmox.enabled && proxmox.logs }],
        ['beszel', 'Beszel', beszel],
        ['nginx', 'nginx', nginx],
        ['checks', 'Uptime checks', checks],
        ['synology', 'Synology DSM', synology],
        ['asus', 'ASUS router', asus],
        ['modem', 'Cable modem', modem],
        ['tplink', 'TP-Link router', tplink],
        ['probe', 'Outside probe', probe],
        ['agents', 'Agents', agents],
        ['agent', 'Keepwatch agents', keepwatch_agent],
        ['t3code', 'T3 Code', { enabled: config.t3code.servers.length > 0, interval: config.t3code.interval }],
      ] as const) {
        this.statuses.set(id, {
          id,
          name,
          kind: id,
          intervalSeconds: source.interval,
          status: source.enabled ? 'warn' : 'disabled',
          items: source.enabled ? 'Waiting for first collection' : undefined,
        });
      }
      this.maintain(new Date(), false);
    }
    this.snapshot = this.build(new Date());
    this.watchMutes(new Date());
    this.scheduler = new Scheduler(
      enabled,
      {
        hosts: () => this.collection.get('proxmox')?.hosts ?? [],
        apps: () => this.snapshot.apps.apps,
        network: () => this.network(),
        disk: config.rules.disk,
      },
      (status, part) => this.record(status, part),
    );
  }

  start() {
    this.scheduler.start();
    // The snapshot, mutes and host aliases are ready: send what an earlier run left waiting, then keep its timer.
    if (this.notifies) this.notifier.start();
  }

  async close() {
    await this.scheduler.stop();
    clearTimeout(this.muteTimer);
    // Running actions finish their undo (and log it) before the stores close.
    await this.actions.close();
    this.cloud.close();
    this.schedules.close();
    this.notifier.close();
    this.listeners.clear();
    this.securityChecks?.close();
    this.history.close();
    this.inventory.close();
    this.logStore.close();
    this.assistantStore.close();
  }

  read() {
    return this.snapshot;
  }

  host(id: string) {
    return this.snapshot.details.find((host) => host.id === id);
  }

  /** A saved inventory revision changes apps: rebuild now rather than on the next collector run. */
  inventoryChanged() {
    this.publish(new Date());
  }

  /** Resolves apps against agent inventories and T3 Code; link state and move events go to inventory.db. */
  private resolveApps(input: Pick<AppModelInput, 'services' | 'apps' | 'monitors'>, details: HostDetail[], now: Date) {
    try {
      const resolved = resolveApps(
        {
          ...input,
          inventory: this.inventory.document(),
          hosts: this.inventory.hostInventories(),
          t3Projects: this.t3.projects(),
          t3Environments: this.t3.environments(details),
          t3Servers: this.t3.serverStatus(),
          now: now.getTime(),
        },
        this.inventory,
      );
      return { ...resolved, editorUrl: this.config.fleet.editor_url };
    } catch {
      // A bad stored row must never stop the snapshot.
      return {
        apps: [],
        suggestions: [],
        unattributed: [],
        unversioned: { items: [], unknown: [], ignored: [] },
        findings: [],
      };
    }
  }

  /**
   * A host's agent inventory, with the folders to add to its scan roots so it finds the T3 Code projects there
   * (when an environment matches the host).
   */
  hostInventory(id: string) {
    const [inventory] = this.inventory.hostInventories(id);
    if (!inventory) return;
    const envs = new Set(
      this.t3
        .environments(this.snapshot.details)
        .filter((env) => env.hostId === id)
        .map((env) => env.environmentId),
    );
    const roots = suggestedRoots(
      inventory.roots,
      this.t3
        .projects()
        .filter((p) => envs.has(p.environmentId))
        .map((p) => p.workspaceRoot),
    );
    return roots.length && inventory.roots ? { ...inventory, suggestedRoots: roots } : inventory;
  }

  network(): NetworkView {
    if (this.config.mode === 'demo') return demoNetwork(this.set);
    const parts = [...this.collection.values()].flatMap((part) => (part.network ? [part.network] : []));
    const probeStatus = this.statuses.get('probe');
    return buildNetworkView({
      hosts: this.snapshot.details,
      services: this.snapshot.services,
      parts,
      probe: { lastRunAt: probeStatus?.lastRunAt, running: this.scheduler.isRunning('probe') },
      backups: this.snapshot.backups,
    });
  }

  logs(query: LogsQuery): LogsView {
    if (this.config.mode === 'demo') return demoLogs(this.set, query);
    return this.logStore.query(query);
  }

  agents(): AgentsView {
    if (this.config.mode === 'demo') return { ...demoAgents(this.set), enabled: true };
    const enabled = this.config.collectors.agents.enabled;
    return {
      ...(this.collection.get('agents')?.agents ?? {
        runs: [],
        activity: { stepSeconds: 3600, values: [] },
        bots: [],
        secrets: [],
      }),
      enabled,
    };
  }

  assistant(): AssistantView {
    return this.assistantStore.view(this.set, this.actions.approvals());
  }

  /** Disk, volume, pool and memory trends with days to threshold (MCP `findings.drifts`). Live only. */
  drifts(): DriftTrend[] {
    if (this.config.mode === 'demo') return [];
    const at = epoch(new Date());
    return drifts({
      hosts: this.snapshot.details,
      series: (id, metric, step, count) => this.liveSeries(metricSources(id, this.snapshot), metric, step, count, at),
    });
  }

  /** Tell SSE listeners an area changed outside the collector cycle (actions, assistant). */
  changed(area: Extract<KeepwatchEvent, { type: 'snapshot' }>['changed'][number]) {
    this.emit({ type: 'snapshot', at: new Date().toISOString(), changed: [area] });
  }

  /** Start an outside probe now. Demo mode reports success without doing anything. */
  probeNow() {
    if (this.config.mode === 'demo') return true;
    return this.scheduler.runNow('probe');
  }

  security(): SecurityView {
    if (this.config.mode === 'demo') return demoSecurity(this.set);
    return (
      this.securityChecks?.view(this.scheduler.isRunning('security')) ?? {
        enabled: false,
        running: false,
        intervalSeconds: DAY,
        hosts: [],
      }
    );
  }

  scanNow() {
    return this.config.mode === 'demo' || this.scheduler.runNow('security');
  }

  subscribe(listener: (event: KeepwatchEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  demoSet(): DemoSet {
    return this.set;
  }

  /** A finished demo `cloud-backup` run: flip the switch and add a job row (nothing real runs). */
  private finishDemoCloud(plan: ActionPlan, startedAt: string, finishedAt: string): string | undefined {
    const itemId = String(plan.params.item ?? '');
    const { mode } = plan.params;
    if (mode === 'disable') {
      this.demoCloud.on.set(itemId, false);
      return 'Off · cloud copy kept';
    }
    if (mode !== 'enable' && mode !== 'run-now') return undefined;
    this.demoCloud.on.set(itemId, true);
    const bytes = plan.dryRun?.[0]?.bytes;
    this.demoCloud.jobs.unshift({
      id: `cloud:demo:${this.demoCloud.jobs.length}`,
      time: finishedAt,
      item: this.snapshot.backups.items.find((item) => item.id === itemId)?.name ?? itemId,
      destination: 'Google Drive',
      sizeBytes: bytes,
      durationSeconds: Math.max(1, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000)),
      status: 'ok',
    });
    const synced = bytes ? `${formatBytes(bytes)} synced` : 'Synced';
    return mode === 'enable' ? `On · ${synced}` : synced;
  }

  switchDemo(set: DemoSet) {
    if (this.config.mode !== 'demo') return false;
    this.set = set;
    this.demoCloud = { on: new Map(), jobs: [] };
    this.schedules.seed(demoSchedules(set));
    this.publish(new Date());
    return true;
  }

  addApp(input: AppInput) {
    const app = makeApp(input);
    this.history.saveApp(app);
    this.publish(new Date());
    return this.snapshot.apps.apps.find(({ id }) => id === app.id) ?? app;
  }

  patchApp(id: string, patch: AppPatch) {
    if (!this.snapshot.apps.apps.some((app) => app.id === id)) return;
    this.history.savePatch(id, patch);
    this.publish(new Date());
    return this.snapshot.apps.apps.find((app) => app.id === id);
  }

  accept(id: string) {
    const existing = this.snapshot.apps.apps.find((app) => app.id === `accepted-${id}`);
    if (existing) return existing;
    const suggestion = this.snapshot.apps.suggestions.find((item) => item.id === id);
    if (!suggestion) return;
    const app = acceptSuggestion(suggestion);
    this.history.saveApp(app);
    this.publish(new Date());
    return app;
  }

  ignore(id: string): boolean {
    if (this.history.ignoredSuggestions().has(id)) return true;
    if (!this.snapshot.apps.suggestions.some((item) => item.id === id)) return false;
    this.history.ignoreSuggestion(id);
    this.publish(new Date());
    return true;
  }

  /** Mutes a host or a finding Keepwatch shows now. Undefined when there is no such host or finding. */
  mute(input: MuteInput): Mute | undefined {
    const { hostId, findingId } = input;
    const { details, findings, mutes } = this.snapshot;
    const known = hostId
      ? details.some(({ id }) => id === hostId)
      : [...findings, ...mutes.findings].some(({ id }) => id === findingId);
    if (!known) return undefined;
    const mute = { id: muteId(input), ...input, at: new Date().toISOString() };
    if (this.config.mode === 'demo') {
      this.demoMutes[this.set] = [...this.demoMutes[this.set].filter(({ id }) => id !== mute.id), mute];
    } else this.history.mute(mute);
    this.publish(new Date());
    return mute;
  }

  /** False when there is no saved mute with that id. Config mutes stay until removed from the config. */
  unmute(id: string) {
    if (this.config.mode === 'demo') {
      const before = this.demoMutes[this.set];
      this.demoMutes[this.set] = before.filter((mute) => mute.id !== id);
      if (this.demoMutes[this.set].length === before.length) return false;
    } else if (!this.history.unmute(id)) return false;
    this.publish(new Date());
    return true;
  }

  /** Saved mutes still in force. The demo keeps its own per set, like the browser demo. */
  private savedMutes(now: Date): Mute[] {
    if (this.config.mode !== 'demo') return this.history.mutes(now);
    this.demoMutes[this.set] = activeMutes(this.demoMutes[this.set], now);
    return this.demoMutes[this.set];
  }

  metrics(id: string, metric: string, stepSeconds: 60 | 3600 | 86400, samples: number): Series {
    if (this.config.mode === 'live') {
      return this.liveSeries(metricSources(id, this.snapshot), metric, stepSeconds, samples, epoch(new Date()));
    }
    const host = this.host(id);
    const series =
      stepSeconds === HOUR && metric === 'cpu'
        ? host?.cpu24h
        : stepSeconds === DAY && (metric === 'cpu' || metric === 'diskPct' || metric === 'memoryPct')
          ? host?.history?.[metric]
          : stepSeconds === HOUR && metric === 'latencyMs'
            ? this.snapshot.monitors.monitors.find((monitor) => monitor.id === id)?.latency24h
            : undefined;
    const values = series?.values.slice(-samples) ?? [];
    return { stepSeconds, values: [...Array.from({ length: samples - values.length }, () => null), ...values] };
  }

  /** A metric over `range`, from the finest tier that holds data that far back, with each bucket's min and max. */
  metricsRange(id: string, metric: HistoryMetric, range: HistoryRange): RangeSeries {
    if (this.config.mode !== 'live') return demoMetricRange(id, metric, range, this.set);
    const now = epoch(new Date());
    const sources = metricSources(id, this.snapshot);
    const { tier, step, count } = planRange(historyRanges[range], this.history.reach(sources, metric, now));
    const start = bucket(now, step) - (count - 1) * step;
    const empty = () => Array.from({ length: count }, (): number | null => null);
    const series: RangeSeries = { range, stepSeconds: step, values: empty(), min: empty(), max: empty() };
    // Weakest source first, so a stronger one's bucket overwrites it, as in liveSeries.
    for (const source of sources) {
      for (const row of this.history.buckets(source, metric, tier, step, start, now)) {
        const index = (row.ts - start) / step;
        series.values[index] = row.value;
        series.min[index] = row.min;
        series.max[index] = row.max;
      }
    }
    return series;
  }

  /** A series merged from `sources` (see `metricSources`): each value comes from the last source that has one. */
  private liveSeries(sources: string[], metric: string, step: 60 | 3600 | 86400, samples: number, now: number): Series {
    const all = sources.map((source) => this.history.series(source, metric, step, samples, now));
    return {
      stepSeconds: step,
      values: Array.from({ length: samples }, (_, index) =>
        all.reduceRight<number | null>((found, series) => found ?? series.values[index] ?? null, null),
      ),
    };
  }

  private emit(event: KeepwatchEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }

  /** Median daily blocked count per kind over the past week (needs 3+ days), for the spike rule. */
  private blockedBaseline(view: NetworkView, at: number) {
    return Object.fromEntries(
      view.traffic.blocked.flatMap(({ kind }) => {
        const days = this.history
          .series('lab', `blocked:${kind}`, DAY, 8, at)
          .values.slice(0, -1)
          .filter((v): v is number => typeof v === 'number')
          .sort((a, b) => a - b);
        return days.length >= 3 ? [[kind, days[Math.floor(days.length / 2)] ?? 0]] : [];
      }),
    );
  }

  private record(status: CollectorStatus, part?: Collection) {
    const now = new Date();
    this.history.recordRun(status, epoch(now));
    if (part) {
      const { metrics, hourly, checkSamples, checkChanges, saved, logs, ...current } = part;
      if (logs?.length) this.logStore.add(logs, now.getTime());
      const previous = this.collection.get(status.id);
      const merged = { ...previous, ...current };
      const allMetrics = [...(metrics ?? [])];
      if (part.hosts) {
        // The same hosts the overview counts, with this run's hosts in place of the last ones.
        const { hosts } = this.labHosts((id) => (id === status.id ? merged : this.collection.get(id)));
        allMetrics.push({ hostId: 'lab', metric: 'hostsUp', ts: epoch(now), value: hosts.filter(hostUp).length });
      }
      for (const { kind, count } of part.network?.blocked ?? []) {
        allMetrics.push({ hostId: 'lab', metric: `blocked:${kind}`, ts: epoch(now), value: count });
      }
      const bounded = this.history.limitSeries(allMetrics, filesystemMetricPrefix, maxFilesystemSeries);
      this.history.record(bounded, hourly ?? [], checkSamples ?? [], checkChanges ?? []);
      saved?.();
      this.maintain(now, Boolean(hourly?.length));
      this.collection.set(status.id, merged);
    }
    const previous = this.statuses.get(status.id);
    const next = { ...status, items: status.items ?? previous?.items };
    this.statuses.set(status.id, next);
    this.publish(now);
    if (status.id === 'security') this.changed('security');
    this.emit({ type: 'collector', at: now.toISOString(), status: next });
  }

  private maintain(now: Date, hasImport: boolean) {
    const hour = bucket(epoch(now), HOUR);
    if (hour === this.lastMaintenance && !hasImport) return;
    const [oldestCheckDay] = recentDays(now, this.config.lab.timezone, Math.ceil(this.config.history.checks / DAY));
    this.history.maintain(epoch(now), oldestCheckDay ?? '');
    this.logStore.prune(now.getTime());
    this.lastMaintenance = hour;
  }

  private publish(now: Date) {
    const before = this.snapshot;
    const after = this.build(now);
    const differs = (area: keyof Snapshot) => JSON.stringify(before[area]) !== JSON.stringify(after[area]);
    const changed = eventAreas.filter((area) => {
      if (area === 'hosts') return differs('details');
      // Mutes travel with findings: a mute on a cleared finding or a quiet host changes no finding.
      if (area === 'findings') return differs('findings') || differs('mutes');
      if (area === 'apps') return differs('apps') || differs('fleetApps');
      return differs(area);
    });
    this.snapshot = after;
    this.watchMutes(now);
    if (this.notifies)
      void this.notifier
        .onSnapshot(after.findings, this.actions.approvals(), after.mutes.findings)
        .catch((error: unknown) =>
          console.warn(`notify: snapshot failed (${error instanceof Error ? error.name : 'error'})`),
        );
    if (changed.length) this.emit({ type: 'snapshot', at: now.toISOString(), changed });
  }

  /**
   * Every host the lab shows, merged from the collectors' latest parts. The overview, host pages and the recorded
   * `hostsUp` all count this one list.
   */
  private labHosts(collected: (id: string) => Partial<Collection> | undefined) {
    const merged = mergeLiveHosts(
      collected('proxmox')?.hosts ?? [],
      collected('beszel')?.hosts ?? [],
      this.config.rules.disk,
    );
    const { guestIds, metricIds } = merged;
    // NAS, router and modem hosts come from their own collectors; Proxmox/Beszel hosts win on id clashes.
    const extraHosts = ['synology', 'asus', 'tplink', 'modem'].flatMap((id) => collected(id)?.hosts ?? []);
    const known = [...merged.hosts, ...extraHosts.filter((h) => !merged.hosts.some((m) => m.id === h.id))];
    const canonicalHost = (hostId: string | undefined) => (hostId ? (guestIds.get(hostId) ?? hostId) : undefined);
    // keepwatch-agent adds SMART disks to known hosts and fills usage they lack (a guest without Beszel or the QEMU
    // guest agent has no disk usage). A host only the agent reports joins as a device.
    const agentHosts = collected('agent')?.hosts ?? [];
    const agentFor = agentsByHost(agentHosts, (id) => guestIds.get(id) ?? id);
    const knownIds = new Set(known.map((h) => h.id));
    const sources = [
      ...known.map((h) => {
        const agent = agentFor.get(h.id);
        return agent ? withAgent(h, agent, this.config.rules.disk) : h;
      }),
      ...[...agentFor].flatMap(([hostId, agent]) => (knownIds.has(hostId) ? [] : [agent])),
    ];
    return { hosts: sources, guestIds, metricIds, aliases: aliasesByHost(guestIds), canonicalHost };
  }

  /**
   * Saves new system-guest matches. A saved pair is retired when the system now matches another guest, or when both
   * its ids are reported again and no longer match each other. A source that is away proves nothing, so an outage
   * alone keeps the pair.
   */
  private learnAliases(guests: string[], systems: string[], matched: ReadonlyMap<string, string>) {
    const reported = new Set([...guests, ...systems]);
    const add = [...matched].filter((pair) => !this.aliasPairs.has(pair.join('\n')));
    const retire = [...this.aliasPairs.values()].filter(([system, guest]) => {
      const now = matched.get(system);
      if (now !== undefined) return now !== guest;
      return reported.has(system) && reported.has(guest);
    });
    if (!add.length && !retire.length) return;
    this.history.updateHostAliases(add, retire);
    for (const pair of retire) this.aliasPairs.delete(pair.join('\n'));
    for (const pair of add) this.aliasPairs.set(pair.join('\n'), pair);
    this.hostAliases = aliasMap(this.aliasPairs.values());
  }

  /** The keepwatch.yaml mute on the same host or finding as `input`, under any id of that host. */
  configMuteFor(input: MuteInput): Mute | undefined {
    const { findings, mutes } = this.snapshot;
    const finding = input.findingId
      ? [...findings, ...mutes.findings].find(({ id }) => id === input.findingId)
      : undefined;
    const config = activeMutes(configMutes(this.config.mutes), new Date());
    return sameTargetMute(input, config, this.hostAliases, finding);
  }

  private watchMutes(now: Date) {
    clearTimeout(this.muteTimer);
    const wait = nextExpiry(this.snapshot.mutes.mutes, now);
    if (wait === undefined) return;
    this.muteTimer = setTimeout(() => this.publish(new Date()), Math.min(wait + 1000, MAX_DELAY));
    this.muteTimer.unref?.();
  }

  /** Muted findings leave Needs you, alerts and the host count, and are listed under `mutes`. */
  private build(now: Date): Snapshot {
    const raw = this.collect(now);
    const mutes = activeMutes([...configMutes(this.config.mutes), ...this.savedMutes(now)], now);
    if (!mutes.length) return raw;
    const { active, muted } = splitFindings(raw.findings, mutes, this.hostAliases);
    const hostMute = (id: string) => hostMuteFor(id, mutes, this.hostAliases);
    const details = raw.details.map((host) => ({ ...host, muted: hostMute(host.id) }));
    const hosts = raw.hosts.map((host) => ({ ...host, muted: hostMute(host.id) }));
    const counted = hosts.filter((host) => !host.muted);
    return {
      ...raw,
      overview: {
        ...raw.overview,
        findings: active,
        hosts: { up: counted.filter(hostUp).length, total: counted.length },
        hostSummaries: raw.overview.hostSummaries.map((host) => ({ ...host, muted: hostMute(host.id) })),
      },
      hosts,
      details,
      findings: active,
      mutes: { mutes, findings: muted },
    };
  }

  private collect(now: Date): Snapshot {
    const generatedAt = now.toISOString();
    const ignored = this.history.ignoredSuggestions();
    if (this.config.mode === 'demo') {
      const {
        view,
        details,
        services,
        apps: fixture,
        suggestions,
        monitors,
        backups,
        findings,
        collectors,
      } = demoSnapshot(this.set);
      const apps = mergeApps(this.configured, fixture, this.history, []);
      const { findings: _appFindings, ...fleetApps } = this.resolveApps({ services, apps, monitors }, details, now);
      const { on, jobs } = this.demoCloud;
      const withCloud = (item: BackupItem): BackupItem => ({ ...item, cloud: on.get(item.id) ?? item.cloud });
      const items = backups.items.map(withCloud);
      return {
        overview: {
          ...view,
          generatedAt,
          findings,
          offsite: { covered: items.filter(({ cloud }) => cloud).length, total: items.length },
        },
        hosts: view.hostSummaries,
        details: details.map((detail) => ({ ...detail, backups: detail.backups?.map(withCloud) })),
        services,
        apps: { apps, suggestions: visibleSuggestions(suggestions, apps, ignored, details, services) },
        monitors: { monitors, drifts: view.drifts },
        backups: { ...backups, items, jobs: [...jobs, ...backups.jobs] },
        findings,
        collectors,
        mutes: { mutes: [], findings: [] },
        fleetApps,
      };
    }

    const at = epoch(now);
    const parts = [...this.collection.values()];
    const {
      hosts: sources,
      guestIds,
      metricIds,
      aliases,
      canonicalHost,
    } = this.labHosts((id) => this.collection.get(id));
    const links: MetricLinks = { metricIds, aliases };
    this.learnAliases(
      (this.collection.get('proxmox')?.hosts ?? []).map(({ id }) => id),
      (this.collection.get('beszel')?.hosts ?? []).map(({ id }) => id),
      guestIds,
    );
    const services = parts
      .flatMap((part) => part.services ?? [])
      .map((service) => ({
        ...service,
        hostId: guestIds.get(service.hostId) ?? service.hostId,
      }));
    const backupParts = ['proxmox', 'synology'].flatMap((id) => {
      const part = this.collection.get(id)?.backups;
      return part ? [part] : [];
    });
    // Cloud backup state (switches, last sync) is laid over what the collectors report.
    const backups: BackupsView = this.cloud.apply(
      backupParts.length
        ? {
            items: backupParts.flatMap((b) => b.items),
            jobs: backupParts.flatMap((b) => b.jobs),
            destinations: backupParts.flatMap((b) => b.destinations),
          }
        : emptyBackup,
    );
    const checks = this.collection.get('checks')?.checks ?? [];
    const apps = mergeApps(this.configured, [], this.history, checks).map((app) => ({
      ...app,
      hostId: canonicalHost(app.hostId),
    }));
    const appsById = new Map(apps.map((app) => [app.id, app]));
    const activeChecks = checks.filter(
      (check) =>
        !check.appId || apps.some((app) => app.id === check.appId && app.urls.some(({ url }) => url === check.target)),
    );
    const days = recentDays(now, this.config.lab.timezone, 90);
    const monitors: Monitor[] = activeChecks.map(({ appId, certDays: _certDays, downAfter: _downAfter, ...check }) => {
      const app = appId ? appsById.get(appId) : undefined;
      return {
        ...check,
        name: app?.name ?? check.name,
        hostId: app?.hostId ?? canonicalHost(check.hostId) ?? monitorHost(check, sources),
        ...this.history.checks(check.id, days),
        latency24h: nonEmpty(this.history.series(check.id, 'latencyMs', HOUR, 24, at)),
      };
    });
    const details = sources.map((host): HostDetail => {
      const series = (metric: string, step: typeof HOUR | typeof DAY, length: number) =>
        nonEmpty(this.liveSeries(metricSources(host.id, links), metric, step, length, at));
      const hostServices = services.filter(({ hostId }) => host.id === hostId);
      const memory30d = series('memoryPct', DAY, 30);
      const disk30d = series('diskPct', DAY, 30);
      return {
        ...host,
        memory30d,
        disk30d,
        services: hostServices,
        serviceCount: hostServices.length,
        pendingCount: host.pending?.length,
        agentStatus: host.agentReport ? (host.agentReport.fresh ? 'ok' : 'unknown') : undefined,
        backups: backups.items.filter(({ hostId }) => host.id === hostId),
        cpu24h: series('cpu', HOUR, 24),
        disks: host.disks?.map((disk) =>
          disk.empty || disk.badSectors === undefined
            ? disk
            : { ...disk, badSectorHistory: series(`badSectors:${disk.id}`, DAY, 30) },
        ),
        history: {
          cpu: series('cpu', DAY, 30),
          memoryPct: memory30d,
          diskPct: disk30d,
        },
        modem: host.modem && {
          ...host.modem,
          history: {
            uncorrectedPerMin: series('modemUncorrected', HOUR, 24),
            snrMin: series('modemSnrMin', HOUR, 24),
            powerMin: series('modemPowerMin', HOUR, 24),
            powerMax: series('modemPowerMax', HOUR, 24),
          },
        },
      };
    });
    const hosts = details.map(summarize);
    const drifts: Drift[] = [];
    for (const host of details) {
      if (!host.history?.diskPct) continue;
      const drift = linearDrift(host.id, 'diskPct', 'Disk used', '%', host.history.diskPct, 95);
      if (drift) drifts.push(drift);
    }
    for (const monitor of monitors) {
      if (!monitor.hostId) continue;
      const drift = linearDrift(
        monitor.hostId,
        `${monitor.id}:latencyMs`,
        `${monitor.name} latency`,
        ' ms',
        this.history.series(monitor.id, 'latencyMs', DAY, 30, at),
      );
      if (drift) drifts.push(drift);
    }
    const collected = [...this.statuses.values()].every(
      ({ id, status }) => status === 'disabled' || this.collection.has(id),
    );
    const network = buildNetworkView({
      hosts: details,
      services,
      parts: parts.flatMap((part) => (part.network ? [part.network] : [])),
      probe: { running: false },
      backups,
      now,
    });
    const backupEvery = Object.fromEntries(
      backups.items.flatMap((item) => {
        const gaps = (item.schedule ?? '').split(', ').filter(Boolean).map(scheduleSeconds);
        const known = gaps.filter((gap): gap is number => gap !== undefined);
        return known.length && known.length === gaps.length ? [[item.id, Math.min(...known)]] : [];
      }),
    );
    const { findings: appFindings, ...fleetApps } = this.resolveApps({ services, apps, monitors }, details, now);
    const findings = this.history
      .dateFindings(
        [
          ...appFindings,
          ...ruleFindings(details, monitors, backups.items, this.config.rules.disk),
          ...(this.securityChecks?.findings(hosts, now) ?? []),
          // Rising bad sectors compare against the daily value about a week ago.
          ...nasFindings(
            details,
            (hostId, diskId) => this.history.series(hostId, `badSectors:${diskId}`, DAY, 8, at).values[0] ?? undefined,
          ),
          ...modemFindings(details, (id, metric, step, count) => this.history.series(id, metric, step, count, at)),
          ...probeFindings(network),
          ...driftFindings({
            now,
            hosts: details,
            checks: activeChecks.map((check) => ({
              id: check.id,
              name: appsById.get(check.appId ?? '')?.name ?? check.name,
              hostId: monitors.find(({ id }) => id === check.id)?.hostId,
              certDays: check.certDays,
              flips: this.history.checkChanges(check.id, at - DAY),
            })),
            backups: backups.items,
            backupEvery,
            series: (id, metric, step, count) => this.liveSeries(metricSources(id, links), metric, step, count, at),
          }),
          ...networkFindings(network, this.blockedBaseline(network, at)),
          ...this.t3.findings(now.getTime()),
        ],
        generatedAt,
        collected,
      )
      .sort((a, b) => ['crit', 'warn', 'info'].indexOf(a.severity) - ['crit', 'warn', 'info'].indexOf(b.severity));
    const suggestions = visibleSuggestions(
      parts.flatMap((part) => part.suggestions ?? []),
      apps,
      ignored,
      details,
      services,
    );
    return {
      overview: {
        mode: 'live',
        generatedAt,
        hosts: { up: hosts.filter(hostUp).length, total: hosts.length },
        offsite: { covered: backups.items.filter(({ cloud }) => cloud).length, total: backups.items.length },
        findings,
        drifts,
        groups: groups(hosts),
        hostSummaries: hosts,
        hosts24h: nonEmpty(this.history.series('lab', 'hostsUp', HOUR, 24, at)),
      },
      hosts,
      details,
      services,
      apps: { apps, suggestions },
      monitors: { monitors, drifts },
      backups,
      findings,
      collectors: [...this.statuses.values()],
      mutes: { mutes: [], findings: [] },
      fleetApps,
      metricIds,
      aliases,
    };
  }
}
