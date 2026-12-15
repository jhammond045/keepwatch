/**
 * Builds NetworkView from live hosts, backups and every collector's NetworkPart: an internet node, a cable modem, the
 * router with its forwards, hypervisors wrapping their guests, NAS and devices, and a cloud node per cloud backup
 * destination. Collector edges may name hosts by id, name or IP; they are resolved to map nodes here and dropped when nothing matches.
 */
import { isIP } from 'node:net';
import type {
  BackupsView,
  FirewallRule,
  HostDetail,
  NetworkView,
  NodeKind,
  PortForward,
  ServiceSummary,
  TopologyEdge,
  TopologyNode,
  VirtualHost,
} from '@keepwatch/shared';
import type { NetworkPart } from './collectors/types';
import { DAY } from './time';

/** A hostname a reverse proxy serves. `proxy` and the host part of `upstream` are host refs (id, name or IP). */
export interface ProxyVhost extends VirtualHost {
  proxy: string;
  /** Port the proxy listens on for this hostname. */
  port: number;
}

/** What collectors report about the network (kept as a name for the builders' code). */
export type NetworkFacts = NetworkPart;

export interface NetworkInput {
  hosts: HostDetail[];
  services: ServiceSummary[];
  parts: NetworkFacts[];
  probe: { lastRunAt?: string; running: boolean };
  /** Cloud backup destinations become cloud nodes. */
  backups?: BackupsView;
  /** Drops security events older than EVENT_DAYS, even when the collector that found them keeps failing. */
  now?: Date;
}

/** How long a security event stays on the network page. */
export const EVENT_DAYS = 7;

const LANE: Record<NodeKind, number> = {
  internet: 0,
  modem: 0,
  router: 1,
  hypervisor: 2,
  vm: 2,
  lxc: 3,
  device: 4,
  nas: 4,
  storage: 4,
  cloud: 5,
};

const PRIVATE = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|127\.|f[cd]|fe80:|::1$)/i;

/** Maps a host ref (node id, host name, short name or IP) to a node id. */
export function resolver(nodes: TopologyNode[], hosts: HostDetail[]) {
  const ids = new Set(nodes.map(({ id }) => id));
  const refs = new Map<string, string>();
  for (const host of hosts) {
    if (!ids.has(host.id)) continue;
    for (const key of [host.ip, host.name, host.name.split('.')[0]]) {
      const ref = key?.toLowerCase();
      if (ref && !refs.has(ref)) refs.set(ref, host.id);
    }
  }
  return (ref: string | undefined) => {
    if (!ref) return;
    if (ids.has(ref)) return ref;
    const key = ref.toLowerCase().replace(/^\[|\]$/g, '');
    return refs.get(key) ?? refs.get(key.split('.')[0] ?? key);
  };
}

/** Splits "host:port" (with optional [IPv6]) into its parts. */
export function splitHostPort(value: string) {
  const match = /^\[?([^\]]*?)\]?(?::(\d+))?$/.exec(value);
  return { host: match?.[1] ?? value, port: match?.[2] ? Number(match[2]) : undefined };
}

function layout(hosts: HostDetail[], backups: BackupsView | undefined): TopologyNode[] {
  const rows = new Map<number, number>();
  const place = (n: Omit<TopologyNode, 'lane' | 'row'>): TopologyNode => {
    const lane = LANE[n.kind];
    const row = rows.get(lane) ?? 1;
    rows.set(lane, row + 1);
    return { ...n, lane, row };
  };
  const toNode = (h: HostDetail): Omit<TopologyNode, 'lane' | 'row'> => ({
    id: h.id,
    label: h.name,
    kind: h.kind,
    hostId: h.id,
    parentId: h.parentId,
    status: h.status,
    ports: [...new Set((h.services ?? []).flatMap((s) => s.ports.map((p) => p.port)))].slice(0, 4),
  });
  const ids = new Set(hosts.map(({ id }) => id));
  const hypervisors = hosts.filter((h) => h.kind === 'hypervisor');
  const guest = (h: HostDetail) => h.kind === 'vm' || h.kind === 'lxc';
  const guestsOf = (id: string) => hosts.filter((h) => h.parentId === id && guest(h));
  const orphans = hosts.filter((h) => guest(h) && !(h.parentId && ids.has(h.parentId)));
  const nodes: TopologyNode[] = [place({ id: 'internet', label: 'Internet', kind: 'internet', status: 'ok' })];
  // A cable modem sits between the internet and the router.
  for (const h of hosts.filter((h) => h.kind === 'modem')) nodes.push(place(toNode(h)));
  for (const h of hosts.filter((h) => h.kind === 'router')) nodes.push(place(toNode(h)));
  // Guests fill a two-column grid (lanes 2 and 3) inside their hypervisor; each hypervisor starts a fresh row band.
  // A hypervisor takes the row above its guests (its group header); guests fill lanes 2 and 3 in pairs.
  let band = 1;
  const groups = [
    ...hypervisors.map((h) => ({ host: h, guests: guestsOf(h.id) })),
    { host: undefined, guests: orphans },
  ];
  for (const { host, guests } of groups) {
    if (host) nodes.push({ ...toNode(host), lane: 2, row: band - 1 });
    guests.forEach((g, i) => {
      nodes.push({ ...toNode(g), parentId: host?.id, lane: 2 + (i % 2), row: band + Math.floor(i / 2) });
    });
    band += Math.ceil(guests.length / 2) + 1;
  }
  const placed = new Set(nodes.map(({ id }) => id));
  for (const h of hosts) if (!placed.has(h.id)) nodes.push(place(toNode(h)));
  for (const d of backups?.destinations ?? []) {
    if (d.kind === 'cloud') nodes.push(place({ id: `cloud:${d.id}`, label: d.name, kind: 'cloud', status: 'ok' }));
  }
  return nodes;
}

function merge(edges: TopologyEdge[]) {
  const byKey = new Map<string, TopologyEdge>();
  for (const edge of edges) {
    const key = `${edge.from}>${edge.to}>${edge.allowed}>${edge.via ?? ''}`;
    const old = byKey.get(key);
    if (!old) {
      byKey.set(key, edge);
      continue;
    }
    const ports = [...new Set([...old.ports.split(', '), ...edge.ports.split(', ')])].join(', ');
    const sum = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
    byKey.set(key, {
      ...old,
      ports,
      bytes24h: sum(old.bytes24h, edge.bytes24h),
      attempts24h: sum(old.attempts24h, edge.attempts24h),
      down: old.down || edge.down,
    });
  }
  return [...byKey.values()];
}

const anywhere = (ref: string) => /^(?:any|\*|0\.0\.0\.0\/0|::\/0|internet)$/i.test(ref) || ref === '';

/** Map edges for deny rules: rules with recent hits, or rules between two known hosts. */
function blockedEdges(rules: FirewallRule[], resolve: ReturnType<typeof resolver>): TopologyEdge[] {
  const publicIp = (ref: string) => isIP(ref.split('/')[0] ?? '') > 0 && !PRIVATE.test(ref);
  const side = (ref: string) => resolve(ref) ?? (anywhere(ref) || publicIp(ref) ? 'internet' : undefined);
  return rules.flatMap((rule) => {
    if (rule.action !== 'deny') return [];
    const inbound = rule.direction === 'in';
    const own = resolve(rule.hostId);
    const from = (!inbound && own && anywhere(rule.from) ? own : undefined) ?? side(rule.from);
    const to = (inbound && own && anywhere(rule.to) ? own : undefined) ?? side(rule.to);
    const hits = rule.hits24h ?? 0;
    if (!from || !to || from === to || (hits === 0 && (from === 'internet' || to === 'internet'))) return [];
    return [
      {
        id: `block:${rule.id}`,
        from,
        to,
        ports: rule.port,
        allowed: false,
        blockedBy:
          rule.where === 'router' ? 'router rule' : rule.where === 'hypervisor' ? 'pve firewall' : 'host firewall',
        attempts24h: rule.hits24h,
      },
    ];
  });
}

export function buildNetworkView({ hosts, parts, probe, backups, now = new Date() }: NetworkInput): NetworkView {
  const nodes = layout(hosts, backups);
  const resolve = resolver(nodes, hosts);
  const status = new Map(nodes.map((n) => [n.id, n.status]));
  const vhosts = parts.flatMap((p) => p.vhosts ?? []);
  const probes = Object.assign({}, ...parts.map((p) => p.probes ?? {})) as NonNullable<NetworkPart['probes']>;

  const forwards: PortForward[] = parts
    .flatMap((p) => p.forwards ?? [])
    .map((f) => {
      const target = resolve(f.targetHostId) ?? resolve(f.targetIp);
      const served = vhosts
        .filter((v) => target && resolve(v.proxy) === target && v.port === f.targetPort)
        .map(({ proxy: _proxy, port: _port, ...v }) => v);
      const auth =
        (!f.auth || f.auth === 'unknown') && served.length
          ? served.every((v) => v.login || v.publicOk)
            ? 'login'
            : 'none'
          : f.auth;
      return {
        ...f,
        targetHostId: target ?? f.targetHostId,
        auth,
        probe: probes[f.externalPort] ?? f.probe,
        vhosts: f.vhosts ?? (served.length ? served : undefined),
      };
    });

  const forwardEdges: TopologyEdge[] = forwards.flatMap((f) => {
    if (!f.targetHostId || !status.has(f.targetHostId)) return [];
    return [
      {
        id: `fwd:${f.id}`,
        from: 'internet',
        to: f.targetHostId,
        ports: String(f.externalPort),
        allowed: true,
        via: f.source === 'upnp' ? 'UPnP' : 'router forward',
        down: status.get(f.targetHostId) === 'down' || f.probe?.state === 'no-answer' || undefined,
      },
    ];
  });

  const partEdges = parts
    .flatMap((p) => p.edges ?? [])
    .flatMap((edge): TopologyEdge[] => {
      const from = resolve(edge.from);
      const to = resolve(edge.to);
      if (!from || !to || from === to) return [];
      return [{ ...edge, from, to, down: edge.down ?? (status.get(to) === 'down' || undefined) }];
    });

  const cloudEdges: TopologyEdge[] = [];
  const cloudSource = nodes.find((n) => n.kind === 'nas') ?? nodes.find((n) => n.kind === 'hypervisor');
  for (const n of nodes) {
    if (n.kind === 'cloud' && cloudSource) {
      cloudEdges.push({
        id: `backup:${n.id}`,
        from: cloudSource.id,
        to: n.id,
        ports: '443',
        allowed: true,
        via: 'backup',
      });
    }
  }

  const firewall = parts.flatMap((p) => p.firewall ?? []);
  return {
    nodes,
    edges: merge([...forwardEdges, ...partEdges, ...cloudEdges, ...blockedEdges(firewall, resolve)]),
    forwards,
    probe,
    firewall,
    traffic: {
      wan: parts.find((p) => p.wan)?.wan ?? {},
      talkers: parts.flatMap((p) => p.talkers ?? []),
      blocked: parts.flatMap((p) => p.blocked ?? []),
      events: parts
        .flatMap((p) => p.events ?? [])
        .filter((e) => Date.parse(e.time) > now.getTime() - EVENT_DAYS * DAY * 1000),
    },
  };
}
