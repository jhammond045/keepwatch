/**
 * Maps the synthetic demo lab's network, firewall, traffic and logs to the phase-2 API contract (demo mode and the web
 * app's offline demo). Invented data only.
 */
import type {
  AppAuth,
  FirewallRule,
  LogLine,
  LogsQuery,
  LogsView,
  NetworkView,
  NodeKind,
  PortForward,
  SecurityEvent,
  Status,
  TopologyEdge,
  TopologyNode,
} from '@keepwatch/shared';
import { type DemoSet, demoLab } from './index';

const GB = 1024 ** 3;
const HOUR = 3600;

const statusOf = (s: string | undefined): Status =>
  s === 'ok' || s === 'warn' || s === 'crit' || s === 'down' ? s : 'unknown';

/** Hand-placed lanes: internet → modem → router → hypervisor guests → storage/devices → cloud. */
const LAYOUT: Record<string, { lane: number; row: number }> = {
  internet: { lane: 0, row: 2 },
  modem: { lane: 0, row: 3 },
  router: { lane: 1, row: 2 },
  pve: { lane: 2, row: 0 },
  edge: { lane: 2, row: 1 },
  home: { lane: 2, row: 2 },
  media: { lane: 2, row: 3 },
  games: { lane: 2, row: 4 },
  devbox: { lane: 3, row: 1 },
  rclone: { lane: 3, row: 4 },
  nas: { lane: 4, row: 1 },
  cams: { lane: 4, row: 4 },
  drive: { lane: 5, row: 2 },
};

export function network(set: DemoSet = 'typical'): NetworkView {
  const L = demoLab[set];
  const hostNodes: TopologyNode[] = L.hosts.map((h) => {
    const raw = h as typeof h & { parent?: string; services?: { port: number | string | null }[] };
    const ports = (raw.services ?? [])
      .map((s) => (typeof s.port === 'number' ? s.port : Number.parseInt(String(s.port ?? ''), 10)))
      .filter((p) => Number.isFinite(p) && p > 0);
    const kind: NodeKind = h.kind === 'iot' ? 'device' : (h.kind as NodeKind);
    return {
      id: h.id,
      label: h.name,
      kind,
      hostId: h.id,
      parentId: raw.parent,
      status: statusOf(h.status),
      ports: ports.slice(0, 4),
      ...LAYOUT[h.id === 'router' ? 'router' : h.id],
    };
  });
  const nodes: TopologyNode[] = [
    { id: 'internet', label: 'Internet', kind: 'internet', status: 'ok', ...LAYOUT.internet },
    ...hostNodes,
    { id: 'drive', label: 'Google Drive', kind: 'cloud', status: 'ok', ...LAYOUT.drive },
  ];
  const nodeId = (id: string) => (id === 'internet' ? 'internet' : id);
  const edges: TopologyEdge[] = L.network.flows.map((f, i) => {
    const raw = f as typeof f & { blockedBy?: string; attempts?: number; down?: boolean };
    return {
      id: `e${i}`,
      from: nodeId(f.from),
      to: nodeId(f.to),
      ports: f.port,
      allowed: f.allowed,
      bytes24h: typeof f.gb === 'number' ? f.gb * GB : undefined,
      via: f.via,
      blockedBy: raw.blockedBy,
      attempts24h: raw.attempts,
      down: raw.down,
    };
  });
  const forwards: PortForward[] = L.network.forwards.map((f) => {
    const [port, proto] = f.ext.split('/');
    const auth: AppAuth =
      f.auth === 'Plex account' || f.auth === 'API token'
        ? 'login'
        : f.auth === 'Whitelist on'
          ? 'whitelist'
          : 'unknown';
    const detail = f.proof.replace(/^Probe [0-9:]+: /, '').split(/,\s*/);
    return {
      id: f.id,
      externalPort: Number(port),
      protocol: proto === 'udp' ? 'udp' : 'tcp',
      targetHostId: f.to,
      targetPort: f.toPort,
      service: f.service,
      source: /UPnP/.test(f.addedBy) ? 'upnp' : 'router',
      addedBy: f.addedBy,
      auth,
      risk: statusOf(f.risk),
      probe: { state: f.reach === 'no answer' ? 'no-answer' : 'open', at: '21:12', detail },
      vhosts:
        f.id === 'f443'
          ? L.network.vhosts.map((v) => ({
              host: v.host,
              upstream: v.to,
              login: v.login,
              publicOk: (v as { publicOk?: boolean }).publicOk,
            }))
          : undefined,
    };
  });
  const firewall: FirewallRule[] = L.firewall.map((r) => ({
    id: r.id,
    where: r.where === 'router' ? 'router' : 'hypervisor',
    direction: r.dir === 'out' ? 'out' : 'in',
    action: r.action === 'deny' ? 'deny' : 'allow',
    from: r.from,
    to: r.to,
    port: r.port,
    hits24h: r.hits,
    note: r.note,
    flag: (r as { flag?: string }).flag ? statusOf((r as { flag?: string }).flag) : undefined,
  }));
  const kinds = new Set<SecurityEvent['kind']>(['probe', 'scan', 'blocked', 'upnp', 'device', 'dns', 'login', 'other']);
  const events: SecurityEvent[] = L.traffic.events.map((e, i) => ({
    id: `ev${i}`,
    time: e.at,
    severity: e.sev === 'warn' ? 'warn' : e.sev === 'crit' ? 'crit' : 'info',
    kind: kinds.has(e.kind as SecurityEvent['kind']) ? (e.kind as SecurityEvent['kind']) : 'other',
    title: e.text,
    verdict: e.verdict,
    hostId: e.host,
  }));
  return {
    nodes,
    edges,
    forwards,
    probe: { lastRunAt: '21:12', running: false },
    firewall,
    traffic: {
      wan: {
        ip: L.network.wan.ip,
        inBytes24h: L.network.wan.inGB * GB,
        outBytes24h: L.network.wan.outGB * GB,
        in: { stepSeconds: HOUR, values: L.network.wan.inSeries },
        out: { stepSeconds: HOUR, values: L.network.wan.outSeries },
      },
      talkers: L.traffic.talkers.map((t) => ({ hostId: t.host, inBytes: t.inGB * GB, outBytes: t.outGB * GB })),
      blocked: L.traffic.blocked.map((b) => ({ kind: b.kind, count: b.n })),
      events,
    },
  };
}

const RANK = { info: 0, warn: 1, error: 2 } as const;

export function logs(set: DemoSet = 'typical', query: LogsQuery = {}): LogsView {
  const L = demoLab[set];
  const all: LogLine[] = L.logs.map((l, i) => ({
    id: `log${i}`,
    time: l.t,
    hostId: l.host,
    source: l.src,
    level: l.level === 'error' ? 'error' : l.level === 'warn' ? 'warn' : 'info',
    message: l.msg,
  }));
  const q = query.q?.trim().toLowerCase();
  const min = query.level ? RANK[query.level] : 0;
  const lines = all.filter(
    (l) =>
      RANK[l.level] >= min &&
      (!query.host || l.hostId === query.host) &&
      (!q || `${l.hostId} ${l.source} ${l.message}`.toLowerCase().includes(q)),
  );
  const limit = Math.min(query.limit ?? 200, 500);
  return {
    lines: lines.slice(0, limit),
    histogram: { stepSeconds: 1800, buckets: L.logHist.map((b) => ({ info: b.info, warn: b.warn, error: b.error })) },
    more: lines.length > limit,
  };
}
