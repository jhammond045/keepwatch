/**
 * What the agent sends to `POST /api/agent/report`. The server validates it with `agentReport` in
 * apps/server/src/collectors/agent.ts (a contract test keeps the two in step). Summaries only: no env, no command
 * lines, no secret values.
 */

export type Protocol = 'tcp' | 'udp';
export type Source = 'docker' | 'sockets' | 'firewall' | 'journal' | 'smart' | 'metrics';

export interface Container {
  id: string;
  name: string;
  image?: string;
  composeProject?: string;
  composeService?: string;
  state: string;
  ports: { port: number; protocol: Protocol; ip?: string }[];
}

export interface Listening {
  protocol: Protocol;
  port: number;
  /** Process name only (from ss), never its command line. */
  process?: string;
  /** Bound to loopback addresses only. */
  loopback: boolean;
  /** Distinct remote addresses with an established connection to this port. */
  peers?: string[];
}

export interface FirewallSummary {
  backend: 'nft' | 'iptables' | 'pf' | 'alf';
  rules: {
    chain: string;
    direction: 'in' | 'out';
    action: 'allow' | 'deny';
    from: string;
    to: string;
    port: string;
    note?: string;
  }[];
}

export interface JournalLine {
  /** Hash of the journal cursor: stable, so a resend doesn't duplicate. */
  id: string;
  time: string;
  priority: number;
  unit?: string;
  message: string;
}

export interface SmartDisk {
  device: string;
  model?: string;
  sizeBytes?: number;
  passed?: boolean;
  reallocated?: number;
  pending?: number;
  mediaErrors?: number;
  tempC?: number;
  powerOnHours?: number;
}

export interface Filesystem {
  mount: string;
  type: string;
  /** Bytes. `total` is used + available, so the percentage matches `df` (root's reserved blocks count as full). */
  used: number;
  total: number;
}

export interface HostMetrics {
  /** Busy share of all CPUs since the previous report (or over one second for the first). */
  cpuPct?: number;
  cpus?: number;
  /** Bytes. Used is total minus what the kernel says is available. */
  memory?: { used: number; total: number };
  /** 1, 5 and 15 minute load averages. */
  load?: [number, number, number];
  uptimeSeconds?: number;
  /** Local disk file systems only: no tmpfs, overlay, squashfs, network or pseudo file systems. */
  filesystems?: Filesystem[];
}

export interface AgentReport {
  hostId: string;
  hostname?: string;
  interfaces?: { name: string; ip: string; mac?: string }[];
  at: string;
  agent: string;
  intervalSeconds: number;
  containers?: Container[];
  listening?: Listening[];
  firewall?: FirewallSummary;
  journal?: JournalLine[];
  disks?: SmartDisk[];
  metrics?: HostMetrics;
  skipped?: { source: Source; reason: string }[];
}

export const maxReportBytes = 256 * 1024;

const size = (report: AgentReport) => new TextEncoder().encode(JSON.stringify(report)).byteLength;

const half = <T>(list: T[] | undefined) => list?.slice(0, list.length >> 1);

/** Trims the report below the server's size cap: oldest journal lines first, then halves the longest list. */
export function fitReport(report: AgentReport, max = maxReportBytes - 4096): AgentReport {
  const next = { ...report };
  while (size(next) > max) {
    if (next.journal?.length) {
      next.journal = next.journal.slice(Math.ceil(next.journal.length / 2));
      continue;
    }
    const lengths = {
      interfaces: next.interfaces?.length ?? 0,
      firewall: next.firewall?.rules.length ?? 0,
      listening: next.listening?.length ?? 0,
      containers: next.containers?.length ?? 0,
      disks: next.disks?.length ?? 0,
      filesystems: next.metrics?.filesystems?.length ?? 0,
    };
    const [key, length] = Object.entries(lengths).sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    if (length <= 1) break;
    if (key === 'firewall' && next.firewall)
      next.firewall = { ...next.firewall, rules: half(next.firewall.rules) ?? [] };
    if (key === 'interfaces') next.interfaces = half(next.interfaces);
    if (key === 'listening') next.listening = half(next.listening);
    if (key === 'containers') next.containers = half(next.containers);
    if (key === 'disks') next.disks = half(next.disks);
    if (key === 'filesystems' && next.metrics)
      next.metrics = { ...next.metrics, filesystems: half(next.metrics.filesystems) };
  }
  return next;
}
