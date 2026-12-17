import { describe, expect, it } from 'bun:test';
import { network } from '@keepwatch/fixtures/network';
import { connectionPaths, mapLanes } from './networkGeometry';
import { doorId, includesPort, networkGraph, socketId, traceConnections, WAN_OUT } from './networkTrace';

describe('Orchard network traces', () => {
  const graph = networkGraph(network(), [], true);
  it('previews a proxy fan-out without the other doors, stops and unrelated siblings', () => {
    const active = traceConnections(graph, 'forward/f443');
    for (const id of [
      'internet',
      'modem',
      'router',
      'edge',
      'devbox',
      'home',
      'games',
      'media',
      'nas',
      'rclone',
      'drive',
      WAN_OUT,
    ])
      expect(active.has(id)).toBe(true);
    for (const id of ['forward/f8080', 'forward/f32400', 'cams', 'link/e13']) expect(active.has(id)).toBe(false);
  });
  it('narrows to a configured socket inside a port range, follows all downstream branches and stops at WAN out', () => {
    const key = socketId('devbox', 5183);
    expect(graph.names.get(key)).toBe('devbox:5183');
    const active = traceConnections(graph, key);
    expect([...graph.nodes.keys()].filter((id) => active.has(id)).sort()).toEqual(
      ['internet', 'modem', 'router', 'forward/f443', 'edge', 'devbox', 'nas', 'rclone', 'drive', WAN_OUT].sort(),
    );
    expect(active.has(socketId('devbox', 8475))).toBe(false);
    // Includes both WAN legs: internet → modem → router.
    expect(graph.links.filter((l) => l.group && active.has(l.id))).toHaveLength(9);
    expect(includesPort('5173-5199, 8475', 5183)).toBe(true);
    expect(includesPort('5173–5199, 8475', 5200)).toBe(false);
  });
  it('isolates blocked attempts and does not turn around at the shared NAS', () => {
    const active = traceConnections(graph, 'link/e13');
    expect([...active].sort()).toEqual(['games', 'nas', 'link/e13'].sort());
    expect(traceConnections(graph, 'cams').has('link/e14')).toBe(true);
    expect(traceConnections(graph, 'cams').has('edge')).toBe(false);
    expect(traceConnections(graph, 'devbox').has('media')).toBe(false);
  });
  it('never routes beyond stopped guests or failed probes', () => {
    const incident = networkGraph(network('incident'), [], true);
    const active = traceConnections(incident, 'forward/f32400');
    expect(active.has('media')).toBe(true);
    expect(active.has('nas')).toBe(false);
    expect(active.has(WAN_OUT)).toBe(false);
    const data = network();
    const door = data.forwards[0];
    if (!door) throw new Error('Missing demo forward');
    door.probe = { state: 'filtered', at: '17:15', detail: [] };
    const filtered = networkGraph(data);
    expect(traceConnections(filtered, doorId(door)).has('devbox')).toBe(false);
  });
  it('uses actual node ids, infers no demo routes and prevents loops', () => {
    const data = network();
    data.nodes = [
      { id: 'internet', kind: 'internet', label: 'Internet', status: 'ok' },
      { id: 'gateway:1', kind: 'router', label: 'Gate', status: 'ok' },
      { id: 'vm:10', label: 'pod', kind: 'vm', status: 'ok' },
      { id: 'vm:11', label: 'app', kind: 'vm', status: 'ok' },
    ];
    data.edges = [{ id: 'loop', from: 'vm:11', to: 'vm:10', ports: '999', allowed: true }];
    const site = { host: 'example.net', upstream: 'app:8383', login: true };
    data.forwards = [
      {
        id: 'custom',
        externalPort: 4180,
        protocol: 'tcp',
        targetHostId: 'vm:10',
        targetPort: 8000,
        source: 'config',
        risk: 'ok',
        vhosts: [site],
      },
    ];
    const g = networkGraph(data);
    const id = socketId('vm:11', 8383);
    expect(g.sites.get(site)).toBe(id);
    expect(traceConnections(g, id).has('gateway:1')).toBe(true);
    expect(traceConnections(g, id).has('drive')).toBe(false);
    expect(traceConnections(g, socketId('vm:10', 8000)).has('internet')).toBe(true);
  });
  it('uses individual probes even when the collector merged the host edge', () => {
    const data = network();
    data.forwards = [
      {
        id: 'answered',
        externalPort: 443,
        targetHostId: 'edge',
        targetPort: 443,
        protocol: 'tcp',
        source: 'router',
        risk: 'ok',
        probe: { at: '17:15', state: 'open', detail: [] },
      },
      {
        id: 'stopped',
        externalPort: 8080,
        targetHostId: 'edge',
        targetPort: 80,
        protocol: 'tcp',
        source: 'router',
        risk: 'warn',
        probe: { at: '17:15', state: 'no-answer', detail: [] },
      },
    ];
    data.edges = [
      { id: 'fwd:combined', from: 'internet', to: 'edge', ports: '443, 8080', allowed: true, down: true },
      { id: 'internal', from: 'edge', to: 'devbox', ports: '8081', allowed: true },
    ];
    const graph = networkGraph(data);
    expect(traceConnections(graph, 'forward/answered').has('devbox')).toBe(true);
    expect(traceConnections(graph, 'forward/stopped').has('devbox')).toBe(false);
    expect(graph.byLink.get('to/stopped')?.stop).toBe('No answer');
    expect(graph.byLink.has('link/fwd:combined')).toBe(false);
  });
  it('bundles many parallel rules by destination while retaining individual protocols and every trace', () => {
    const data = network();
    data.edges = [];
    data.forwards = Array.from({ length: 44 }, (_, i) => ({
      id: `rule-${i}`,
      externalPort: 2000 + Math.floor(i / 2),
      targetPort: 3000 + Math.floor(i / 2),
      targetHostId: i < 16 ? 'media' : i < 40 ? 'games' : undefined,
      targetIp: i >= 40 ? '192.0.2.1' : undefined,
      protocol: i % 2 ? 'udp' : 'tcp',
      source: 'router',
      risk: 'unknown',
      probe: i === 1 ? { state: 'closed', at: '17:15', detail: [] } : undefined,
    }));
    const graph = networkGraph(data);
    const { doors, links } = mapLanes(graph);
    expect(doors.map((d) => d.label)).toEqual(['media', 'games', 'Unmapped']);
    // wan/in and wan/modem (internet → modem → router), then the bundles' entry and target links.
    expect(links).toHaveLength(7);
    expect(graph.names.get('forward/rule-0')).toBe('Port 2000/tcp');
    expect(graph.names.get('forward/rule-1')).toBe('Port 2000/udp');
    const media = traceConnections(graph, 'forwards/host/media');
    expect(media.has('media')).toBe(true);
    expect(media.has('games')).toBe(false);
    expect(media.has('forward/rule-15')).toBe(true);
    expect(media.has('forward/rule-16')).toBe(false);
    expect(media.has('to/rule-1')).toBe(true);
    expect(graph.byLink.get('to/rule-1')?.stop).toBe('Closed');
    const one = traceConnections(graph, 'forward/rule-0');
    expect(one.has('forward/rule-1')).toBe(false);
    expect(mapLanes(graph, one).doors.map((d) => d.id)).toEqual(['forward/rule-0']);
    const unknown = traceConnections(graph, 'forwards/unmapped');
    expect(unknown.has('router')).toBe(true);
    expect(unknown.has('media')).toBe(false);
    expect(graph.links.filter((l) => l.group && unknown.has(l.id) && l.door)).toHaveLength(4);
  });
  it('routes between adjacent guests without looping through their shared heading', () => {
    const rects = new Map([
      ['left', { x: 10, y: 62, width: 120, height: 90 }],
      ['right', { x: 164, y: 100, width: 120, height: 90 }],
      ['parent', { x: 10, y: 12, width: 274, height: 40 }],
    ]);
    const path = connectionPaths(
      rects,
      [{ id: 'local', group: 'Local', ports: '443', from: 'left', to: 'right' }],
      false,
      400,
    );
    expect(path[0]?.path).toBe('M130 107 C147 107 147 145 164 145');
  });
  it('keeps the same targets accessible in map and routes, including each grouped machine', () => {
    const { clusters, boundary, doors, exits } = mapLanes(graph);
    expect(clusters[0]?.columns[0]?.map((n) => n.id)).toEqual(['edge', 'media', 'games']);
    expect(clusters.flatMap((c) => c.columns.flat()).length + boundary.length + doors.length + exits.length + 1).toBe(
      graph.nodes.size,
    );
    const rects = new Map(
      [...graph.nodes.keys()].map((id, index) => [
        id,
        { x: (index % 5) * 210, y: Math.floor(index / 5) * 130, width: 150, height: 90 },
      ]),
    );
    for (const vertical of [true, false]) {
      const curves = connectionPaths(rects, graph.links, vertical, 900);
      expect(curves.length).toBe(graph.links.length);
      expect(curves.some((c) => c.path.includes('NaN'))).toBe(false);
    }
  });
  it('routes the internet through a cable modem to the router', () => {
    const data = network();
    data.nodes = [
      { id: 'internet', kind: 'internet', label: 'Internet', status: 'ok' },
      { id: 'modem:192.0.2.1', kind: 'modem', label: 'modem', status: 'ok' },
      { id: 'gateway:1', kind: 'router', label: 'Gate', status: 'ok' },
      { id: 'vm:10', label: 'web', kind: 'vm', status: 'ok' },
    ];
    data.edges = [];
    data.forwards = [
      {
        id: 'web',
        externalPort: 443,
        protocol: 'tcp',
        targetHostId: 'vm:10',
        targetPort: 443,
        source: 'router',
        risk: 'ok',
      },
    ];
    const edges = (g: ReturnType<typeof networkGraph>) =>
      g.links.filter((l) => l.id.startsWith('wan/') || l.id.startsWith('entry/')).map((l) => [l.from, l.to]);

    const withModem = networkGraph(data);
    expect(edges(withModem)).toEqual([
      ['internet', 'modem:192.0.2.1'],
      ['modem:192.0.2.1', 'gateway:1'],
      ['gateway:1', 'forward/web'],
    ]);
    expect(withModem.gateway).toBe('gateway:1');
    const trace = traceConnections(withModem, 'forward/web');
    for (const id of ['internet', 'wan/in', 'modem:192.0.2.1', 'wan/modem', 'gateway:1', 'vm:10'])
      expect(trace.has(id)).toBe(true);
    // A host behind the router traces back out through the modem too.
    expect(traceConnections(withModem, 'vm:10').has('modem:192.0.2.1')).toBe(true);

    // Without a modem, the internet links straight to the router, as before.
    const plain = networkGraph({ ...data, nodes: data.nodes.filter((n) => n.kind !== 'modem') });
    expect(edges(plain)).toEqual([
      ['internet', 'gateway:1'],
      ['gateway:1', 'forward/web'],
    ]);
    expect(traceConnections(plain, 'forward/web').has('wan/modem')).toBe(false);

    // A modem without a router is the gateway for forwards.
    const bare = networkGraph({ ...data, nodes: data.nodes.filter((n) => n.kind !== 'router') });
    expect(edges(bare)).toEqual([
      ['internet', 'modem:192.0.2.1'],
      ['modem:192.0.2.1', 'forward/web'],
    ]);
  });
});
