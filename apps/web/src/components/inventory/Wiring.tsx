import type { InventoryState } from '@keepwatch/shared';
import type { ElkNode } from 'elkjs/lib/elk-api';
import { useEffect, useRef, useState } from 'react';
import type { Machine } from '../../lib/fleet';
import type { IconName } from '../../lib/format';
import { Icon } from '../Icon';
import { branches, type Wire } from './branches';
import type { Target } from './Inspector';
import './wiring.css';

interface Props {
  list: Machine[];
  state: InventoryState;
  planned: boolean;
  isolated: boolean;
  open: (t: Target) => void;
  focus?: string;
}
const glyphs = {
  router: 'router',
  switch: 'route',
  device: 'plug',
  cloud: 'cloud',
  host: 'server',
  storage: 'nas',
} as const;

// The layout key ignores metrics and collector refreshes, so a poll cannot reset the viewport.
export function wiringData(list: Machine[], links: InventoryState['links'], planned: boolean, isolated = false) {
  const ids = new Set(list.map((d) => d.id));
  const wires: Wire[] = [];
  for (const d of list)
    if (d.via && ids.has(d.via) && (!isolated || d.plan?.via || d.plan?.medium || d.planned)) {
      wires.push({
        from: d.via,
        to: d.id,
        label: d.medium || 'Uplink',
        target: { type: 'device', id: d.id },
        planned: d.planned || !!d.plan?.via || !!d.plan?.medium,
      });
    }
  // A Deco access point association, unless the inventory pins another uplink.
  if (!isolated)
    for (const d of list)
      for (const o of d.observations ?? []) {
        if (o.source === 'Deco' && o.medium === 'Wi-Fi' && o.via && ids.has(o.via) && d.via !== o.via && !d.plan?.via)
          wires.push({ from: o.via, to: d.id, label: 'Wi-Fi', target: { type: 'device', id: d.id } });
      }
  if (planned)
    for (const d of list)
      for (const g of d.groups) {
        if (g.moved && ids.has(g.host))
          wires.push({ from: g.host, to: d.id, label: g.name, target: { type: 'app', id: g.id }, planned: true });
      }
  for (const l of links ?? [])
    if ((!isolated || l.planned) && (!l.planned || planned) && ids.has(l.from) && ids.has(l.to)) {
      wires.push({ from: l.from, to: l.to, label: l.label, target: { type: 'link', id: l.id }, planned: l.planned });
    }
  return wires;
}

const width = 198,
  height = 68;
// The bundled engine runs in-process. Reuse it across layout changes.
let engine: import('elkjs/lib/elk-api').ELK | undefined;
export async function wiringLayout(
  wires: Wire[],
  panels: Record<string, number> = {},
  compact = false,
  extra: string[] = [],
): Promise<ElkNode> {
  const { default: ELK } = await import('elkjs/lib/elk.bundled.js');
  engine ??= new ELK();
  const ids = new Set([...extra, ...wires.flatMap((w) => [w.from, w.to])]);
  // Prefix IDs to avoid collisions with the graph root, edges or inherited object keys in layout engines.
  return engine.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.spacing.nodeNodeBetweenLayers': '16',
      'elk.spacing.nodeNode': '24',
      'elk.spacing.edgeNode': '12',
      'elk.spacing.edgeEdge': '12',
      'elk.padding': '[top=22,left=22,bottom=22,right=22]',
    },
    children: Array.from(ids, (id) => ({
      id: `n:${id}`,
      width: panels[id] === 58 ? 260 : panels[id] ? (compact ? 330 : 550) : width,
      height: panels[id] ?? height,
    })),
    edges: wires.map((w, i) => ({
      id: String(i),
      sources: [`n:${w.from}`],
      targets: [`n:${w.to}`],
      labels: [{ text: w.label, width: Math.max(68, Math.min(150, 24 + w.label.length * 7)), height: 24 }],
    })),
  });
}

// Walk both directions separately. Tracing one leaf must not illuminate unrelated siblings.
export function traceWires(wires: Wire[], focus: string | undefined) {
  const result = new Set<string>();
  if (focus)
    for (const reverse of [true, false]) {
      const stack = [focus],
        seen = new Set<string>();
      while (stack.length) {
        const id = stack.pop();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        result.add(id);
        for (const w of wires) if ((reverse ? w.to : w.from) === id) stack.push(reverse ? w.from : w.to);
      }
    }
  return result;
}

export function Wiring({ list, state, planned, isolated, open, focus }: Props) {
  const [wifi, setWifi] = useState(false);
  const all = wiringData(list, state.links, planned, isolated);
  const wireless = all.filter((w) => w.label === 'Wi-Fi');
  const wirelessOnly = wifi && !planned && wireless.length > 0;
  const wires = wirelessOnly ? wireless : all;

  const [graph, setGraph] = useState<ElkNode>();
  const [failure, fail] = useState(false);
  const [attempt, retry] = useState(0);
  const { groups, routes } = branches(wires);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const [over, hover] = useState<string>();
  const [manual, setManual] = useState<number>();
  const [bounds, size] = useState({ width: 0, height: 0 });
  const compact = bounds.width < 650;
  const panels = Object.fromEntries(
    [...groups].map(([id, members]) => {
      const show = expanded[id] ?? (wirelessOnly || (bounds.height >= 850 && bounds.width >= 1050 && groups.size <= 2));
      return [id, show ? 58 + Math.min(8, Math.ceil(members.length / (compact ? 1 : 2))) * 46 : 58];
    }),
  );
  const extra = list
    .filter(
      (d) =>
        planned &&
        (d.planned || d.plan || d.groups.some((g) => g.moved || g.planned)) &&
        !wires.some((w) => w.from === d.id || w.to === d.id),
    )
    .map((d) => d.id);
  const signature = JSON.stringify({ wires: routes, panels, compact, attempt, extra });
  const pending = useRef<string | undefined>(undefined);
  const toggle = (id: string) => {
    pending.current = id;
    setExpanded((prev) => ({ ...prev, [id]: panels[id] === 58 }));
  };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = new ResizeObserver(() => size({ width: el.clientWidth, height: el.clientHeight }));
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  useEffect(() => {
    let ignore = false;
    fail(false);
    setGraph(undefined);
    setManual(undefined);
    hover(undefined);
    const { wires: input, panels: dimensions, compact: narrow, extra: standalone } = JSON.parse(signature);
    if (input.length || standalone.length)
      wiringLayout(input, dimensions, narrow, standalone)
        .then((g) => {
          if (!ignore) setGraph(g);
        })
        .catch(() => {
          if (!ignore) fail(true);
        });
    return () => {
      ignore = true;
    };
  }, [signature]);
  const byId = new Map(list.map((d) => [d.id, d]));
  const connected = new Set(wires.flatMap((w) => [w.from, w.to]));
  const active = over ?? (focus && connected.has(focus) ? focus : undefined);
  const trace = traceWires(wires, active);
  for (const [id, members] of groups) if (members.some((m) => trace.has(m.to))) trace.add(id);
  const w = graph?.width || 1,
    h = graph?.height || 1;
  const fit = Math.min(1.2, bounds.width / w, bounds.height / h);
  const scale = manual ?? Math.max(compact ? 0.8 : 0.68, fit);
  useEffect(() => {
    const el = ref.current;
    if (!el || !graph) return;
    const id = pending.current;
    pending.current = undefined;
    if (id) {
      const panel = Array.from(el.querySelectorAll<HTMLElement>('.wire-bundle')).find((n) => n.dataset.bundle === id);
      if (panel) {
        panel.querySelector('button')?.focus({ preventScroll: true });
        const box = panel.getBoundingClientRect(),
          viewport = el.getBoundingClientRect();
        el.scrollBy(
          box.left - viewport.left + (box.width - el.clientWidth) / 2,
          box.top - viewport.top - Math.max(8, (el.clientHeight - box.height) / 2),
        );
        return;
      }
    }
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
  }, [graph]);
  function zoom(factor?: number) {
    const el = ref.current;
    if (!el) return;
    const next = factor ? Math.min(2, Math.max(0.2, scale * factor)) : fit;
    const x = (el.scrollLeft + el.clientWidth / 2 - Math.max(0, (el.clientWidth - w * scale) / 2)) / scale;
    const y = (el.scrollTop + el.clientHeight / 2 - Math.max(0, (el.clientHeight - h * scale) / 2)) / scale;
    setManual(next);
    requestAnimationFrame(() => el.scrollTo(x * next - el.clientWidth / 2, y * next - el.clientHeight / 2));
  }
  const drag = useRef<{ x: number; y: number } | undefined>(undefined);
  return (
    <div className="kw-wiring">
      <header>
        <span>
          <strong>{connected.size} linked</strong> · {list.length - connected.size} without visible links
        </span>
        <div>
          {!planned && wireless.length > 0 && (
            <button type="button" aria-pressed={wirelessOnly} onClick={() => setWifi(!wirelessOnly)}>
              Wi-Fi only · {wireless.length}
            </button>
          )}
          <button type="button" aria-label="Zoom out" onClick={() => zoom(0.8)}>
            −
          </button>
          <button type="button" aria-label="Fit wiring diagram" onClick={() => zoom()}>
            Fit
          </button>
          <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>
            +
          </button>
        </div>
      </header>
      <div
        className="wire-scroll"
        ref={ref}
        onPointerDown={(e) => {
          if (
            e.button !== 0 ||
            e.pointerType !== 'mouse' ||
            (e.target instanceof Element && e.target.closest('button'))
          )
            return;
          drag.current = { x: e.clientX + e.currentTarget.scrollLeft, y: e.clientY + e.currentTarget.scrollTop };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onLostPointerCapture={() => {
          drag.current = undefined;
        }}
        onPointerMove={(e) => {
          if (drag.current) e.currentTarget.scrollTo(drag.current.x - e.clientX, drag.current.y - e.clientY);
        }}
      >
        {!wires.length && !extra.length ? (
          <p>No connections between these devices. Add an uplink or expand the location filter.</p>
        ) : failure ? (
          <p>
            Could not lay out the network.{' '}
            <button type="button" onClick={() => retry(attempt + 1)}>
              Retry
            </button>
          </p>
        ) : !graph ? (
          <p role="status">Routing connections…</p>
        ) : (
          <div style={{ width: w * scale, height: h * scale, margin: 'auto', flex: 'none', overflow: 'hidden' }}>
            <div className="wire-world" style={{ width: w, height: h, transform: `scale(${scale})` }}>
              <svg width={w} height={h} aria-hidden="true">
                {graph.edges?.map((edge) => {
                  const wire = routes[Number(edge.id)];
                  if (!wire) return null;
                  const dim = active && (!trace.has(wire.from) || !trace.has(wire.to));
                  return (
                    <g key={edge.id} opacity={dim ? 0.16 : 1}>
                      {edge.sections?.map((section) => {
                        const pts = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
                        return (
                          <polyline
                            key={section.id}
                            points={pts.map((p) => [p.x, p.y].join(',')).join(' ')}
                            fill="none"
                            stroke={wire.planned ? 'var(--violet)' : active && !dim ? 'var(--green)' : 'var(--muted)'}
                            strokeWidth={active && !dim ? 3 : 1.7}
                            strokeLinejoin="round"
                            strokeDasharray={
                              wire.planned ? '8 5' : /wi-fi|wireless|mesh/i.test(wire.label) ? '3 4' : undefined
                            }
                          />
                        );
                      })}
                    </g>
                  );
                })}
              </svg>
              {graph.edges?.map((edge) => {
                const wire = routes[Number(edge.id)],
                  label = edge.labels?.[0];
                if (!wire || !label) return null;
                const bundle = groups.get(wire.to);
                const title = bundle
                  ? `${panels[wire.to] === 58 ? 'Show' : 'Hide'} ${bundle.length} devices on ${byId.get(wire.from)?.label}`
                  : [byId.get(wire.from)?.label, wire.label, byId.get(wire.to)?.label].join(' → ');
                return (
                  <button
                    type="button"
                    key={edge.id}
                    className="wire-label"
                    title={title}
                    aria-label={title}
                    data-plan={wire.planned}
                    style={{ left: label.x, top: label.y, width: label.width, height: label.height }}
                    onClick={() => (bundle ? toggle(wire.to) : open(wire.target))}
                  >
                    {wire.label}
                  </button>
                );
              })}
              {graph.children?.map((node) => {
                const id = node.id.slice(2);
                const members = groups.get(id);
                if (members) {
                  const show = panels[id] !== 58;
                  const items = members
                    .flatMap((m) => byId.get(m.to) ?? [])
                    .sort(
                      (a, b) =>
                        a.location.join('/').localeCompare(b.location.join('/')) || a.label.localeCompare(b.label),
                    );
                  const rooms = new Set(items.map((item) => item.location.join('/')));
                  return (
                    <section
                      key={id}
                      className="wire-bundle"
                      data-bundle={id}
                      data-compact={compact}
                      style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
                      data-plan={members[0]?.planned}
                      data-dim={!!active && !trace.has(id)}
                    >
                      <button type="button" className="wire-disclose" aria-expanded={show} onClick={() => toggle(id)}>
                        <strong>
                          {members.length} {members[0]?.label === 'Wi-Fi' ? 'Wi-Fi clients' : 'devices'}
                        </strong>
                        {show && (
                          <span>
                            {rooms.size} {rooms.size === 1 ? 'location' : 'locations'}
                          </span>
                        )}
                        <b>{show ? 'Collapse −' : 'Show +'}</b>
                      </button>
                      {show && (
                        <div className="wire-members">
                          {items.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              title={[item.label, ...item.location].join(' · ')}
                              data-active={active === item.id}
                              onMouseEnter={() => hover(item.id)}
                              onMouseLeave={() => hover(undefined)}
                              onFocus={() => hover(item.id)}
                              onBlur={() => hover(undefined)}
                              onClick={() => open({ type: 'device', id: item.id })}
                            >
                              <strong>{item.label}</strong>
                              <small>{item.location.at(-1) ?? item.kind}</small>
                            </button>
                          ))}
                        </div>
                      )}
                    </section>
                  );
                }
                const d = byId.get(id);
                if (!d) return null;
                const room = d.location.at(-1) || d.kind;
                return (
                  <button
                    key={d.id}
                    type="button"
                    className="wire-node"
                    style={{ left: node.x, top: node.y, width, height }}
                    data-active={active === d.id}
                    data-plan={!!d.plan || d.planned || d.groups.some((g) => g.planned || g.moved)}
                    data-dim={!!active && !trace.has(d.id)}
                    onMouseEnter={() => hover(d.id)}
                    onMouseLeave={() => hover(undefined)}
                    onFocus={() => hover(d.id)}
                    onBlur={() => hover(undefined)}
                    onClick={() => open({ type: 'device', id: d.id })}
                    aria-label={[d.label, room, d.live?.status].filter(Boolean).join(', ')}
                    title={[
                      d.label,
                      ...d.location,
                      d.plan?.note,
                      ...wireless.filter((w) => w.to === id).map((w) => `Wi-Fi · ${byId.get(w.from)?.label}`),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <i>
                      <Icon name={(d.icon as IconName) ?? glyphs[d.kind]} size={21} />
                    </i>
                    <span>
                      <strong>{d.label}</strong>
                      <small>{room}</small>
                    </span>
                    {d.live && <b title={d.live.status} data-health={d.live.status} />}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
      {planned && list.some((d) => d.groups.some((g) => g.planned || g.moved)) && (
        <div className="plan-moves">
          {list.flatMap((d) =>
            d.groups
              .filter((g) => g.planned || g.moved)
              .map((g) => (
                <button type="button" key={g.id} onClick={() => open({ type: 'app', id: g.id })}>
                  <b>{g.name}</b> {g.moved ? (byId.get(g.host)?.label ?? g.host) : 'New'} → {d.label}
                </button>
              )),
          )}
        </div>
      )}
      <footer>
        <span>Wired</span>
        <span>Wireless</span>
        {planned && <span>Planned</span>}
        <small>Focus a device to trace · Select a label to edit</small>
      </footer>
    </div>
  );
}
