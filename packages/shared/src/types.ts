/**
 * Keepwatch API contract (phase 1). The server returns these shapes from /api/*; the web app and the MCP server read
 * them. Change this file only through the lead: both apps build against it.
 *
 * Conventions: ids are stable strings; times are ISO 8601 strings; sizes are bytes; percentages are 0..100; series
 * are evenly spaced samples, oldest first, with `stepSeconds` describing the spacing.
 */

export type Status = 'ok' | 'warn' | 'crit' | 'down' | 'unknown';
export type Severity = 'info' | 'warn' | 'crit';

export interface Series {
  stepSeconds: number;
  /** Oldest first. `null` = no sample (collector was down or the host was off). */
  values: (number | null)[];
}

/** How far back a history chart reaches. */
export type HistoryRange = '24h' | '7d' | '30d' | '90d' | '1y';

/** Metrics that `GET /api/metrics` serves: host load and usage, monitor latency, lab hosts up. */
export type HistoryMetric = 'cpu' | 'memoryPct' | 'diskPct' | 'latencyMs' | 'hostsUp';

/**
 * A series over a chosen range. `values` are bucket averages; `min` and `max` (same length) keep the extremes of each
 * bucket, so short spikes survive downsampling. The server picks the step from the range and retention.
 */
export interface RangeSeries extends Series {
  range: HistoryRange;
  min: (number | null)[];
  max: (number | null)[];
}

export interface Usage {
  used: number;
  total: number;
}

/* ------------------------------------------------------------------ hosts */

export type HostKind = 'hypervisor' | 'vm' | 'lxc' | 'nas' | 'router' | 'modem' | 'device';

/** A local network interface the agent reported: name, one address, and the MAC when the OS gives one. */
export interface HostInterface {
  name: string;
  ip: string;
  mac?: string;
}

export interface HostSummary {
  id: string;
  name: string;
  kind: HostKind;
  status: Status;
  /** Why it isn't ok, short ("Disk 91%"). */
  reason?: string;
  ip?: string;
  /** Local interfaces from keepwatch-agent. */
  interfaces?: HostInterface[];
  /** Parent host id (a VM's hypervisor). */
  parentId?: string;
  /** Proxmox VMID for guests. */
  vmid?: number;
  os?: string;
  model?: string;
  uptimeSeconds?: number;
  cpuPct?: number;
  memory?: Usage;
  disk?: Usage;
  /** Last 24 h CPU, for sparklines. */
  cpu24h?: Series;
  /** Daily utilization and counts for comparing hosts without fetching each detail. */
  memory30d?: Series;
  disk30d?: Series;
  serviceCount?: number;
  pendingCount?: number;
  agentStatus?: 'ok' | 'unknown';
  tags?: string[];
  /** Set while the host is muted: its findings stay out of Needs you and alerts. */
  muted?: Mute;
}

export interface StoragePool {
  id: string;
  name: string;
  type: string;
  usage: Usage;
  status: Status;
}

export interface PendingChange {
  hostId: string;
  /** Short human label: "Memory 6 → 8 GB". */
  label: string;
  /** Raw key/value from the hypervisor, for the detail view. */
  key: string;
  from?: string;
  to?: string;
}

export interface Disk {
  id: string;
  slot?: string;
  model?: string;
  sizeBytes?: number;
  status: Status;
  tempC?: number;
  powerOnHours?: number;
  /** SMART reallocated + pending sectors. */
  badSectors?: number;
  /** Included in the total above when SMART reports a pending count. */
  pendingSectors?: number;
  badSectorHistory?: Series;
  empty?: boolean;
}

export interface HostDetail extends HostSummary {
  /** Bounded metadata only. Never include raw agent payloads or log messages. */
  agentReport?: {
    receivedAt: string;
    intervalSeconds: number;
    version: string;
    fresh: boolean;
    containers?: number;
    sockets?: number;
    rules?: number;
    disks?: number;
    journalLines?: number;
    skipped: string[];
  };
  /** Disk used, in percent, from a source that reports no byte counts. Only set when `disk` is not. */
  diskPct?: number;
  pools?: StoragePool[];
  disks?: Disk[];
  /** e.g. "RAID 0" with a status when it has no redundancy. */
  volumes?: { id: string; name: string; layout?: string; redundancy: boolean; usage: Usage; status: Status }[];
  pending?: PendingChange[];
  services?: ServiceSummary[];
  /** 30-day daily history. */
  history?: { cpu?: Series; memoryPct?: Series; diskPct?: Series };
  backups?: BackupItem[];
  snapshots?: { name: string; time: string; description?: string }[];
  /** Cable modem signal and provisioning (modem collector). */
  modem?: ModemView;
}

/* ------------------------------------------------------------------ modem */

export interface ModemChannel {
  /** Stable key: "down:5", "up:1", "ofdm:0", "ofdma:1". */
  id: string;
  direction: 'down' | 'up';
  type: 'sc-qam' | 'ofdm' | 'ofdma';
  /** Channel id as the modem reports it. */
  channel: string;
  frequencyHz?: number;
  /** "256QAM", "4K FFT"… */
  modulation?: string;
  /** Receive power (downstream) or transmit power (upstream). */
  powerDbmv?: number;
  snrDb?: number;
  /** Codeword counters since the modem started. */
  corrected?: number;
  uncorrected?: number;
  /** OFDM: PLC, NCP and MDC1 all locked. */
  locked?: boolean;
  status: Status;
}

export interface ModemView {
  /** Driver that read it ("hitron"). */
  driver: string;
  channels: ModemChannel[];
  /** Provisioning steps in order; `ok` false when the step did not succeed. */
  provisioning: { step: string; value: string; ok: boolean }[];
  /** Modem to router link, short ("Up · 1000Mbps Full"). */
  link?: string;
  /** Channels seen in the last 24 h that are missing now. */
  lost: string[];
  /** Downstream codewords per minute since the previous run, all channels. */
  correctedPerMin?: number;
  uncorrectedPerMin?: number;
  /** 24 h hourly history, oldest first (filled by the server). */
  history?: { uncorrectedPerMin?: Series; snrMin?: Series; powerMin?: Series; powerMax?: Series };
}

/* --------------------------------------------------------------- services */

export interface PortBinding {
  /** Host port (what you connect to). */
  port: number;
  protocol: 'tcp' | 'udp';
  /** True when the router forwards it to the internet (phase 2 fills this from the router collector). */
  public?: boolean;
}

export interface ServiceSummary {
  id: string;
  hostId: string;
  name: string;
  image?: string;
  /** Docker Compose project and service labels, when the agent reports them. */
  composeProject?: string;
  composeService?: string;
  /** The Compose project's folder, when the agent reports it (`inventory.compose_dirs`). */
  composeDir?: string;
  state: 'running' | 'exited' | 'restarting' | 'paused' | 'unknown';
  ports: PortBinding[];
  cpuPct?: number;
  memoryBytes?: number;
  restarts?: number;
  startedAt?: string;
  source: 'docker' | 'beszel' | 'agent' | 'config' | 'demo';
}

/* ------------------------------------------------------------------- apps */

export type AppUrlKind = 'lan' | 'tailnet' | 'public';

export interface AppUrl {
  kind: AppUrlKind;
  url: string;
}

export type AppAuth = 'login' | 'public' | 'none' | 'whitelist' | 'unknown';
export type AppSource = 'config' | 'nginx' | 'docker' | 'dns' | 'proxmox' | 'builder' | 'demo';

export interface App {
  id: string;
  name: string;
  group: string;
  /** Short key the UI maps to a glyph ("plex", "home", "proxy"); unknown keys get a monogram. */
  icon?: string;
  /** Icon tile colour (#RRGGBB). */
  tint?: string;
  urls: AppUrl[];
  hostId?: string;
  port?: number;
  status: Status;
  responseMs?: number;
  auth: AppAuth;
  /** Days until the TLS certificate of the public URL expires. */
  certDays?: number;
  source: AppSource;
  pinned: boolean;
  /** Short warning ("open without login"). */
  flag?: string;
  note?: string;
}

export interface AppSuggestion {
  id: string;
  name: string;
  hostId?: string;
  port?: number;
  url?: string;
  source: AppSource;
  why: string;
}

/* --------------------------------------------------------------- monitors */

export interface Monitor {
  id: string;
  name: string;
  kind: 'http' | 'tcp' | 'ping';
  target: string;
  hostId?: string;
  status: Status;
  /** Percent over the last 30 days. */
  uptime30d?: number;
  responseMs?: number | null;
  /** Last 90 days, oldest first: 'u' up, 'd' degraded, 'x' down, '-' no data. */
  days: string;
  latency24h?: Series;
}

export interface Drift {
  id: string;
  hostId: string;
  metric: string;
  unit: string;
  direction: 'worse' | 'better';
  now: number;
  series: Series;
  /** Days until the threshold is crossed, when projected. */
  etaDays?: number;
  threshold?: number;
  label: string;
}

/* ---------------------------------------------------------------- backups */

export interface BackupItem {
  id: string;
  name: string;
  group: string;
  hostId?: string;
  vmid?: number;
  sizeBytes?: number;
  /** Where copies live: e.g. ["sas pool"]; empty = no local copy. */
  localCopies: string[];
  cloud: boolean;
  lastGood?: string;
  status: Status;
  /** Last 14 nights, oldest first: '1' copied, '0' not. */
  nights: string;
  /** True when it only lives on storage without redundancy. */
  noRedundancy?: boolean;
  /** Calendar spec(s) of the jobs that cover it, comma-separated ("sat 03:00, 02:00"). */
  schedule?: string;
  /** Listed for cloud backup in config, so its cloud switch works (runbook `cloud-backup`). */
  cloudReady?: boolean;
  note?: string;
}

export interface BackupJob {
  id: string;
  time: string;
  item: string;
  destination: string;
  sizeBytes?: number;
  durationSeconds?: number;
  status: 'ok' | 'failed' | 'running';
  note?: string;
}

export interface BackupDestination {
  id: string;
  name: string;
  kind: 'cloud' | 'nas' | 'pve-storage' | 'other';
  usage: Usage;
  note?: string;
}

export interface BackupsView {
  items: BackupItem[];
  jobs: BackupJob[];
  destinations: BackupDestination[];
}

/* ------------------------------------------------------------ findings */

export interface Finding {
  id: string;
  /** Changes when an ongoing finding contains new issues that warrant another notification. */
  notificationRevision?: string;
  severity: Severity;
  /** ≤ 5 words ("Disk 2 wearing out"). */
  title: string;
  hostId?: string;
  since?: string;
  source: 'rule' | 'probe' | 'assistant';
  /** Evidence the finding is based on, short labels. */
  basedOn: string[];
  /** A specific drift that supports this finding, when available. */
  driftId?: string;
  /** Page + id the UI opens for it. */
  /** `application`: a Fleet map application's page (`/applications/:id`); `app`: the launcher; `unversioned`: the App map's "Not in git" list. */
  link?: {
    page: 'host' | 'app' | 'application' | 'unversioned' | 'backups' | 'monitors' | 'network' | 'security';
    id?: string;
  };
}

/* ---------------------------------------------------------------- mutes */

/** Silences one finding, or every finding of one host, until `until` or until unmuted. */
export interface Mute {
  /** `host:<hostId>` or `finding:<findingId>`. */
  id: string;
  hostId?: string;
  findingId?: string;
  /** When the mute ends. Unset: until unmuted. */
  until?: string;
  /** Short reason ("Unplugged on purpose"). */
  note?: string;
  /** When it was set. Config mutes have none. */
  at?: string;
  /** From `mutes` in keepwatch.yaml: change it there. */
  config?: boolean;
}

export type MutedFinding = Finding & { muteId: string };

export interface MutesView {
  mutes: Mute[];
  /** Current findings a mute hides. */
  findings: MutedFinding[];
}

export interface MuteInput {
  hostId?: string;
  findingId?: string;
  until?: string;
  note?: string;
}

/* ----------------------------------------------------------- collectors */

export interface CollectorStatus {
  id: string;
  name: string;
  kind: string;
  target?: string;
  intervalSeconds: number;
  lastRunAt?: string;
  lastDurationMs?: number;
  status: 'ok' | 'warn' | 'error' | 'disabled';
  error?: string;
  /** Short summary of what it found ("1 host · 7 guests"). */
  items?: string;
}

/* -------------------------------------------------------------- overview */

export interface OverviewView {
  mode: 'live' | 'demo';
  generatedAt: string;
  hosts: { up: number; total: number };
  offsite: { covered: number; total: number };
  ports?: { ok: number; total: number };
  findings: Finding[];
  drifts: Drift[];
  hosts24h?: Series;
  /** Hosts grouped for the "rooms" tiles: hypervisor guests, storage, network. */
  groups: { id: string; name: string; hostIds: string[] }[];
  hostSummaries: HostSummary[];
}

/* ----------------------------------------------------------------- events */

/** Server-sent events on /api/events. */
export type KeepwatchEvent =
  | {
      type: 'snapshot';
      at: string;
      changed: (
        | 'hosts'
        | 'services'
        | 'apps'
        | 'monitors'
        | 'backups'
        | 'findings'
        | 'collectors'
        | 'network'
        | 'security'
        | 'logs'
        | 'actions'
        | 'assistant'
        | 'agents'
      )[];
    }
  | { type: 'collector'; at: string; status: CollectorStatus };

/* -------------------------------------------------------------------- api */

export interface ApiRoutes {
  'POST /api/auth/login': { ok: true };
  'POST /api/auth/logout': { ok: true };
  'GET /api/auth/me': { configured: boolean; authenticated: true };
  'GET /api/overview': OverviewView;
  'GET /api/hosts': HostSummary[];
  'GET /api/hosts/:id': HostDetail;
  'GET /api/hosts/:id/inventory': import('./fleet').HostInventory;
  'GET /api/services': ServiceSummary[];
  'GET /api/apps': { apps: App[]; suggestions: AppSuggestion[] };
  'POST /api/apps': App;
  'PATCH /api/apps/:id': App;
  'POST /api/apps/suggestions/:id/accept': App;
  'POST /api/apps/suggestions/:id/ignore': { ok: true };
  'GET /api/monitors': { monitors: Monitor[]; drifts: Drift[] };
  /** `?id=<host or monitor id>&metric=<HistoryMetric>&range=<HistoryRange>` (range defaults to 24h). */
  'GET /api/metrics': RangeSeries;
  'GET /api/backups': BackupsView;
  'GET /api/security': import('./security').SecurityView;
  'POST /api/security/scan': { started: boolean };
  'GET /api/findings': Finding[];
  'GET /api/mutes': MutesView;
  'POST /api/mutes': Mute;
  'GET /api/inventory': import('./fleet').InventoryState;
  'GET /api/fleet/apps': import('./fleet').FleetAppsState;
  'GET /api/code/unversioned': import('./fleet').UnversionedState;
  'GET /api/fleet/apps/:id': import('./fleet').FleetAppView;
  'GET /api/t3/environments': Pick<import('./t3').T3View, 'servers' | 'environments'>;
  'GET /api/t3/projects': Pick<import('./t3').T3View, 'projects'>;
  'GET /api/inventory/history/:revision': import('./fleet').FleetInventory;
  'POST /api/inventory/import': import('./fleet').FleetInventory;
  'POST /api/inventory': import('./fleet').InventoryState;
  'GET /api/inventory/proposals': { proposals: import('./fleet').InventoryProposal[] };
  'POST /api/inventory/proposals/:id/approve': { ok: true };
  'POST /api/inventory/proposals/:id/dismiss': { ok: true };
  'DELETE /api/mutes/:id': { ok: true };
  'GET /api/collectors': CollectorStatus[];
  'GET /api/health': {
    ok: true;
    version: string;
    mode: 'live' | 'demo' /** Demo scenario, in demo mode. */;
    set?: 'typical' | 'incident';
  };
  'GET /api/notify': NotifyView;
  /** Owner only. Sends a test to every channel now. */
  'POST /api/notify/test': NotifyResult;
}

/* ----------------------------------------------------------- notifications */

export type NotifyChannelKind = 'ntfy' | 'discord' | 'webhook' | 'pushover';

export interface NotifyChannelResult {
  kind: NotifyChannelKind;
  host?: string;
  ok: boolean;
  /** Short code ("HTTP 403", "Timed out"), never a URL or secret. */
  error?: string;
}

export interface NotifyResult {
  at: string;
  test: boolean;
  ok: boolean;
  channels: NotifyChannelResult[];
}

export interface NotifyView {
  enabled: boolean;
  minSeverity: Severity;
  approvals: boolean;
  resolved: boolean;
  quietHours?: string;
  /** Kind and host only, never a topic, path or secret. */
  channels: { kind: NotifyChannelKind; host?: string }[];
  last?: NotifyResult;
}
