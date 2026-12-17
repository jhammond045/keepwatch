import type {
  LogLevel,
  LogLine,
  LogsQuery,
  NetworkView,
  NodeKind,
  PortForward,
  TopologyNode,
  VirtualHost,
} from '@keepwatch/shared';
import type { IconName } from './format';

const GB = 1024 ** 3;

export const MAP_WIDTH = 1280;
export const MAP_HEIGHT = 744;

export interface NodeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  shape: 'circle' | 'pill' | 'router' | 'group' | 'nas' | 'cams' | 'pool' | 'card';
}

export interface RenderedEdge {
  id: string;
  from: string;
  to: string;
  ends: string[];
  d: string;
  pts?: [[number, number], [number, number], [number, number], [number, number]];
  width: number;
  kind: 'in' | 'lan' | 'up' | 'blk';
  tone?: 'ok' | 'warn' | 'crit' | 'off';
  cut?: boolean;
  label?: string;
  labelT?: number;
  mark?: [number, number];
  ports: string;
  bytes24h?: number;
  attempts24h?: number;
  blockedBy?: string;
  forwardId?: string;
}

export interface TracedHop {
  nodeId: string;
  label: string;
  kind: NodeKind;
  portToNext?: string;
}

export interface TracedPath {
  targetNodeId: string;
  nodeIds: string[];
  edgeIds: string[];
  hops: TracedHop[];
  vhost?: VirtualHost;
  forward?: PortForward;
}

/**
 * Computes SVG stroke width from 24h byte volume using a smooth logarithmic scale.
 * Matches Glance map proportions: ~1.6px for tiny/unknown flows up to ~5.6px for heavy transfers.
 */
export function edgeStrokeWidth(bytes24h?: number): number {
  if (bytes24h == null || !Number.isFinite(bytes24h) || bytes24h <= 0) {
    return 1.8;
  }
  const gb = bytes24h / GB;
  const raw = 1.6 + Math.log10(gb + 1) * 1.6;
  return Number(Math.max(1.6, Math.min(5.6, raw)).toFixed(2));
}

/** Compact integer formatting matching Glance ("14k", "1.3k", "812", "0"). */
export function formatCompactCount(n: number | undefined): string {
  if (n == null || !Number.isFinite(n)) return '0';
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) {
    const k = (n / 1000).toFixed(1);
    return `${k.endsWith('.0') ? k.slice(0, -2) : k}k`;
  }
  return String(Math.round(n));
}

/** Strips lab domain suffixes for crisp virtual host labels. */
export function shortSiteName(host: string): string {
  const stripped = host.replace(/\.dev\.lab\.example\.net$/i, '').replace(/\.lab\.example\.net$/i, '');
  if (stripped !== host) return stripped;
  const parts = host.split('.');
  return parts.length > 2 ? (parts[0] ?? host) : host;
}

export function nodeGlyph(node: Pick<TopologyNode, 'id' | 'kind'>): IconName {
  if (node.kind === 'internet') return 'globe';
  if (node.kind === 'cloud') return 'cloud';
  if (node.kind === 'storage') return 'db';
  if (node.kind === 'router' || node.id === 'router' || node.id === 'gateway') return 'router';
  if (node.kind === 'modem') return 'plug';
  if (node.kind === 'nas' || node.id === 'nas') return 'nas';
  if (node.kind === 'device' || node.id === 'cams') return 'camera';
  if (node.kind === 'hypervisor' || node.id === 'pve') return 'server';
  const byId: Record<string, IconName> = {
    edge: 'route',
    home: 'home',
    media: 'play',
    games: 'game',
    devbox: 'code',
    rclone: 'sync',
  };
  return byId[node.id] ?? (node.kind === 'lxc' ? 'cube' : 'server');
}

export function nodeDisplayName(node: Pick<TopologyNode, 'id' | 'label'>): string {
  if (node.label === 'homeassistant' || node.id === 'home') return 'home';
  if (node.id === 'router') return 'gateway';
  if (node.id === 'cams') return 'cameras';
  if (node.id === 'drive') return 'Drive';
  return node.label;
}

const DEFAULT_LANE_BY_KIND: Record<NodeKind, number> = {
  internet: 0,
  modem: 0,
  router: 1,
  hypervisor: 2,
  vm: 2,
  lxc: 3,
  nas: 4,
  storage: 4,
  device: 4,
  cloud: 5,
};

/**
 * Deterministic layout for topology nodes in the 1280×744 map world.
 * Uses `lane` and `row` hints when supplied (producing the exact Glance map layout for the demo lab),
 * and gracefully places any arbitrary live-server topology.
 */
export function layoutTopology(
  nodes: TopologyNode[],
  forwards: PortForward[],
  options: {
    hasHypervisorPool?: boolean;
    /** A NAS with nothing to show inside gets a short card. */
    compactNas?: boolean;
    /** Desktop NAS card height sized to its content (see `nasCardHeight`); wins over `compactNas`. */
    nasHeight?: number;
    /** Room for a "+N" door below the drawn ones. */
    extraDoors?: number;
  } = {},
): Record<string, NodeBox> {
  const boxes: Record<string, NodeBox> = {};
  const colA = 396;
  const colB = 650;
  const colW = 200;
  const rowH = 84;
  const rowY = (r: number) => 152 + Math.max(0, r - 1) * 104;

  // Group children by parentId so hypervisor containers can wrap their guests
  const childrenByParent = new Map<string, TopologyNode[]>();
  for (const n of nodes) {
    if (n.parentId) {
      const list = childrenByParent.get(n.parentId) ?? [];
      list.push(n);
      childrenByParent.set(n.parentId, list);
    }
  }

  // Track occupied row slots per lane for nodes missing explicit row hints
  const laneNextRow = new Map<number, number>();
  const allocRow = (lane: number, hint?: number): number => {
    if (hint != null) {
      laneNextRow.set(lane, Math.max(laneNextRow.get(lane) ?? 1, hint + 1));
      return hint;
    }
    const next = laneNextRow.get(lane) ?? 1;
    laneNextRow.set(lane, next + 1);
    return next;
  };

  for (const n of nodes) {
    if (childrenByParent.has(n.id)) continue; // Container placed after children
    const lane = n.lane ?? DEFAULT_LANE_BY_KIND[n.kind] ?? 2;

    if (n.kind === 'internet') {
      boxes[n.id] = { id: n.id, x: 40, y: 352, w: 112, h: 112, shape: 'circle' };
    } else if (n.kind === 'cloud') {
      boxes[n.id] = { id: n.id, x: 1150, y: 262, w: 112, h: 112, shape: 'circle' };
    } else if (n.kind === 'router') {
      const doorCount = Math.max(forwards.length + (options.extraDoors ?? 0), 1);
      const h = Math.max(180, 102 + doorCount * 36 - 8);
      boxes[n.id] = { id: n.id, x: 194, y: 252, w: 128, h, shape: 'router' };
    } else if (n.kind === 'nas') {
      const h = options.nasHeight ?? (options.compactNas ? 96 : 326);
      boxes[n.id] = { id: n.id, x: 920, y: 152, w: 186, h, shape: 'nas' };
    } else if (n.kind === 'device') {
      const row = allocRow(lane, n.row);
      const y = row >= 4 ? 500 : rowY(row);
      boxes[n.id] = { id: n.id, x: 920, y, w: 186, h: 72, shape: 'cams' };
    } else {
      const row = allocRow(lane, n.row);
      let x = colA;
      if (lane === 3) x = colB;
      else if (lane === 4) x = 920;
      else if (lane >= 5) x = 1150;
      else if (lane <= 1) x = 194;
      boxes[n.id] = { id: n.id, x, y: rowY(row), w: colW, h: rowH, shape: 'card' };
    }
  }

  separateColumns(boxes);

  // Place container nodes (e.g. hypervisor `pve`) wrapping their children
  for (const [parentId, kids] of childrenByParent.entries()) {
    const kidBoxes = kids.map((k) => boxes[k.id]).filter((b): b is NodeBox => Boolean(b));
    if (kidBoxes.length === 0) {
      boxes[parentId] = { id: parentId, x: 374, y: 92, w: 498, h: 566, shape: 'group' };
      continue;
    }
    const minX = Math.min(...kidBoxes.map((b) => b.x));
    const maxX = Math.max(...kidBoxes.map((b) => b.x + b.w));
    const minY = Math.min(...kidBoxes.map((b) => b.y));
    const maxY = Math.max(...kidBoxes.map((b) => b.y + b.h));
    const padX = 22;
    const padTop = 60;
    const poolExtra = options.hasHypervisorPool ? 110 : 28;
    boxes[parentId] = {
      id: parentId,
      x: minX - padX,
      y: Math.max(24, minY - padTop),
      w: maxX - minX + padX * 2,
      h: maxY - minY + padTop + poolExtra,
      shape: 'group',
    };
  }

  // Handle standalone hypervisors without children
  const late: NodeBox[] = [];
  for (const n of nodes) {
    if (!boxes[n.id]) {
      const lane = n.lane ?? DEFAULT_LANE_BY_KIND[n.kind] ?? 2;
      const row = allocRow(lane, n.row);
      const x = lane === 3 ? colB : lane >= 4 ? 920 : colA;
      const box: NodeBox = { id: n.id, x, y: rowY(row), w: colW, h: rowH, shape: 'card' };
      boxes[n.id] = box;
      late.push(box);
    }
  }
  if (late.length > 0) separateColumns(boxes, new Set(late.map((b) => b.id)));

  return boxes;
}

/** What a NAS card draws inside, top to bottom. */
export interface NasCardParts {
  bays: boolean;
  bar: boolean;
  raid: boolean;
  shares: number;
}

/**
 * Height of the desktop NAS card from what it shows (CSS `.mn.nasn`: 12 px padding, 9 px gaps, 34 px header, 26 px
 * bays, 8 px bar, 26 px RAID chip, 28 px share rows 6 px apart). Never shorter than the compact card.
 */
export function nasCardHeight(parts: NasCardParts): number {
  const shares = Math.min(parts.shares, 4);
  const rows = [34];
  if (parts.bays) rows.push(26);
  if (parts.bar) rows.push(8);
  if (parts.raid) rows.push(26);
  if (shares > 0) rows.push(shares * 28 + (shares - 1) * 6);
  const content = rows.reduce((a, b) => a + b, 0) + (rows.length - 1) * 9;
  return Math.max(96, 24 + content + 4);
}

/** Where LAN edges land on the NAS card, as a fraction of its height (the demo lab's hand-placed anchors). */
function nasAnchorY(box: NodeBox, from: string): number {
  const frac = from === 'devbox' ? 0.25 : from === 'media' ? 0.45 : from === 'rclone' ? 0.85 : 0.5;
  return Math.round(box.y + box.h * frac);
}

const COLUMN_GAP = 20;

/**
 * Pushes boxes that share a column down until none overlap. Live servers can hand us duplicate or missing row hints
 * (and any number of hosts), so cards must never stack on top of each other. The demo layout is already clear and
 * stays untouched. `onlyMove` limits which boxes may move (the rest act as fixed obstacles).
 */
function separateColumns(boxes: Record<string, NodeBox>, onlyMove?: Set<string>): void {
  const all = Object.values(boxes);
  const overlapsX = (a: NodeBox, b: NodeBox) => a.x < b.x + b.w && b.x < a.x + a.w;
  // First pass: every non-group box may move, in top-down order. Later pass: only `onlyMove`, around everything else.
  const movers = all
    .filter((b) => (onlyMove ? onlyMove.has(b.id) : b.shape !== 'group'))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const placed = onlyMove ? all.filter((b) => !onlyMove.has(b.id)) : [];
  for (const box of movers) {
    let moved = true;
    while (moved) {
      moved = false;
      for (const other of placed) {
        if (overlapsX(box, other) && box.y < other.y + other.h + COLUMN_GAP && other.y < box.y + box.h) {
          box.y = other.y + other.h + COLUMN_GAP;
          moved = true;
        }
      }
    }
    placed.push(box);
  }
}

/** Phone map: one column read top to bottom. */
export const VMAP_WIDTH = 360;
const V_PAD = 12;
const V_INNER = VMAP_WIDTH - V_PAD * 2;
const V_GAP = 36;
const V_COL_GAP = 10;
const V_ROW_GAP = 24;
const V_CARD_H = 88;
const V_CLOUD = 96;
const V_DOOR_COLS = 3;
const V_DOOR_H = 48;
const V_DOOR_GAP = 8;
const V_ROUTER_HEAD = 62;

const GUEST_KINDS = new Set<NodeKind>(['hypervisor', 'vm', 'lxc']);
const STORE_KINDS = new Set<NodeKind>(['nas', 'storage', 'device']);

/** Rows first, then lanes: the demo's hand-placed hints read left to right, top to bottom in the 2-column grid. */
const byHints = (a: TopologyNode, b: TopologyNode) => (a.row ?? 99) - (b.row ?? 99) || (a.lane ?? 0) - (b.lane ?? 0);

/**
 * Phone layout in a {@link VMAP_WIDTH}-wide column: internet pill → router with a wrapping grid of door chips →
 * hypervisor groups with their guests in 2 columns → NAS / devices → cloud nodes. Same options as `layoutTopology`.
 */
export function layoutTopologyVertical(
  nodes: TopologyNode[],
  forwards: PortForward[],
  options: Parameters<typeof layoutTopology>[2] = {},
): Record<string, NodeBox> {
  const boxes: Record<string, NodeBox> = {};
  const ids = new Set(nodes.map((n) => n.id));
  const kids = new Map<string, TopologyNode[]>();
  for (const n of nodes) {
    if (n.parentId && ids.has(n.parentId)) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n]);
  }
  const free = (n: TopologyNode) => !boxes[n.id] && !kids.has(n.id) && !(n.parentId && ids.has(n.parentId));
  const place = (n: TopologyNode, x: number, y: number, w: number, h: number, shape: NodeBox['shape']) => {
    boxes[n.id] = { id: n.id, x, y, w, h, shape };
  };
  /** 2-column card grid starting at `top`; returns its bottom. */
  const grid = (items: TopologyNode[], x: number, top: number, width: number): number => {
    const cw = (width - V_COL_GAP) / 2;
    items.forEach((n, i) => {
      const row = Math.floor(i / 2);
      place(n, x + (i % 2) * (cw + V_COL_GAP), top + row * (V_CARD_H + V_ROW_GAP), cw, V_CARD_H, 'card');
    });
    const rows = Math.ceil(items.length / 2);
    return top + rows * V_CARD_H + Math.max(0, rows - 1) * V_ROW_GAP;
  };

  let y = 16;
  for (const n of nodes.filter((n) => n.kind === 'internet' && free(n))) {
    place(n, V_PAD, y, 156, 48, 'pill');
    y += 48 + V_GAP;
  }

  const doorCount = Math.max(forwards.length + (options.extraDoors ?? 0), 1);
  const doorRows = Math.ceil(doorCount / V_DOOR_COLS);
  const routerH = V_ROUTER_HEAD + doorRows * V_DOOR_H + (doorRows - 1) * V_DOOR_GAP + 14;
  for (const n of nodes.filter((n) => n.kind === 'router' && free(n))) {
    place(n, V_PAD, y, V_INNER, routerH, 'router');
    y += routerH + V_GAP;
  }

  for (const n of nodes.filter((n) => kids.has(n.id))) {
    const top = y;
    const bottom = grid([...(kids.get(n.id) ?? [])].sort(byHints), V_PAD + 12, top + 56, V_INNER - 24);
    const h = bottom - top + (options.hasHypervisorPool ? 110 : 16);
    place(n, V_PAD, top, V_INNER, h, 'group');
    y = top + h + V_GAP;
  }

  const loose = nodes.filter((n) => GUEST_KINDS.has(n.kind) && free(n)).sort(byHints);
  if (loose.length > 0) y = grid(loose, V_PAD, y, V_INNER) + V_GAP;

  // NAS / storage / devices: two columns, each next item into the shorter one.
  const store = nodes.filter((n) => STORE_KINDS.has(n.kind) && free(n)).sort(byHints);
  if (store.length > 0) {
    const cw = (V_INNER - V_COL_GAP) / 2;
    const colY = [y, y];
    for (const n of store) {
      const col = (colY[0] ?? y) <= (colY[1] ?? y) ? 0 : 1;
      const top = colY[col] ?? y;
      const [h, shape]: [number, NodeBox['shape']] =
        n.kind === 'nas'
          ? [options.compactNas ? 96 : 290, 'nas']
          : n.kind === 'device'
            ? [72, 'cams']
            : [V_CARD_H, 'card'];
      place(n, V_PAD + col * (cw + V_COL_GAP), top, cw, h, shape);
      colY[col] = top + h + V_ROW_GAP;
    }
    y = Math.max(...colY) - V_ROW_GAP + V_GAP;
  }

  // Cloud nodes (and anything unexpected) at the bottom, two per row; a lone one sits in the middle.
  const rest = nodes.filter(free);
  const cw = (V_INNER - V_COL_GAP) / 2;
  rest.forEach((n, i) => {
    const alone = i % 2 === 0 && i === rest.length - 1;
    const cx = alone ? VMAP_WIDTH / 2 : V_PAD + (i % 2) * (cw + V_COL_GAP) + cw / 2;
    const top = y + Math.floor(i / 2) * (V_CLOUD + 28 + V_ROW_GAP);
    if (n.kind === 'cloud' || n.kind === 'internet') place(n, cx - V_CLOUD / 2, top, V_CLOUD, V_CLOUD, 'circle');
    else place(n, cx - cw / 2, top, cw, V_CARD_H, 'card');
  });

  return boxes;
}

/** A router door's rectangle in world space: a full-width row on desktop, a wrapping 3-column chip on phone. */
export function routerDoorSlot(
  router: NodeBox,
  index: number,
  vertical = false,
): { x: number; y: number; w: number; h: number } {
  if (!vertical) return { x: router.x - 6, y: routerDoorY(router, index) - 15, w: router.w - 4, h: 30 };
  const w = (router.w - 24 - V_DOOR_GAP * (V_DOOR_COLS - 1)) / V_DOOR_COLS;
  return {
    x: router.x + 12 + (index % V_DOOR_COLS) * (w + V_DOOR_GAP),
    y: router.y + V_ROUTER_HEAD + Math.floor(index / V_DOOR_COLS) * (V_DOOR_H + V_DOOR_GAP),
    w,
    h: V_DOOR_H,
  };
}

/** Map world size: the fixed Glance canvas (or the phone column), grown when a live lab needs more room. */
export function mapWorldSize(boxes: Record<string, NodeBox>, vertical = false): { w: number; h: number } {
  let w = vertical ? VMAP_WIDTH : MAP_WIDTH;
  let h = vertical ? 0 : MAP_HEIGHT;
  for (const b of Object.values(boxes)) {
    w = Math.max(w, b.x + b.w + (vertical ? V_PAD : 40));
    // Phone: room under the last row for circle captions and the floating Legend / Trace buttons.
    h = Math.max(h, b.y + b.h + (vertical ? 96 : 40));
  }
  return { w, h };
}

/**
 * The doors the map draws: one per port and target (TCP/UDP twins merged). Labs with more than `max` keep the ones
 * that matter first (sites behind a proxy, then risky ports) and report how many are left for Exposure.
 */
export function mapDoors(forwards: PortForward[], max = 8): { doors: PortForward[]; hidden: number } {
  const unique = new Map<string, PortForward>();
  for (const f of forwards) {
    const key = `${f.externalPort}>${f.targetHostId ?? f.targetIp ?? ''}`;
    const seen = unique.get(key);
    if (!seen || (!seen.vhosts?.length && f.vhosts?.length)) unique.set(key, f);
  }
  const doors = [...unique.values()];
  if (doors.length <= max) return { doors, hidden: 0 };
  const rank = (f: PortForward) =>
    f.vhosts?.length ? 0 : f.risk === 'crit' || f.risk === 'down' ? 1 : f.risk === 'warn' ? 2 : 3;
  const sorted = doors.sort((a, b) => rank(a) - rank(b) || a.externalPort - b.externalPort);
  return { doors: sorted.slice(0, max), hidden: sorted.length - max };
}

export function routerDoorY(routerBox: NodeBox, index: number): number {
  return routerBox.y + 102 + index * 36;
}

type Side = 'l' | 'r' | 't' | 'b';
const NORMALS: Record<Side, [number, number]> = {
  l: [-1, 0],
  r: [1, 0],
  t: [0, -1],
  b: [0, 1],
};

const r1 = (v: number) => Math.round(v * 10) / 10;

function anchor(box: NodeBox, side: Side, at?: number): [number, number] {
  if (side === 'l') return [box.x, at ?? box.y + box.h / 2];
  if (side === 'r') return [box.x + box.w, at ?? box.y + box.h / 2];
  if (side === 't') return [at ?? box.x + box.w / 2, box.y];
  return [at ?? box.x + box.w / 2, box.y + box.h];
}

function circleEdgePoint(box: NodeBox, toward: [number, number]): { p: [number, number]; n: [number, number] } {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const rad = box.w / 2;
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  const len = Math.hypot(dx, dy) || 1;
  const n: [number, number] = [dx / len, dy / len];
  return { p: [r1(cx + n[0] * rad), r1(cy + n[1] * rad)], n };
}

function makeCurve(
  a: [number, number],
  sa: Side | [number, number],
  b: [number, number],
  sb: Side | [number, number],
  bend?: number,
): { d: string; pts: [[number, number], [number, number], [number, number], [number, number]] } {
  const na = Array.isArray(sa) ? sa : NORMALS[sa];
  const nb = Array.isArray(sb) ? sb : NORMALS[sb];
  const dist = bend ?? Math.max(22, Math.min(150, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.42));
  const p0: [number, number] = [r1(a[0]), r1(a[1])];
  const p1: [number, number] = [r1(a[0] + na[0] * dist), r1(a[1] + na[1] * dist)];
  const p2: [number, number] = [r1(b[0] + nb[0] * dist), r1(b[1] + nb[1] * dist)];
  const p3: [number, number] = [r1(b[0]), r1(b[1])];
  return {
    d: `M${p0[0]},${p0[1]} C${p1[0]},${p1[1]} ${p2[0]},${p2[1]} ${p3[0]},${p3[1]}`,
    pts: [p0, p1, p2, p3],
  };
}

export function pointOnBezier(
  pts: [[number, number], [number, number], [number, number], [number, number]],
  t: number,
): [number, number] {
  const u = 1 - t;
  const x = u * u * u * pts[0][0] + 3 * u * u * t * pts[1][0] + 3 * u * t * t * pts[2][0] + t * t * t * pts[3][0];
  const y = u * u * u * pts[0][1] + 3 * u * u * t * pts[1][1] + 3 * u * t * t * pts[2][1] + t * t * t * pts[3][1];
  return [r1(x), r1(y)];
}

/** A port pill drawn on an edge: centre point and width in world px (21 px tall). */
export interface EdgeLabelSpot {
  x: number;
  y: number;
  w: number;
  text: string;
}

const LABEL_H = 21;

/**
 * Port pills for the edges in `ids` (in order), one per edge, skipping any that would overlap one already placed so
 * the map never shows a pile of numbers.
 */
export function placeEdgeLabels(edges: RenderedEdge[], ids: ReadonlySet<string>): Map<string, EdgeLabelSpot> {
  const placed = new Map<string, EdgeLabelSpot>();
  for (const e of edges) {
    if (!e.label || !e.pts || !ids.has(e.id)) continue;
    const [x, y] = pointOnBezier(e.pts, e.labelT ?? 0.5);
    const spot = { x, y, w: e.label.length * 7 + 16, text: e.label };
    const hit = [...placed.values()].some(
      (o) => Math.abs(o.x - spot.x) * 2 < o.w + spot.w + 4 && Math.abs(o.y - spot.y) < LABEL_H + 2,
    );
    if (!hit) placed.set(e.id, spot);
  }
  return placed;
}

function shortPortLabel(ports: string): string {
  const first = ports.split(',')[0]?.trim() ?? ports;
  if (first.includes('5173')) return '5173+';
  return first.replace(/\s+(NFS|SMB)$/i, '');
}

/** Top/bottom anchors when one box sits above the other, side anchors when they share a row (phone layout). */
function verticalCurve(a: NodeBox, b: NodeBox): ReturnType<typeof makeCurve> {
  if (b.y >= a.y + a.h - 4) return makeCurve(anchor(a, 'b'), 'b', anchor(b, 't'), 't');
  if (a.y >= b.y + b.h - 4) return makeCurve(anchor(a, 't'), 't', anchor(b, 'b'), 'b');
  return a.x < b.x
    ? makeCurve(anchor(a, 'r'), 'r', anchor(b, 'l'), 'l')
    : makeCurve(anchor(a, 'l'), 'l', anchor(b, 'r'), 'r');
}

/**
 * Builds the SVG edge geometry for the Map canvas from a `NetworkView`. `vertical` routes edges for the phone layout
 * (`layoutTopologyVertical`): top/bottom anchors, forwards from each door chip down to its target.
 */
export function buildMapEdges(
  network: NetworkView,
  boxes: Record<string, NodeBox>,
  traceTargetPort?: string,
  vertical = false,
): RenderedEdge[] {
  const out: RenderedEdge[] = [];
  const internetBox = boxes.internet;
  const routerNode = network.nodes.find((n) => n.kind === 'router');
  const routerBox = routerNode ? boxes[routerNode.id] : undefined;
  const nodeMap = new Map(network.nodes.map((n) => [n.id, n]));

  // Track which internet -> host edges are rendered via router doors so we don't duplicate them
  const coveredForwardEdges = new Set<string>();

  if (internetBox && routerBox && routerNode) {
    const targetForwardCounts = new Map<string, number>();
    const targetForwardSeen = new Map<string, number>();
    for (const f of network.forwards) {
      if (f.targetHostId) {
        targetForwardCounts.set(f.targetHostId, (targetForwardCounts.get(f.targetHostId) ?? 0) + 1);
      }
    }

    network.forwards.forEach((f, idx) => {
      const targetId = f.targetHostId;
      const targetBox = targetId ? boxes[targetId] : undefined;
      if (!targetId || !targetBox) return;

      const matchingEdge = network.edges.find(
        (e) =>
          e.from === 'internet' &&
          e.to === targetId &&
          e.allowed &&
          (e.ports === String(f.externalPort) || e.ports.startsWith(String(f.externalPort))),
      );
      if (matchingEdge) coveredForwardEdges.add(matchingEdge.id);

      const y = routerDoorY(routerBox, idx);
      const w = edgeStrokeWidth(matchingEdge?.bytes24h);
      const targetNode = nodeMap.get(targetId);
      const isCut = Boolean(matchingEdge?.down || targetNode?.status === 'down');
      const tone = f.risk === 'ok' ? 'ok' : f.risk === 'crit' || f.risk === 'down' ? 'crit' : 'warn';
      const totalForTarget = targetForwardCounts.get(targetId) ?? 1;
      const seenIdx = targetForwardSeen.get(targetId) ?? 0;
      targetForwardSeen.set(targetId, seenIdx + 1);

      let segA: ReturnType<typeof makeCurve>;
      let segB: ReturnType<typeof makeCurve>;
      if (vertical) {
        // Internet pill → top of the router above the door's column; door chip → down to the target's top.
        const slot = routerDoorSlot(routerBox, idx, true);
        const doorX = slot.x + slot.w / 2;
        segA = makeCurve(anchor(internetBox, 'b'), 'b', anchor(routerBox, 't', doorX), 't', 18);
        const spread = Math.min(18, (targetBox.w - 40) / Math.max(1, totalForTarget - 1));
        const tx = targetBox.x + targetBox.w / 2 + (seenIdx - (totalForTarget - 1) / 2) * spread;
        segB = makeCurve([doorX, slot.y + slot.h], 'b', anchor(targetBox, 't', tx), 't');
      } else {
        const s = circleEdgePoint(internetBox, [routerBox.x - 6, y]);
        segA = makeCurve(s.p, s.n, [routerBox.x - 6, y], 'l', 20);
        const targetY = totalForTarget > 1 ? targetBox.y + 32 + seenIdx * 22 : targetBox.y + targetBox.h / 2;
        segB = makeCurve(anchor(routerBox, 'r', y), 'r', anchor(targetBox, 'l', targetY), 'l', 34);
      }
      out.push({
        id: `in-${f.id}-a`,
        from: 'internet',
        to: routerNode.id,
        ends: ['internet', routerNode.id],
        ...segA,
        width: w,
        kind: 'in',
        tone,
        cut: isCut,
        ports: String(f.externalPort),
        bytes24h: matchingEdge?.bytes24h,
        forwardId: f.id,
      });

      out.push({
        id: `in-${f.id}-b`,
        from: routerNode.id,
        to: targetId,
        ends: [routerNode.id, targetId],
        ...segB,
        width: w,
        kind: 'in',
        tone,
        cut: isCut,
        ports: String(f.externalPort),
        bytes24h: matchingEdge?.bytes24h,
        forwardId: f.id,
      });
    });
  }

  // Remaining edges (LAN, outbound cloud, blocked)
  const nasBox = boxes.nas;
  const driveBox = boxes.drive;

  for (const e of network.edges) {
    if (coveredForwardEdges.has(e.id)) continue;
    const fromBox = boxes[e.from];
    const toBox = boxes[e.to];

    // Special case: outbound rclone → internet visually renders as nas → drive cloud sync arc (matching Glance mock)
    if (e.from === 'rclone' && e.to === 'internet' && nasBox && driveBox) {
      const syncY = nasAnchorY(nasBox, 'media');
      const from = vertical ? anchor(nasBox, 'b') : anchor(nasBox, 'r', syncY);
      const targetPt = circleEdgePoint(driveBox, vertical ? from : [nasBox.x + nasBox.w, syncY]);
      const c = vertical ? makeCurve(from, 'b', targetPt.p, targetPt.n) : makeCurve(from, 'r', targetPt.p, 'l');
      out.push({
        id: 'out-nas-drive',
        from: 'nas',
        to: 'drive',
        ends: ['nas', 'drive', 'rclone'],
        ...c,
        width: edgeStrokeWidth(e.bytes24h),
        kind: 'up',
        ports: e.ports,
        bytes24h: e.bytes24h,
      });
      continue;
    }

    // Skip generic outbound internet edges from devbox/media to avoid cluttering the left side (matches mock)
    if (e.allowed && e.to === 'internet' && e.via === 'outbound') {
      continue;
    }

    if (!fromBox || !toBox) continue;

    const fromNode = nodeMap.get(e.from);
    const toNode = nodeMap.get(e.to);
    const isCut = Boolean(e.down || fromNode?.status === 'down' || toNode?.status === 'down');

    // Blocked edges
    if (!e.allowed) {
      if (vertical && e.to === 'internet') {
        // Blocked on the way out: a short stub above the card instead of a line across the whole column.
        const x = fromBox.x + fromBox.w / 2;
        out.push({
          id: `blk-${e.id}`,
          from: e.from,
          to: e.to,
          ends: [e.from, 'internet', routerNode?.id ?? 'router'],
          d: `M${x} ${fromBox.y} L${x} ${fromBox.y - 14}`,
          width: 2,
          kind: 'blk',
          mark: [x, fromBox.y - 14],
          ports: e.ports,
          attempts24h: e.attempts24h,
          blockedBy: e.blockedBy,
        });
        continue;
      }
      if (vertical) {
        const c = verticalCurve(fromBox, toBox);
        out.push({
          id: `blk-${e.id}`,
          from: e.from,
          to: e.to,
          ends: [e.from, e.to],
          ...c,
          width: 2,
          kind: 'blk',
          mark: pointOnBezier(c.pts, 0.5),
          ports: e.ports,
          attempts24h: e.attempts24h,
          blockedBy: e.blockedBy,
        });
        continue;
      }
      if (e.from === 'cams' && e.to === 'internet' && routerBox) {
        // Bottom perimeter blocked bus from cameras back toward gateway wall
        const rx = routerBox.x + routerBox.w / 2;
        const ry = routerBox.y + routerBox.h;
        const cy = fromBox.y + fromBox.h / 2;
        const d = `M${rx} ${ry} C${rx} ${ry + 120} ${rx + 4} 676 ${rx + 72} 676 L872 676 C902 676 898 ${cy} ${fromBox.x} ${cy}`;
        out.push({
          id: `blk-${e.id}`,
          from: e.from,
          to: e.to,
          ends: [e.from, 'internet', routerNode?.id ?? 'router'],
          d,
          width: 2,
          kind: 'blk',
          mark: [rx, ry + 76],
          ports: e.ports,
          attempts24h: e.attempts24h,
          blockedBy: e.blockedBy,
        });
        continue;
      }
      if (e.from === 'games' && e.to === 'nas') {
        const y = fromBox.y + fromBox.h / 2 + 26;
        const x1 = fromBox.x + fromBox.w;
        out.push({
          id: `blk-${e.id}`,
          from: e.from,
          to: e.to,
          ends: [e.from, e.to],
          d: `M${x1} ${y} L${x1 + 38} ${y}`,
          width: 2,
          kind: 'blk',
          mark: [x1 + 40, y],
          ports: e.ports,
          attempts24h: e.attempts24h,
          blockedBy: e.blockedBy,
        });
        continue;
      }
      const c = makeCurve(anchor(fromBox, 'r'), 'r', anchor(toBox, 'l'), 'l');
      out.push({
        id: `blk-${e.id}`,
        from: e.from,
        to: e.to,
        ends: [e.from, e.to],
        ...c,
        width: 2,
        kind: 'blk',
        mark: pointOnBezier(c.pts, 0.5),
        ports: e.ports,
        attempts24h: e.attempts24h,
        blockedBy: e.blockedBy,
      });
      continue;
    }

    // Allowed LAN edges with clean geometric routing
    const sameColumn = Math.abs(fromBox.x - toBox.x) < 20;
    let c: ReturnType<typeof makeCurve>;
    let label: string | undefined = shortPortLabel(e.ports);
    let labelT = 0.5;

    if (vertical) {
      c = verticalCurve(fromBox, toBox);
      // Short hops between neighbours have no room for a port pill.
      if (Math.hypot(c.pts[3][0] - c.pts[0][0], c.pts[3][1] - c.pts[0][1]) < 60) label = undefined;
      else if (e.from === 'edge' && e.to === 'devbox') label = traceTargetPort ?? label;
    } else if (e.from === 'edge' && e.to === 'devbox') {
      c = makeCurve(anchor(fromBox, 'r'), 'r', anchor(toBox, 'l'), 'l');
      label = traceTargetPort ?? shortPortLabel(e.ports);
    } else if (sameColumn && toBox.y > fromBox.y && toBox.y - (fromBox.y + fromBox.h) <= 40) {
      // Vertically adjacent in the same column (e.g., edge → home)
      c = makeCurve(anchor(fromBox, 'b'), 'b', anchor(toBox, 't'), 't', 8);
      label = undefined;
    } else if (sameColumn) {
      // Same column with gap (e.g., edge → media): bow nicely around the right side
      c = makeCurve(anchor(fromBox, 'r', fromBox.y + 54), 'r', anchor(toBox, 'r', toBox.y + 34), 'r', 30);
    } else if (e.to === 'nas') {
      const nasY = nasAnchorY(toBox, e.from);
      const srcY = e.from === 'media' ? fromBox.y + 50 : fromBox.y + fromBox.h / 2;
      c = makeCurve(anchor(fromBox, 'r', srcY), 'r', anchor(toBox, 'l', nasY), 'l');
      if (e.from === 'media') labelT = 0.62;
    } else if (fromBox.x < toBox.x) {
      c = makeCurve(anchor(fromBox, 'r'), 'r', anchor(toBox, 'l'), 'l');
    } else {
      c = makeCurve(anchor(fromBox, 'l'), 'l', anchor(toBox, 'r'), 'r');
    }

    out.push({
      id: `lan-${e.from}-${e.to}`,
      from: e.from,
      to: e.to,
      ends: [e.from, e.to],
      ...c,
      width: edgeStrokeWidth(e.bytes24h),
      kind: 'lan',
      cut: isCut,
      label,
      labelT,
      ports: e.ports,
      bytes24h: e.bytes24h,
    });
  }

  return out;
}

/**
 * Traces the shortest allowed path from `startNodeId` (default `"internet"`) to `targetNodeId`
 * through router forwards and allowed non-down topology edges.
 */
export function tracePath(
  network: NetworkView,
  targetNodeId: string,
  options: { startNodeId?: string; vhost?: VirtualHost } = {},
): TracedPath | null {
  const startNodeId = options.startNodeId ?? 'internet';
  const nodeMap = new Map(network.nodes.map((n) => [n.id, n]));
  if (!nodeMap.has(startNodeId) || !nodeMap.has(targetNodeId)) {
    return null;
  }

  const routerNode = network.nodes.find((n) => n.kind === 'router');

  interface Step {
    to: string;
    edgeId: string;
    port: string;
    forward?: PortForward;
  }

  // Build adjacency list matching the rendered map edge IDs
  const adj = new Map<string, Step[]>();
  const addStep = (from: string, step: Step) => {
    const list = adj.get(from) ?? [];
    list.push(step);
    adj.set(from, list);
  };

  if (routerNode) {
    for (const f of network.forwards) {
      if (!f.targetHostId) continue;
      const targetNode = nodeMap.get(f.targetHostId);
      if (targetNode?.status === 'down') continue;
      addStep('internet', {
        to: routerNode.id,
        edgeId: `in-${f.id}-a`,
        port: String(f.externalPort),
        forward: f,
      });
      addStep(routerNode.id, {
        to: f.targetHostId,
        edgeId: `in-${f.id}-b`,
        port: String(f.externalPort),
        forward: f,
      });
    }
  }

  for (const e of network.edges) {
    if (!e.allowed || e.down) continue;
    const toNode = nodeMap.get(e.to);
    if (toNode?.status === 'down') continue;
    if (e.from === 'internet' && routerNode) continue; // Already routed via router doors
    if (e.from === 'rclone' && e.to === 'internet' && nodeMap.has('drive')) {
      addStep('nas', { to: 'drive', edgeId: 'out-nas-drive', port: e.ports });
      continue;
    }
    addStep(e.from, {
      to: e.to,
      edgeId: `lan-${e.from}-${e.to}`,
      port: shortPortLabel(e.ports),
    });
  }

  // If tracing a specific VirtualHost (e.g. preview-a → devbox:5183), prefer the forward that owns it
  if (options.vhost) {
    const ownerForward = network.forwards.find((f) => f.vhosts?.some((v) => v.host === options.vhost?.host));
    const [upHostRaw, upPort] = options.vhost.upstream.split(':');
    const upHostId = upHostRaw === 'homeassistant' ? 'home' : (upHostRaw ?? targetNodeId);
    if (ownerForward?.targetHostId && routerNode) {
      const proxyId = ownerForward.targetHostId;
      const nodeIds =
        upHostId === proxyId ? ['internet', routerNode.id, proxyId] : ['internet', routerNode.id, proxyId, upHostId];
      const edgeIds =
        upHostId === proxyId
          ? [`in-${ownerForward.id}-a`, `in-${ownerForward.id}-b`]
          : [`in-${ownerForward.id}-a`, `in-${ownerForward.id}-b`, `lan-${proxyId}-${upHostId}`];
      const hops: TracedHop[] = nodeIds.map((id, i) => {
        const node = nodeMap.get(id);
        let portToNext: string | undefined;
        if (i === 0 || i === 1) portToNext = String(ownerForward.externalPort);
        else if (i === 2 && nodeIds.length > 3) portToNext = upPort ?? String(ownerForward.targetPort);
        return {
          nodeId: id,
          label: node ? nodeDisplayName(node) : id,
          kind: node?.kind ?? 'vm',
          portToNext,
        };
      });
      return {
        targetNodeId: upHostId,
        nodeIds,
        edgeIds,
        hops,
        vhost: options.vhost,
        forward: ownerForward,
      };
    }
  }

  // Standard BFS shortest path
  interface QueueEntry {
    nodeId: string;
    nodeIds: string[];
    edgeIds: string[];
    ports: string[];
    forward?: PortForward;
  }

  const queue: QueueEntry[] = [{ nodeId: startNodeId, nodeIds: [startNodeId], edgeIds: [], ports: [] }];
  const visited = new Set<string>([startNodeId]);

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    if (cur.nodeId === targetNodeId) {
      const hops: TracedHop[] = cur.nodeIds.map((id, i) => {
        const node = nodeMap.get(id);
        return {
          nodeId: id,
          label: node ? nodeDisplayName(node) : id,
          kind: node?.kind ?? 'vm',
          portToNext: cur.ports[i],
        };
      });
      return {
        targetNodeId,
        nodeIds: cur.nodeIds,
        edgeIds: cur.edgeIds,
        hops,
        forward: cur.forward,
      };
    }

    const neighbors = adj.get(cur.nodeId) ?? [];
    for (const step of neighbors) {
      // When leaving router, ensure we stay consistent with the forward we entered through if any
      if (cur.forward && step.forward && cur.forward.id !== step.forward.id) {
        continue;
      }
      if (visited.has(step.to)) continue;
      // Avoid marking router visited for only one forward if we haven't reached target
      if (step.to !== routerNode?.id) {
        visited.add(step.to);
      }
      queue.push({
        nodeId: step.to,
        nodeIds: [...cur.nodeIds, step.to],
        edgeIds: [...cur.edgeIds, step.edgeId],
        ports: [...cur.ports, step.port],
        forward: cur.forward ?? step.forward,
      });
    }
  }

  return null;
}

/** Finds the first unauthenticated non-public virtual host (e.g. `preview-a`) for quick trace actions. */
export function findDefaultTraceTarget(network: NetworkView): { targetNodeId: string; vhost?: VirtualHost } | null {
  for (const f of network.forwards) {
    const riskyVhost = f.vhosts?.find((v) => !v.login && !v.publicOk);
    if (riskyVhost) {
      const [upHostRaw] = riskyVhost.upstream.split(':');
      const targetNodeId = upHostRaw === 'homeassistant' ? 'home' : (upHostRaw ?? f.targetHostId ?? '');
      if (targetNodeId) return { targetNodeId, vhost: riskyVhost };
    }
  }
  const firstFwd = network.forwards[0];
  if (firstFwd?.targetHostId) {
    return { targetNodeId: firstFwd.targetHostId };
  }
  return null;
}

/* ---------------------------------------------------------- log helpers */

export interface LogFilterState {
  q?: string;
  levels: Record<LogLevel, boolean>;
  host?: string;
}

/** Pure client-side log line filter supporting multi-toggle levels, host filter, and text query. */
export function filterLogLines(lines: LogLine[], filter: LogFilterState): LogLine[] {
  const q = filter.q?.trim().toLowerCase() ?? '';
  const host = filter.host?.trim().toLowerCase() ?? '';

  return lines.filter((line) => {
    if (!filter.levels[line.level]) return false;
    if (host) {
      const lh = line.hostId.toLowerCase();
      const matchesHost =
        lh === host || (host === 'router' && lh === 'gateway') || (host === 'gateway' && lh === 'router');
      if (!matchesHost) return false;
    }
    if (q) {
      const hay = `${line.hostId} ${line.source} ${line.message}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function countLogLevels(lines: LogLine[]): Record<LogLevel, number> {
  const counts: Record<LogLevel, number> = { info: 0, warn: 0, error: 0 };
  for (const l of lines) {
    counts[l.level] += 1;
  }
  return counts;
}

/**
 * Derives the server `level` minimum-level query parameter from toggled level chips.
 * Returns undefined when `info` is enabled (need all levels).
 */
export function minLevelParam(levels: Record<LogLevel, boolean>): LogLevel | undefined {
  if (levels.info) return undefined;
  if (levels.warn) return 'warn';
  if (levels.error) return 'error';
  return undefined;
}

/** Builds clean query string parameters matching `LogsQuery`. */
export function buildLogsQueryParams(query: LogsQuery): URLSearchParams {
  const params = new URLSearchParams();
  const q = query.q?.trim();
  if (q) params.set('q', q);
  if (query.host) params.set('host', query.host);
  if (query.level) params.set('level', query.level);
  if (query.before) params.set('before', query.before);
  if (query.limit != null && Number.isFinite(query.limit) && query.limit > 0) {
    params.set('limit', String(Math.min(Math.round(query.limit), 500)));
  }
  return params;
}

/** Formats a log timestamp ("21:39:58" or ISO) into compact HH:MM for row display. */
export function formatLogTimeShort(time: string): string {
  const isoMatch = /T(\d{2}:\d{2})/.exec(time);
  if (isoMatch?.[1]) return isoMatch[1];
  if (/^\d{2}:\d{2}/.test(time)) return time.slice(0, 5);
  return time;
}
