import type { HostSummary, NetworkView, PortForward, TopologyEdge, TopologyNode, VirtualHost } from '@keepwatch/shared';
import { nodeDisplayName } from './network';
import { listenerHost } from './networkBindings';

export interface TraceNode {
  id: string;
  label: string;
  node?: TopologyNode;
  host?: HostSummary;
  door?: PortForward;
  ports: number[];
}
export interface ForwardGroup extends TraceNode {
  members: TraceNode[];
}

export interface TraceLink {
  id: string;
  from: string;
  to: string;
  group: string;
  ports: string;
  via?: string;
  source?: TopologyEdge;
  door?: PortForward;
  stop?: string;
}

export interface TraceGraph {
  nodes: Map<string, TraceNode>;
  forwardGroups: Map<string, ForwardGroup>;
  links: TraceLink[];
  incoming: Map<string, TraceLink[]>;
  outgoing: Map<string, TraceLink[]>;
  sockets: Map<string, { node: TraceNode; port: number }>;
  byLink: Map<string, TraceLink>;
  gateway?: string;
  sites: Map<VirtualHost, string>;
  names: Map<string, string>;
}

export const doorId = (door: PortForward) => `forward/${door.id}`;
export const socketId = (node: string, port: number) => `socket/${node}/${port}`;
export const WAN_OUT = 'wan/out';
const wanLink = 'wan/in';
const modemLink = 'wan/modem';
const entryId = (door: PortForward) => `entry/${door.id}`;

export function includesPort(ports: string, port: number) {
  return ports.split(',').some((part) => {
    const m = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\b/.exec(part);
    return m && Number(m[1]) <= port && port <= Number(m[2] ?? m[1]);
  });
}

function resolveUpstream(upstream: string, nodes: TraceNode[]) {
  // Use the entire host portion. Live ids often contain colons and IPv6 addresses use brackets.
  const match = /^(.*):(\d+)$/.exec(upstream);
  const host = (match?.[1] ?? upstream).replace(/^\[|\]$/g, '').toLowerCase();
  const candidates = nodes.filter((n) =>
    [n.node?.id, n.node?.label, n.host?.name, n.host?.ip, n.host?.name.split('.')[0]].some(
      (v) => v?.toLowerCase() === host,
    ),
  );
  return { target: candidates.length === 1 ? candidates[0] : undefined, port: Number(match?.[2]) };
}

function blockedDoor(door: PortForward) {
  if (door.probe?.state === 'no-answer') return 'No answer';
  if (door.probe && door.probe.state !== 'open') return door.probe.state === 'closed' ? 'Closed' : 'Filtered';
}

/**
 * Split WAN ingress and egress so a walk cannot leak back through an unrelated forward.
 * A port forward gets a real vertex of its own. The preceding gateway leg is drawn,
 * but only the forward counts as a connection in the summary and Routes list.
 */
export function networkGraph(network: NetworkView, hosts: HostSummary[] = [], demo = false): TraceGraph {
  const byHost = new Map(hosts.map((h) => [h.id, h]));
  const nodes = new Map<string, TraceNode>();
  const incoming = new Map<string, TraceLink[]>(),
    outgoing = new Map<string, TraceLink[]>();
  const sites = new Map<VirtualHost, string>();
  const links: TraceLink[] = [];
  const byLink = new Map<string, TraceLink>();
  const names = new Map<string, string>();
  const sockets: TraceGraph['sockets'] = new Map();
  const add = (vertex: TraceNode) => {
    nodes.set(vertex.id, vertex);
    names.set(vertex.id, vertex.label);
    incoming.set(vertex.id, []);
    outgoing.set(vertex.id, []);
    return vertex;
  };
  const bind = (node: TraceNode, port: number) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || node.ports.includes(port)) return;
    node.ports.push(port);
    const key = socketId(node.id, port);
    sockets.set(key, { node, port });
    names.set(key, `${node.label}:${port}`);
  };
  const link = (connection: TraceLink) => {
    const { from, to, id, source } = connection;
    const a = nodes.get(from),
      b = nodes.get(to);
    if (!a || !b || from === to || byLink.has(id)) return;
    // Forward edges can cover multiple ports. A particular port's probe is
    // more precise than the aggregate edge's down flag.
    const offline = (source?.down && !connection.door?.probe) || a.node?.status === 'down' || b.node?.status === 'down';
    connection.stop = source?.allowed === false ? 'Blocked' : offline ? 'Offline' : connection.stop;
    if (source?.allowed === false) connection.group = 'Blocked';
    links.push(connection);
    byLink.set(id, connection);
    outgoing.get(from)?.push(connection);
    incoming.get(to)?.push(connection);
    names.set(id, `${a.label} → ${b.label}`);
  };
  const machines = network.nodes.map((node) =>
    add({ node, id: node.id, label: nodeDisplayName(node), host: byHost.get(node.hostId ?? node.id), ports: [] }),
  );
  const internet = machines.find((n) => n.node?.kind === 'internet')?.id;
  const router = machines.find((n) => n.node?.kind === 'router')?.id;
  // A cable modem sits between the internet and the router.
  const modem = machines.find((n) => n.node?.kind === 'modem')?.id;
  const gateway = router ?? modem ?? internet;
  if (internet && modem) link({ id: wanLink, from: internet, to: modem, group: 'Inbound', ports: 'WAN' });
  if (modem && router) link({ id: modemLink, from: modem, to: router, group: 'Inbound', ports: 'WAN' });
  if (internet && router && !modem) link({ id: wanLink, from: internet, to: router, group: 'Inbound', ports: 'WAN' });
  if (internet && network.edges.some((e) => e.to === internet && (e.allowed || !router)))
    add({ id: WAN_OUT, label: 'WAN out', ports: [] });
  const proxies = new Map<string, string>();
  const upstreams = new Map<string, { proxy: string; target: string; group: string; ports: Set<number> }>();
  const used = new Set<string>();
  const perTarget = new Map<string | undefined, TraceNode[]>();
  const repeated = new Set<number>();
  const numbers = new Set<number>();
  for (const rule of network.forwards) {
    if (numbers.has(rule.externalPort)) repeated.add(rule.externalPort);
    numbers.add(rule.externalPort);
  }
  for (const door of network.forwards) {
    const id = doorId(door);
    const protocol = repeated.has(door.externalPort) ? `/${door.protocol}` : '';
    const vertex = add({ id, label: `Port ${door.externalPort}${protocol}`, door, ports: [] });
    const targetId = listenerHost(door, hosts);
    const target = targetId ? machines.find((n) => n.id === targetId || n.node?.hostId === targetId) : undefined;
    const siblings = perTarget.get(target?.id) ?? [];
    siblings.push(vertex);
    perTarget.set(target?.id, siblings);
    if (gateway)
      link({
        id: entryId(door),
        from: gateway,
        to: id,
        group: target ? '' : 'Inbound',
        ports: String(door.externalPort),
        door,
        ...(!target && { via: door.source === 'upnp' ? 'UPnP' : 'Forward', stop: blockedDoor(door) }),
      });
    if (!target) continue;
    bind(target, door.targetPort);
    const source = network.edges.find(
      (e) => e.from === internet && e.to === target.id && e.allowed && includesPort(e.ports, door.externalPort),
    );
    if (source) used.add(source.id);
    link({
      id: `to/${door.id}`,
      from: id,
      to: target.id,
      group: 'Inbound',
      ports: String(door.targetPort),
      source,
      door,
      via: source?.via ?? (door.source === 'upnp' ? 'UPnP' : 'Forward'),
      stop: blockedDoor(door),
    });
    if (!door.vhosts?.length) continue;
    const group = `Behind ${door.externalPort}`;
    proxies.set(target.id, group);
    for (const site of [...door.vhosts].sort(
      (a, b) => Number(Boolean(a.login || a.publicOk)) - Number(Boolean(b.login || b.publicOk)),
    )) {
      const { target: up, port } = resolveUpstream(site.upstream, machines);
      if (!up || !Number.isInteger(port) || port < 1 || port > 65535) {
        sites.set(site, id);
        continue;
      }
      // A site on the proxy itself is served through its external forward.
      if (up.id === target.id) {
        sites.set(site, id);
        continue;
      }
      sites.set(site, socketId(up.id, port));
      bind(up, port);
      const key = JSON.stringify([target.id, up.id]);
      const entry = upstreams.get(key) ?? { proxy: target.id, target: up.id, group, ports: new Set<number>() };
      entry.ports.add(port);
      upstreams.set(key, entry);
    }
  }
  for (const edge of network.edges) {
    if (used.has(edge.id)) continue;
    // The sample backup reads NFS and sends the data on to Drive. Keep the original
    // client/server record for inspection. Live collectors report their own backup edges.
    const read = demo && edge.from === 'rclone' && nodes.get(edge.to)?.node?.kind === 'nas' && edge.allowed;
    const from = read ? edge.to : edge.from;
    const to = read ? edge.from : edge.to === internet ? (edge.allowed || !router ? WAN_OUT : router) : edge.to;
    const group =
      from === internet
        ? 'Inbound'
        : to === WAN_OUT
          ? 'Outbound'
          : (proxies.get(from) ??
            (['storage', 'nas', 'cloud'].includes(nodes.get(to)?.node?.kind ?? '') || read
              ? 'Storage & cloud'
              : 'Local'));
    link({
      id: `link/${edge.id}`,
      from,
      to,
      source: edge,
      group,
      ports: read ? `${edge.ports} read` : edge.ports,
      via: edge.via ?? edge.blockedBy,
    });
    if (edge.allowed) {
      const target = nodes.get(edge.to);
      if (target && target.id !== internet) {
        for (const range of edge.ports.split(',')) {
          const value = /^\s*(\d+)(?=\s|$|\/)/.exec(range)?.[1];
          if (value) bind(target, Number(value));
        }
      }
    }
  }
  for (const [key, { proxy, target, group, ports }] of upstreams) {
    // Use proxy configuration only where a matching measured connection or deny is absent.
    const missing = [...ports].filter(
      (port) =>
        !outgoing.get(proxy)?.some((l) => l.to === target && (includesPort(l.ports, port) || l.ports === 'any')),
    );
    if (missing.length)
      link({ id: `proxy/${key}`, from: proxy, to: target, group, ports: missing.join(', '), via: 'Proxy config' });
  }
  if (demo && nodes.has('rclone') && nodes.has('drive') && !incoming.get('drive')?.length) {
    link({
      id: 'backup/drive',
      from: 'rclone',
      to: 'drive',
      group: 'Storage & cloud',
      ports: 'Cloud copy',
      via: 'Nightly',
    });
  }
  for (const n of machines) for (const port of n.node?.ports ?? []) bind(n, port);
  // Only the diagram folds a busy forwarding table. Each protocol retains its
  // own identity, probe, URL and directed connections in the trace graph.
  const forwardGroups = new Map<string, ForwardGroup>();
  if (network.forwards.length > 5) {
    for (const [target, members] of perTarget) {
      if (members.length < 2) continue;
      const id = target ? `forwards/host/${target}` : 'forwards/unmapped';
      const label = (target && names.get(target)) || 'Unmapped';
      forwardGroups.set(id, { id, label, ports: [], members });
      names.set(id, `${label} · ${members.length} forwards`);
    }
  }
  return { nodes, links, incoming, outgoing, sockets, byLink, gateway, sites, names, forwardGroups };
}

/** Two independent directed walks. A shared router or NAS never becomes a turning point. */
export function traceConnections(graph: TraceGraph, key: string): Set<string> {
  const active = new Set<string>([key]);
  const socket = graph.sockets.get(key);
  const picked = graph.byLink.get(key);
  const group = graph.forwardGroups.get(key);
  const walk = (roots: string[], upstream: boolean) => {
    const pending = [...roots];
    const visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop();
      if (!id || visited.has(id)) continue;
      visited.add(id);
      active.add(id);
      const node = graph.nodes.get(id);
      const links = (upstream ? graph.incoming : graph.outgoing).get(id) ?? [];
      for (const edge of links) {
        if (upstream && socket?.node.id === id && !includesPort(edge.ports, socket.port)) continue;
        const next = upstream ? edge.from : edge.to;
        if (edge.stop) {
          // Show the end of a stopped branch only when inspecting that endpoint.
          if (
            (id === key || id === socket?.node.id || group?.members.some((m) => m.id === id)) &&
            (node?.door || node?.node?.status === 'down' || socket || (!upstream && !links.some((l) => !l.stop)))
          ) {
            active.add(edge.id).add(next);
            if (upstream && graph.nodes.get(next)?.door) pending.push(next);
          }
          continue;
        }
        active.add(edge.id);
        pending.push(next);
      }
    }
  };
  if (picked) {
    active.add(picked.from).add(picked.to);
    if (!picked.stop || picked.door) walk([picked.from], true);
    if (!picked.stop) walk([picked.to], false);
  } else {
    const origin = socket?.node.id ?? key;
    const roots = group?.members.map((m) => m.id) ?? [origin];
    if (graph.nodes.get(origin)?.node?.kind === 'hypervisor') {
      for (const n of graph.nodes.values()) if (n.node?.parentId === origin) roots.push(n.id);
    }
    walk(roots, true);
    walk(roots, false);
  }
  for (const [id, { node, port }] of graph.sockets) {
    if (!active.has(node.id) || socket?.node.id === node.id) continue;
    if (node.id === key || graph.incoming.get(node.id)?.some((l) => active.has(l.id) && includesPort(l.ports, port)))
      active.add(id);
  }
  for (const group of graph.forwardGroups.values()) {
    if (group.members.some((m) => active.has(m.id))) active.add(group.id);
  }
  return active;
}
