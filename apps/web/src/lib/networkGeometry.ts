import type { TraceGraph, TraceLink, TraceNode } from './networkTrace';
import { WAN_OUT } from './networkTrace';

/** Give forwarded guests the first column, then balance the rest by parent. */
export function mapLanes(graph: TraceGraph, visible?: Set<string>) {
  const shown = (n: TraceNode) => !visible || visible.has(n.id);
  const all = [...graph.nodes.values()];
  const boundary = all
    .filter((n) => n.node && ['internet', 'modem', 'router', 'device'].includes(n.node.kind))
    .filter(shown);
  const { doors, links } = mapForwards(graph, visible);
  const exits = all
    .filter((n) => n.node?.kind === 'nas' || n.node?.kind === 'storage' || n.id === WAN_OUT || n.node?.kind === 'cloud')
    .sort((a, b) => Number(a.node?.kind === 'cloud') - Number(b.node?.kind === 'cloud'))
    .filter(shown);
  const parents = all.filter((n) => n.node?.kind === 'hypervisor');
  const guests = all.filter((n) => n.node?.kind === 'vm' || n.node?.kind === 'lxc');
  const forwarded = new Map<string, number>();
  for (const link of graph.links)
    if (link.door && link.group && !forwarded.has(link.to)) forwarded.set(link.to, forwarded.size);
  const clusters = [...parents, undefined].flatMap((parent) => {
    const children = guests
      .filter((n) => (parent ? n.node?.parentId === parent.id : !parents.some((p) => p.id === n.node?.parentId)))
      .sort((a, b) => (forwarded.get(a.id) ?? Infinity) - (forwarded.get(b.id) ?? Infinity));
    const split = Math.ceil(children.length / 2);
    const columns = [children.slice(0, split), children.slice(split)]
      .map((col) => col.filter(shown))
      .filter((col) => col.length);
    const heading = parent && shown(parent) ? parent : undefined;
    return columns.length || heading ? [{ heading, columns }] : [];
  });
  return { boundary, doors, clusters, exits, links };
}

/** Bundle only parallel legs on the canvas. All original links remain
 * selectable in Routes and a single focused rule always gets its own card. */
export function mapForwards(graph: TraceGraph, visible?: Set<string>) {
  const alias = new Map<string, string>();
  const doors: TraceNode[] = [];
  for (const group of graph.forwardGroups.values()) {
    const members = group.members.filter((m) => !visible || visible.has(m.id));
    if (members.length < 2) continue;
    for (const m of members) alias.set(m.id, group.id);
    doors.push(group);
  }
  for (const n of graph.nodes.values()) {
    if (n.door && !alias.has(n.id) && (!visible || visible.has(n.id))) doors.push(n);
  }
  const seen = new Map<string, TraceLink>();
  const links: TraceLink[] = [];
  for (const link of graph.links) {
    if (visible && !visible.has(link.id)) continue;
    const bundle = alias.get(link.from) ?? alias.get(link.to);
    if (!bundle) {
      links.push(link);
      continue;
    }
    const from = alias.get(link.from) ?? link.from;
    const to = alias.get(link.to) ?? link.to;
    const id = JSON.stringify([from, to]);
    const duplicate = seen.get(id);
    if (duplicate) {
      if (!link.stop) duplicate.stop = undefined;
      continue;
    }
    const path = { ...link, from, to };
    seen.set(id, path);
    links.push(path);
  }
  const order = new Map<string, number>();
  for (const l of graph.links) {
    const id = alias.get(l.to) ?? l.to;
    if (l.door && !order.has(id)) order.set(id, order.size);
  }
  doors.sort(
    (a, b) =>
      Number(a.id === 'forwards/unmapped') - Number(b.id === 'forwards/unmapped') ||
      (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity),
  );
  return { doors, links };
}

export interface MapBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Anchor {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface ConnectionPath {
  id: string;
  link: TraceLink;
  path: string;
  cx: number;
  cy: number;
}

/** Work left to right and transpose coordinates on phones. Space the terminals
 * of each fan-out so even the shortest path has its own hit target. */
export function connectionPaths(
  rects: Map<string, MapBounds>,
  links: TraceLink[],
  vertical: boolean,
  size: number,
): ConnectionPath[] {
  const boxes = new Map<string, Anchor>();
  for (const [id, rect] of rects) {
    const { x, y, width, height } = rect;
    const a = x + width / 2,
      b = y + height / 2;
    boxes.set(id, vertical ? { x: b, y: a, w: height / 2, h: width / 2 } : { x: a, y: b, w: width / 2, h: height / 2 });
  }
  const pt = (x: number, y: number) => (vertical ? `${y} ${x}` : `${x} ${y}`);
  const side = (a: Anchor, b: Anchor) => (Math.abs(a.x - b.x) < Math.min(a.w, b.w) ? 0 : Math.sign(b.x - a.x));
  const ends = new Map<string, { id: string; dir: number; y: number }[]>();
  const peers = (id: string, other: string, link: TraceLink) => {
    const a = boxes.get(id),
      b = boxes.get(other);
    if (!a || !b) return;
    const list = ends.get(id) ?? [];
    list.push({ id: link.id, dir: side(a, b), y: b.y });
    ends.set(id, list);
  };
  for (const link of links) {
    peers(link.from, link.to, link);
    peers(link.to, link.from, link);
  }
  const offset = (key: string, id: string, dir: number, h: number) => {
    const group = (ends.get(key) ?? []).filter((p) => p.dir === dir).sort((a, b) => a.y - b.y);
    return (group.findIndex((p) => p.id === id) - (group.length - 1) / 2) * Math.min(15, (h * 1.35) / group.length);
  };
  return links.flatMap((link) => {
    const { from, to, id, stop } = link;
    const a = boxes.get(from),
      b = boxes.get(to);
    if (!a || !b) return [];
    const dir = side(a, b);
    let x = a.x + dir * a.w,
      y = a.y + offset(from, id, dir, a.h);
    let X = b.x - dir * b.w,
      Y = b.y + offset(to, id, -dir, b.h);
    let path: string;
    if (!dir) {
      const sign = Math.sign(b.y - a.y);
      const obstructed = [...boxes.values()].some(
        (c) => c !== a && c !== b && !side(a, c) && (c.y - a.y) * (c.y - b.y) < 0,
      );
      if (obstructed) {
        const bend = vertical ? 23 : 18;
        x = a.x + a.w;
        X = b.x + b.w;
        y = a.y + sign * 12;
        Y = b.y - sign * 12;
        path = `C${pt(x + bend, y)} ${pt(X + bend, Y)} ${pt(X, Y)}`;
      } else {
        x = a.x;
        X = b.x;
        y = a.y + sign * a.h;
        Y = b.y - sign * b.h;
        path = `L${pt(X, Y)}`;
      }
    } else {
      // A parent label can span both endpoint columns. Only detour around
      // cards occupying a separate lane in the gap.
      const between = [...boxes.values()].filter((c) => (c.x - x) * dir >= c.w - 0.5 && (X - c.x) * dir >= c.w - 0.5);
      if (between.length) {
        const upper = Math.min(...between.map((c) => c.y - c.h));
        const lower = Math.max(...between.map((c) => c.y + c.h));
        // Take long links across the whole cluster above its heading and
        // send shorter bypasses below it, keeping their paths distinct.
        const acrossCluster = between.some((c) => c.w > Math.max(a.w, b.w) * 1.5);
        const rail =
          to === WAN_OUT || (!vertical && !acrossCluster && !stop && y + Y > size && lower + 14 < size)
            ? Math.min(size - 5, lower + (vertical ? 12 : 14))
            : stop
              ? 5
              : Math.max(12, upper - (vertical ? 10 : 17));
        const gap = (vertical ? (stop ? 18 : to === WAN_OUT ? 15 : 7) : stop ? 24 : 17) * dir;
        const m = x + gap,
          n = X - gap,
          turn = 8 * dir;
        path = `Q${pt(m, y)} ${pt(m, y + Math.sign(rail - y) * 8)} L${pt(m, rail + Math.sign(y - rail) * 8)} Q${pt(m, rail)} ${pt(m + turn, rail)} L${pt(n - turn, rail)} Q${pt(n, rail)} ${pt(n, rail + Math.sign(Y - rail) * 8)} L${pt(n, Y + Math.sign(rail - Y) * 8)} Q${pt(n, Y)} ${pt(X, Y)}`;
      } else {
        const mid = (x + X) / 2;
        path = `C${pt(mid, y)} ${pt(mid, Y)} ${pt(X, Y)}`;
      }
    }
    return [{ id, link, path: `M${pt(x, y)} ${path}`, cx: vertical ? Y : X, cy: vertical ? X : Y }];
  });
}
