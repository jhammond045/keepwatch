import type {
  AgentsView,
  App,
  AppSuggestion,
  BackupsView,
  FirewallRule,
  HostDetail,
  LogLine,
  Monitor,
  NetworkView,
  PortForward,
  SecurityEvent,
  ServiceSummary,
  TopologyEdge,
  TrafficView,
} from '@keepwatch/shared';
import type { ProxyVhost } from '../network';
import type { DiskThresholds } from '../rules';
import type { CheckChange, CheckSample, MetricSample } from '../store/db';

export interface Discovery extends AppSuggestion {
  upstream?: string;
}

export interface CheckResult extends Monitor {
  appId?: string;
  certDays?: number;
  /** Failed probes in a row before this check counts as down (`rules.checks.down_after` or the check's own). */
  downAfter?: number;
}

/** Network facts a collector found. The network model (src/network.ts) merges every collector's part into NetworkView. */
export interface NetworkPart {
  forwards?: PortForward[];
  firewall?: FirewallRule[];
  /** Edges the collector can vouch for (e.g. reverse-proxy upstreams, NFS mounts). */
  edges?: TopologyEdge[];
  wan?: TrafficView['wan'];
  talkers?: TrafficView['talkers'];
  blocked?: TrafficView['blocked'];
  events?: SecurityEvent[];
  /** Outside probe results keyed by external port. */
  probes?: Record<number, NonNullable<PortForward['probe']>>;
  /** Hostnames a reverse proxy serves (attached to forwards that land on the proxy). */
  vhosts?: ProxyVhost[];
}

export interface Collection {
  hosts?: HostDetail[];
  services?: ServiceSummary[];
  suggestions?: Discovery[];
  checks?: CheckResult[];
  backups?: BackupsView;
  network?: NetworkPart;
  agents?: AgentsView;
  /** New log lines since the last run (the log store keeps history). */
  logs?: LogLine[];
  metrics?: MetricSample[];
  hourly?: MetricSample[];
  checkSamples?: CheckSample[];
  /** Confirmed up/down changes of uptime checks, for flapping and restarts. */
  checkChanges?: CheckChange[];
  /** Called once the history above is written. */
  saved?: () => void;
  warning?: string;
  items?: string;
}

export interface CollectorContext {
  now: Date;
  signal: AbortSignal;
  hosts(): HostDetail[];
  apps(): App[];
  /** When a disk counts as full (`rules.disk`); the defaults apply when absent. */
  disk?: DiskThresholds;
  /** The network as currently known (forwards, vhosts…), e.g. for the outside probe. */
  network?(): NetworkView;
}

export interface Collector {
  id: string;
  name: string;
  kind: string;
  intervalSeconds: number;
  /** A persistent collector can resume its schedule instead of repeating work on restart. */
  nextRunAt?(): number;
  run(ctx: CollectorContext): Promise<Collection>;
}

/** Safe status text that deliberately does not include response bodies, paths or credentials. */
export class CollectorError extends Error {}
