/**
 * Keepwatch API contract, phase 2: network (map, exposure, firewall, traffic) and logs. Same conventions as types.ts.
 */
import type { AppAuth, Series, Severity, Status } from './types';

/* ------------------------------------------------------------------ map */

export type NodeKind =
  | 'internet'
  | 'modem'
  | 'router'
  | 'hypervisor'
  | 'vm'
  | 'lxc'
  | 'nas'
  | 'device'
  | 'cloud'
  | 'storage';

export interface TopologyNode {
  id: string;
  label: string;
  kind: NodeKind;
  /** Host this node represents, when it is one. */
  hostId?: string;
  /** Group container (a hypervisor holds its guests). */
  parentId?: string;
  status: Status;
  /** Listening ports worth showing on the node (most relevant first). */
  ports?: number[];
  /** Optional layout hint for a stable hand-placed map: column (0 = internet side) and row. */
  lane?: number;
  row?: number;
}

export interface TopologyEdge {
  id: string;
  from: string;
  to: string;
  /** Ports as shown ("443", "5173–5199", "any"). */
  ports: string;
  allowed: boolean;
  /** Bytes over the last 24 h, when known. */
  bytes24h?: number;
  /** How it is allowed: "router forward", "LAN", "outbound"… */
  via?: string;
  /** What blocks it, when not allowed. */
  blockedBy?: string;
  /** Blocked attempts in the last 24 h. */
  attempts24h?: number;
  /** The target is down. */
  down?: boolean;
}

/* ------------------------------------------------------------- exposure */

export interface ProbeResult {
  /** open: something answers; no-answer: forwarded but nothing behind it; closed/filtered as seen from outside. */
  state: 'open' | 'no-answer' | 'closed' | 'filtered';
  at: string;
  /** Short evidence lines ("TLS ok", "9 hostnames answer", "preview-a: 200, no login"). */
  detail: string[];
}

export interface VirtualHost {
  host: string;
  upstream: string;
  login: boolean;
  /** Public on purpose (a status page). */
  publicOk?: boolean;
}

export interface PortForward {
  id: string;
  externalPort: number;
  protocol: 'tcp' | 'udp';
  targetHostId?: string;
  targetIp?: string;
  targetPort: number;
  service?: string;
  source: 'router' | 'upnp' | 'config';
  addedBy?: string;
  auth?: AppAuth;
  risk: Status;
  probe?: ProbeResult;
  /** Hostnames served behind this port (reverse proxy), when known. */
  vhosts?: VirtualHost[];
}

/* ------------------------------------------------------------- firewall */

export interface FirewallRule {
  id: string;
  where: 'router' | 'hypervisor' | 'host';
  hostId?: string;
  direction: 'in' | 'out';
  action: 'allow' | 'deny';
  from: string;
  to: string;
  port: string;
  hits24h?: number;
  note?: string;
  /** Needs a look (e.g. opened by UPnP). */
  flag?: Status;
}

/* -------------------------------------------------------------- traffic */

export interface SecurityEvent {
  id: string;
  time: string;
  severity: Severity;
  kind: 'probe' | 'scan' | 'blocked' | 'upnp' | 'device' | 'dns' | 'login' | 'other';
  /** ≤ 6 words. */
  title: string;
  /** ≤ 6 words: what Keepwatch concluded. */
  verdict: string;
  hostId?: string;
}

export interface TrafficView {
  wan: { ip?: string; inBytes24h?: number; outBytes24h?: number; in?: Series; out?: Series };
  talkers: { hostId: string; inBytes: number; outBytes: number }[];
  blocked: { kind: string; count: number }[];
  events: SecurityEvent[];
}

export interface NetworkView {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  forwards: PortForward[];
  probe?: { lastRunAt?: string; running: boolean };
  firewall: FirewallRule[];
  traffic: TrafficView;
}

/* ----------------------------------------------------------------- logs */

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogLine {
  id: string;
  time: string;
  hostId: string;
  source: string;
  level: LogLevel;
  message: string;
}

export interface LogsView {
  lines: LogLine[];
  /** Counts per bucket, oldest first, over the query window. */
  histogram: { stepSeconds: number; buckets: { info: number; warn: number; error: number }[] };
  /** True when more lines exist than returned. */
  more: boolean;
}

/** Query string for GET /api/logs: q (text), host (id), level (min level), before (ISO), limit (≤ 500). */
export interface LogsQuery {
  q?: string;
  host?: string;
  level?: LogLevel;
  before?: string;
  limit?: number;
}

/* ------------------------------------------------------------------ api */

export interface NetworkRoutes {
  'GET /api/network': NetworkView;
  'POST /api/network/probe': { started: boolean };
  'GET /api/logs': LogsView;
}
