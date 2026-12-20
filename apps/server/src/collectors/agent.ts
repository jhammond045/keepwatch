/**
 * keepwatch-agent reports (phase 2b). Agents push `POST /api/agent/report` with a per-host bearer token
 * (agent-tokens.ts). The server validates the report, keeps the latest one per host in memory, and the `agent`
 * collector maps them to a Collection: services (containers + listening sockets), host firewall rules, journal lines,
 * SMART disks, host usage (CPU, memory, disk, uptime) with its history, and edges from known peers. Reports hold summaries only: no env, command lines or secret values.
 */
import type {
  Disk,
  FirewallRule,
  HostDetail,
  LogLine,
  PortBinding,
  ServiceSummary,
  Status,
  StoragePool,
  TopologyEdge,
  Usage,
} from '@keepwatch/shared';
import { z } from 'zod';
import { agentHost, listAgentTokens } from '../agent-tokens';
import { agentHostId } from '../auth';
import { type DiskThresholds, diskCheck, diskReason, diskStatus } from '../rules';
import type { MetricSample } from '../store/db';
import { readCapped } from './http';
import { hostMetrics } from './metrics';
import type { Collection, Collector } from './types';

export const maxReportBytes = 256 * 1024;
/** Intake limits: one report in flight per host, `maxInFlight` overall, `maxHosts` retained hosts. */
export const maxInFlight = 8;
export const maxHosts = 256;
const readDeadlineMs = 10_000;

const text = (max: number) => z.string().max(max);
const port = z.number().int().min(1).max(65535);
const protocol = z.enum(['tcp', 'udp']);
const address = text(64);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const bytes = z.object({ used: count, total: count });
const load = z.number().nonnegative().max(1_000_000);
/** An absolute path with no `..`, newline or NUL. */
const folder = z
  .string()
  .max(512)
  .regex(/^\/[^\0\r\n]*$/)
  .refine((value) => !value.split('/').includes('..'));
const unitName = z
  .string()
  .max(204)
  .regex(/^[\w@.:\\-]+\.(?:service|timer)$/);

/** A login name as the agent sends it (`inventory.user_units`). */
const loginName = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);

/** Opt-in inventory (agent `inventory:`). Only `at` and `hash` when nothing changed since the server last took it. */
export const agentInventory = z.object({
  at: z.iso.datetime({ offset: true }),
  hash: z.string().regex(/^[a-f0-9]{16,64}$/),
  roots: z.array(folder).max(32).optional(),
  units: z
    .array(
      z.object({
        name: unitName,
        scope: z.enum(['system', 'user']),
        user: loginName.optional(),
        state: text(20),
        sub: text(20).optional(),
        enabled: text(20).optional(),
        workingDirectory: folder.optional(),
        exec: folder.optional(),
        triggers: unitName.optional(),
      }),
    )
    .max(400)
    .optional(),
  unitUsers: z.array(loginName).max(32).optional(),
  locations: z
    .array(
      z.object({
        path: folder,
        root: folder,
        git: z.boolean(),
        marker: z
          .string()
          .regex(/^[\w.:@/-]{1,180}$/)
          .refine((value) => !value.split('/').includes('..'))
          .optional(),
        rootCommit: z
          .string()
          .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
          .optional(),
        remote: z
          .string()
          .max(200)
          .regex(/^[\w.-]+(?:\/[\w.@~+-]+)+$/)
          .optional(),
        branch: text(120).optional(),
        lastCommit: z.iso.datetime({ offset: true }).optional(),
        /** Null: not checked (the agent never runs `git status` as root). */
        dirty: z.boolean().nullable().optional(),
      }),
    )
    .max(500)
    .optional(),
  truncated: z.boolean().optional(),
  skipped: z
    .array(z.object({ source: z.enum(['units', 'locations', 'git']), reason: text(120) }))
    .max(10)
    .optional(),
});
export type AgentInventory = z.infer<typeof agentInventory>;

export const agentReport = z.object({
  hostId: agentHostId,
  hostname: text(128).optional(),
  interfaces: z
    .array(
      z.object({
        name: text(128).min(1),
        ip: z.union([z.ipv4(), z.ipv6()]),
        mac: z
          .string()
          .regex(/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i)
          .optional(),
      }),
    )
    .max(64)
    .optional(),
  at: z.iso.datetime({ offset: true }),
  agent: text(40),
  intervalSeconds: z.number().int().min(10).max(86_400),
  containers: z
    .array(
      z.object({
        id: text(64),
        name: text(128),
        image: text(256).optional(),
        composeProject: text(128)
          .regex(/^[a-zA-Z0-9_.-]+$/)
          .optional(),
        composeService: text(128)
          .regex(/^[a-zA-Z0-9_.-]+$/)
          .optional(),
        composeDir: folder.optional(),
        state: text(20),
        ports: z.array(z.object({ port, protocol, ip: address.optional() })).max(100),
      }),
    )
    .max(300)
    .optional(),
  listening: z
    .array(
      z.object({
        protocol,
        port,
        process: text(32).optional(),
        loopback: z.boolean(),
        /** Distinct remote addresses with an established connection to this port. */
        peers: z.array(address).max(32).optional(),
      }),
    )
    .max(500)
    .optional(),
  firewall: z
    .object({
      backend: z.enum(['nft', 'iptables', 'pf', 'alf']),
      rules: z
        .array(
          z.object({
            chain: text(64),
            direction: z.enum(['in', 'out']),
            action: z.enum(['allow', 'deny']),
            from: address,
            to: address,
            port: text(64),
            note: text(80).optional(),
          }),
        )
        .max(300),
    })
    .optional(),
  journal: z
    .array(
      z.object({
        id: z.string().regex(/^[\w-]{1,64}$/),
        time: z.iso.datetime({ offset: true }),
        priority: z.number().int().min(0).max(7),
        unit: text(128).optional(),
        message: text(500),
      }),
    )
    .max(200)
    .optional(),
  disks: z
    .array(
      z.object({
        device: text(64),
        model: text(128).optional(),
        sizeBytes: count.optional(),
        passed: z.boolean().optional(),
        reallocated: count.optional(),
        pending: count.optional(),
        mediaErrors: count.optional(),
        tempC: z.number().min(-40).max(150).optional(),
        powerOnHours: count.optional(),
      }),
    )
    .max(64)
    .optional(),
  /** Host usage. Bytes for memory and file systems. */
  metrics: z
    .object({
      cpuPct: z.number().min(0).max(100).optional(),
      cpus: z.number().int().min(1).max(4096).optional(),
      memory: bytes.optional(),
      load: z.tuple([load, load, load]).optional(),
      uptimeSeconds: count.optional(),
      /** Each mount once, and never more used than total. */
      filesystems: z
        .array(
          z
            .object({ mount: text(128), type: text(32), used: count, total: count })
            .refine((fs) => fs.used <= fs.total, 'used is over total'),
        )
        .max(32)
        .refine((list) => new Set(list.map((fs) => fs.mount)).size === list.length, 'mount listed twice')
        .optional(),
    })
    .optional(),
  /** Sources the agent could not read this round, with a short reason ("not installed", "permission denied"). */
  skipped: z
    .array(
      z.object({ source: z.enum(['docker', 'sockets', 'firewall', 'journal', 'smart', 'metrics']), reason: text(120) }),
    )
    .max(10)
    .optional(),
  inventory: agentInventory.optional(),
});

export type AgentReport = z.infer<typeof agentReport>;

/**
 * Where inventories go (`InventoryStore.recordHostInventory`). `unknown`: a hash-only inventory whose hash isn't the
 * stored one, so the agent is asked to send it whole.
 */
export type InventorySink = (
  hostId: string,
  inventory: AgentInventory,
  now: number,
) => 'stored' | 'unchanged' | 'unknown';

interface Entry {
  report: AgentReport;
  receivedAt: number;
  /** Journal lines not yet handed to the log store. */
  logs: AgentReport['journal'];
}

type Refusal = { status: 429 | 503; error: string; retryAfter?: number };

/**
 * Latest report per host plus intake limits: a per-host rate limit, one report in flight per host, `maxInFlight`
 * overall and at most `maxHosts` retained hosts. In memory: a restart waits for the next push.
 */
export class AgentInbox {
  private readonly entries = new Map<string, Entry>();
  private readonly attempts = new Map<string, number>();
  private readonly inFlight = new Set<string>();

  /** `minGapMs`: half the server's agent interval. `inventory` keeps each host's inventory (it isn't kept here). */
  constructor(
    private readonly minGapMs = 15_000,
    private readonly inventory?: InventorySink,
  ) {}

  /** Rate check, then a per-host and a global slot. Call the returned `release` when the request is done. */
  admit(hostId: string, now: number): { release: () => void } | Refusal {
    const last = this.attempts.get(hostId);
    if (last !== undefined && now - last < this.minGapMs)
      return { status: 429, error: 'Too many reports', retryAfter: Math.ceil((last + this.minGapMs - now) / 1000) };
    if (!this.entries.has(hostId) && this.entries.size >= maxHosts)
      return { status: 429, error: 'Too many agent hosts', retryAfter: 60 };
    if (this.inFlight.has(hostId)) return { status: 429, error: 'A report is already in progress', retryAfter: 10 };
    if (this.inFlight.size >= maxInFlight) return { status: 503, error: 'Busy', retryAfter: 10 };
    this.attempts.set(hostId, now);
    this.inFlight.add(hostId);
    return { release: () => this.inFlight.delete(hostId) };
  }

  /**
   * Stores a parsed report for the token's host (`hostId`), whatever the report says. Its inventory goes to the
   * sink; the answer says whether the agent should send it whole next time.
   */
  accept(hostId: string, report: AgentReport, now = Date.now()): { resend: boolean } {
    const { inventory, ...rest } = report;
    this.entries.set(hostId, { report: { ...rest, hostId }, receivedAt: now, logs: report.journal });
    if (!inventory || !this.inventory) return { resend: false };
    try {
      return { resend: this.inventory(hostId, inventory, now) === 'unknown' };
    } catch {
      return { resend: false };
    }
  }

  /** Forgets hosts whose token is gone (`enrolled`, when known) or that missed ten of their intervals. */
  prune(now: number, enrolled?: ReadonlySet<string>) {
    for (const [hostId, { report, receivedAt }] of this.entries) {
      if ((enrolled && !enrolled.has(hostId)) || now - receivedAt > report.intervalSeconds * 10_000)
        this.entries.delete(hostId);
    }
    for (const [hostId, at] of this.attempts) {
      if (now - at >= this.minGapMs) this.attempts.delete(hostId);
    }
  }

  latest() {
    return [...this.entries.values()].map(({ report, receivedAt }) => ({ report, receivedAt }));
  }

  /** Journal lines received since the last call (the log store dedupes by id, so a resend is harmless). */
  takeLogs() {
    return [...this.entries.values()].flatMap((entry) => {
      const lines = (entry.logs ?? []).map((line) => ({ hostId: entry.report.hostId, line }));
      entry.logs = undefined;
      return lines;
    });
  }
}

const reply = (status: number, body?: object, headers?: Record<string, string>) =>
  body ? Response.json(body, { status, headers }) : new Response(null, { status, headers });

/**
 * `POST /api/agent/report`. In order: bearer token → host id; rate check and intake slots (before any body is read);
 * the body within `readDeadlineMs` and 256 KB; then parse. The report must be for the token's host.
 */
export async function handleAgentReport(
  request: Request,
  options: { inbox: AgentInbox; tokensFile?: string; now?: number; readDeadlineMs?: number },
): Promise<Response> {
  const hostId = agentHost(options.tokensFile, request.headers.get('authorization') ?? undefined);
  if (!hostId) return reply(401, { error: 'Authentication required' }, { 'WWW-Authenticate': 'Bearer' });
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return reply(415, { error: 'Send application/json' });
  const now = options.now ?? Date.now();
  const slot = options.inbox.admit(hostId, now);
  if (!('release' in slot))
    return reply(slot.status, { error: slot.error }, slot.retryAfter ? { 'Retry-After': String(slot.retryAfter) } : {});
  try {
    const body = await readCapped(request, maxReportBytes, options.readDeadlineMs ?? readDeadlineMs);
    if (body === 'too-large') return reply(413, { error: 'Report is larger than 256 KB' });
    if (body === 'timeout') return reply(408, { error: 'Report took too long to send' });
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return reply(400, { error: 'Invalid report' });
    }
    const report = agentReport.safeParse(value);
    if (!report.success) return reply(400, { error: 'Invalid report' });
    if (report.data.hostId !== hostId) return reply(403, { error: 'Token is for another host' });
    const { resend } = options.inbox.accept(hostId, report.data, now);
    return reply(204, undefined, resend ? { 'keepwatch-inventory': 'resend' } : undefined);
  } finally {
    slot.release();
  }
}

/* ---------------------------------------------------------------- mapping */

/** Id prefix for everything one host's report produces; the host id is encoded so ids can't run into another host's. */
const scope = (hostId: string) => `agent:${encodeURIComponent(hostId)}`;

/**
 * History id for an agent's usage metrics. Kept apart from the host's own id, so a host that Proxmox or Beszel also
 * reports never mixes two sources in one series: theirs win, and the agent's only fill the gaps. `/` is outside the
 * host id grammar (`agentHostId`) and no collector puts it in a host id, so this can never be a real host's id (an
 * enrolled host may well be called `agent:web-01`).
 */
export const agentMetricId = (hostId: string) => `agent/${hostId}`;

/**
 * History for agent file systems is kept for at most this many mounts per host (a report carries up to 32). A host
 * whose mount names churn (containers, removable media) would otherwise add a series per name for the whole retention.
 * Past the cap, a new mount still shows live but gets no history until an old series ages out.
 */
export const maxFilesystemSeries = 64;
/** The metric prefix of an agent file system's history (`poolPct:` + its pool id, `fs:<mount>`). */
export const filesystemMetricPrefix = 'poolPct:fs:';

const loopbackIp = (ip: string) => /^127\./.test(ip) || ip === '::1' || ip === 'localhost';

const containerState: Record<string, ServiceSummary['state']> = {
  running: 'running',
  exited: 'exited',
  dead: 'exited',
  created: 'exited',
  restarting: 'restarting',
  paused: 'paused',
};

function bindings(ports: { port: number; protocol: 'tcp' | 'udp'; ip?: string }[]): PortBinding[] {
  const seen = new Map<string, PortBinding>();
  for (const p of ports) {
    if (p.ip && loopbackIp(p.ip)) continue;
    seen.set(`${p.port}/${p.protocol}`, { port: p.port, protocol: p.protocol });
  }
  return [...seen.values()];
}

function services(report: AgentReport): ServiceSummary[] {
  const { hostId } = report;
  const containers = (report.containers ?? []).map(
    (c): ServiceSummary => ({
      id: `${scope(hostId)}:${c.name}`,
      hostId,
      name: c.name,
      image: c.image,
      composeProject: c.composeProject,
      composeService: c.composeService,
      composeDir: c.composeDir,
      state: containerState[c.state.toLowerCase()] ?? 'unknown',
      ports: bindings(c.ports),
      source: 'agent',
    }),
  );
  // Ports docker already publishes belong to the container, not to docker-proxy.
  const published = new Set(containers.flatMap((c) => c.ports.map((p) => `${p.port}/${p.protocol}`)));
  const byProcess = new Map<string, PortBinding[]>();
  for (const socket of report.listening ?? []) {
    const key = `${socket.port}/${socket.protocol}`;
    if (socket.loopback || published.has(key) || socket.process === 'docker-proxy') continue;
    const name = socket.process || 'unknown';
    const list = byProcess.get(name) ?? [];
    if (!list.some((p) => p.port === socket.port && p.protocol === socket.protocol))
      list.push({ port: socket.port, protocol: socket.protocol });
    byProcess.set(name, list);
  }
  const daemons = [...byProcess].map(
    ([name, ports]): ServiceSummary => ({
      id: `${scope(hostId)}:proc:${name}`,
      hostId,
      name,
      state: 'running',
      ports: ports.sort((a, b) => a.port - b.port),
      source: 'agent',
    }),
  );
  return [...containers, ...daemons];
}

/**
 * Host firewall rules, pinned to the reporting host: an inbound rule's `to` and an outbound rule's `from` become the
 * host itself. A rule whose own side names another known host (by id or address) is dropped.
 */
function firewall(report: AgentReport, hostFor: (address: string) => string | undefined): FirewallRule[] {
  const fw = report.firewall;
  if (!fw) return [];
  const { hostId } = report;
  return fw.rules.flatMap((rule, i) => {
    const own = rule.direction === 'in' ? rule.to : rule.from;
    const named = hostFor(own.replace(/^!/, ''));
    if (named && named !== hostId) return [];
    return [
      {
        id: `${scope(hostId)}:${fw.backend}:${i}`,
        where: 'host',
        hostId,
        direction: rule.direction,
        action: rule.action,
        from: rule.direction === 'out' ? hostId : rule.from,
        to: rule.direction === 'in' ? hostId : rule.to,
        port: rule.port,
        note: [rule.chain, rule.note].filter(Boolean).join(' · ') || undefined,
      },
    ];
  });
}

function disk(d: NonNullable<AgentReport['disks']>[number]): Disk {
  const bad =
    d.reallocated !== undefined || d.pending !== undefined ? (d.reallocated ?? 0) + (d.pending ?? 0) : undefined;
  const status: Status =
    d.passed === false
      ? 'crit'
      : (bad ?? 0) > 0 || (d.mediaErrors ?? 0) > 0 || (d.tempC ?? 0) >= 60
        ? 'warn'
        : d.passed
          ? 'ok'
          : 'unknown';
  return {
    id: d.device.replace(/^\/dev\//, ''),
    model: d.model,
    sizeBytes: d.sizeBytes,
    status,
    tempC: d.tempC,
    powerOnHours: d.powerOnHours,
    badSectors: bad ?? d.mediaErrors,
    pendingSectors: d.pending,
  };
}

/** The root file system is the host's disk; other local file systems become pools (they fill like disks). */
function usage(
  report: AgentReport,
  thresholds?: DiskThresholds,
): Pick<HostDetail, 'cpuPct' | 'memory' | 'disk' | 'uptimeSeconds' | 'pools'> {
  const m = report.metrics;
  if (!m) return {};
  const filesystems = (m.filesystems ?? []).filter((fs) => fs.total > 0);
  const root = filesystems.find((fs) => fs.mount === '/');
  const pools = filesystems
    .filter((fs) => fs !== root)
    .map(
      (fs): StoragePool => ({
        id: `fs:${fs.mount}`,
        name: fs.mount,
        type: fs.type,
        usage: { used: fs.used, total: fs.total },
        status: diskStatus({ used: fs.used, total: fs.total }, thresholds),
      }),
    );
  const memory: Usage | undefined = m.memory && m.memory.total > 0 ? m.memory : undefined;
  return {
    cpuPct: m.cpuPct,
    memory,
    disk: root ? { used: root.used, total: root.total } : undefined,
    uptimeSeconds: m.uptimeSeconds,
    pools: pools.length ? pools : undefined,
  };
}

const diskRank = { ok: 0, unknown: 0, down: 0, warn: 1, crit: 2 } as const;

/**
 * Like Beszel: a disk or file system under the `rules.disk` floors marks the host. The worst one wins; among equals,
 * the fullest.
 */
function fullest(host: Pick<HostDetail, 'disk' | 'pools'>, thresholds?: DiskThresholds) {
  const all = [{ name: 'Disk', usage: host.disk }, ...(host.pools ?? [])];
  return all
    .map(({ name, usage }) => ({ name, check: diskCheck(usage, thresholds) }))
    .filter((d) => d.check.pct !== undefined)
    .sort((a, b) => diskRank[b.check.status] - diskRank[a.check.status] || (b.check.pct ?? 0) - (a.check.pct ?? 0))[0];
}

const level = (priority: number): LogLine['level'] => (priority <= 3 ? 'error' : priority === 4 ? 'warn' : 'info');

const logWindow = { pastMs: 24 * 3_600_000, futureMs: 5 * 60_000 };

/**
 * Maps agent reports to a Collection. Each report only describes its own host: services, disks, rules and logs attach
 * to it, and every edge has it as one end. `knownHosts` (every host Keepwatch shows) resolves peer addresses to host
 * ids: edges are only drawn to peers Keepwatch already knows. A report older than three intervals marks its host
 * `unknown`. Log lines outside the last 24 h or more than 5 min ahead are dropped. Disks and file systems are judged on
 * `thresholds` (`rules.disk`).
 */
export function mapAgentReports(
  entries: { report: AgentReport; receivedAt: number }[],
  knownHosts: Pick<HostDetail, 'id' | 'ip'>[],
  now: number,
  logs: { hostId: string; line: NonNullable<AgentReport['journal']>[number] }[] = [],
  thresholds?: DiskThresholds,
): Collection {
  const byIp = new Map(knownHosts.flatMap((h) => (h.ip ? [[h.ip, h.id] as const] : [])));
  const ids = new Set(knownHosts.map((h) => h.id));
  const hostFor = (address: string) => byIp.get(address) ?? (ids.has(address) ? address : undefined);
  const hosts: HostDetail[] = [];
  const metrics: MetricSample[] = [];
  const edges: TopologyEdge[] = [];
  const stale: string[] = [];
  for (const { report, receivedAt } of entries) {
    const fresh = now - receivedAt <= report.intervalSeconds * 3000;
    if (!fresh) stale.push(report.hostId);
    const used = fresh ? usage(report, thresholds) : {};
    const full = fullest(used, thresholds);
    const tripped = fresh && full && full.check.status !== 'ok' ? full : undefined;
    const host: HostDetail = {
      id: report.hostId,
      name: report.hostname ?? report.hostId,
      interfaces: report.interfaces,
      kind: 'device',
      status: !fresh ? 'unknown' : (tripped?.check.status ?? 'ok'),
      reason: tripped && diskReason(tripped.check, tripped.name),
      ...used,
      agentReport: {
        receivedAt: new Date(receivedAt).toISOString(),
        intervalSeconds: report.intervalSeconds,
        version: report.agent,
        fresh,
        containers: report.containers?.length,
        sockets: report.listening?.length,
        rules: report.firewall?.rules.length,
        disks: report.disks?.length,
        journalLines: report.journal?.length,
        skipped: report.skipped?.map((s) => s.source) ?? [],
      },
      disks: report.disks?.map(disk),
    };
    hosts.push(host);
    // Stamped with the report's arrival, so reading the same report twice records it once.
    const at = Math.floor(receivedAt / 1000);
    metrics.push(...hostMetrics({ ...host, id: agentMetricId(report.hostId) }, at));
    const load1 = fresh ? report.metrics?.load?.[0] : undefined;
    if (load1 !== undefined)
      metrics.push({ hostId: agentMetricId(report.hostId), metric: 'load1', ts: at, value: load1 });
    for (const socket of report.listening ?? []) {
      if (socket.loopback) continue;
      for (const peer of new Set(socket.peers ?? [])) {
        const from = byIp.get(peer);
        if (!from || from === report.hostId) continue;
        edges.push({
          id: `agent:${encodeURIComponent(from)}>${encodeURIComponent(report.hostId)}:${socket.protocol}/${socket.port}`,
          from,
          to: report.hostId,
          ports: String(socket.port),
          allowed: true,
          via: 'agent',
        });
      }
    }
  }
  const reports = entries.map(({ report }) => report);
  return {
    hosts,
    services: reports.flatMap(services),
    network: { firewall: reports.flatMap((report) => firewall(report, hostFor)), edges },
    metrics,
    logs: logs.flatMap(({ hostId, line }) => {
      const time = Date.parse(line.time);
      if (!(time >= now - logWindow.pastMs && time <= now + logWindow.futureMs)) return [];
      return [
        {
          id: `${scope(hostId)}:${line.id}`,
          time: new Date(time).toISOString(),
          hostId,
          source: `agent/${line.unit ?? 'journal'}`,
          level: level(line.priority),
          message: line.message,
        },
      ];
    }),
    warning: stale.length ? `No recent report from ${stale.join(', ')}` : undefined,
    items: `${entries.length} agent${entries.length === 1 ? '' : 's'}`,
  };
}

/**
 * `knownHosts`: every host Keepwatch shows (Proxmox, Beszel, NAS, router, agent-only). Each run first forgets hosts
 * whose token was revoked or that went quiet for ten intervals.
 */
export function agentCollector(
  inbox: AgentInbox,
  options: { intervalSeconds?: number; tokensFile?: string; knownHosts?: () => Pick<HostDetail, 'id' | 'ip'>[] } = {},
): Collector {
  return {
    id: 'agent',
    name: 'Keepwatch agents',
    kind: 'agent',
    intervalSeconds: options.intervalSeconds ?? 30,
    run: async (ctx) => {
      const now = ctx.now.getTime();
      let enrolled: Set<string> | undefined;
      try {
        enrolled = options.tokensFile ? new Set(listAgentTokens(options.tokensFile)) : undefined;
      } catch {
        // An unreadable tokens file also fails every report, so keep what we have until it is fixed.
      }
      inbox.prune(now, enrolled);
      const known = options.knownHosts?.() ?? ctx.hosts();
      return mapAgentReports(inbox.latest(), known, now, inbox.takeLogs(), ctx.disk);
    },
  };
}
