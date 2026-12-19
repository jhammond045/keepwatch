import type { InventoryState } from '@keepwatch/shared';
import { type DragEvent, lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { Machine } from '../../lib/fleet';
import type { IconName } from '../../lib/format';
import type { Save } from '../../lib/inventory';
import { deviceEdit } from '../../lib/inventory';
import { Icon } from '../Icon';
import { locationOptions, pathParts } from './edits';
import type { Target } from './Inspector';

const Wiring = lazy(() => import('./Wiring').then((m) => ({ default: m.Wiring })));
interface Props {
  list: Machine[];
  state: InventoryState;
  open: (t: Target) => void;
  save: Save;
  selected: string[];
  select: (ids: string[]) => void;
  move: (ids: string[], path: string[]) => void;
  planned: boolean;
  isolated: boolean;
  scope: string;
  focus?: string;
}
function symbol(d: Machine): IconName {
  if (d.icon) return d.icon as IconName;
  if (d.kind !== 'device')
    return ({ host: 'server', cloud: 'cloud', switch: 'route', storage: 'nas', router: 'router' } as const)[d.kind];
  const label = d.label.toLowerCase();
  const symbols: [RegExp, IconName][] = [
    [/camera|cam\b/, 'camera'],
    [/bell/, 'bell'],
    [/light|bulb/, 'spark'],
    [/lock/, 'lock'],
    [/phone/, 'port'],
    [/tv|media/, 'play'],
    [/printer|laser|hp /, 'file'],
    [/garage/, 'door'],
    [/nest|temp/, 'gauge'],
    [/air|laptop/, 'code'],
    [/modem/, 'globe'],
    [/hatch|alarm/, 'clock'],
  ];
  return symbols.find(([re]) => re.test(label))?.[1] ?? 'plug';
}
function LocationArt({ index }: { index: number }) {
  return (
    <svg width="83" height="42" viewBox="0 0 83 42" aria-hidden="true" fill="none">
      <circle cx="60" cy="12" r="9" fill="currentColor" opacity=".15" />
      <path d="M0 41Q22 6 52 30T94 13V45H0Z" fill="currentColor" opacity=".15" />
      <path d="M16 42Q49 16 86 23V42" fill="currentColor" opacity=".2" />
      <g stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
        {index % 3 === 0 ? (
          <path d="M25 29L37 18L49 29M28 27V38H46V27M35 38V31H39V38M21 38H55" />
        ) : index % 3 === 1 ? (
          <path d="M26 34H54Q64 32 60 24Q57 19 53 21Q47 8 36 17Q33 19 33 23Q20 21 20 29Q20 34 26 34Z" />
        ) : (
          <path d="M20 38H65M29 38V10H46V38M46 22H56V38M34 16H36M39 16H41M34 21H36M39 21H41M34 26H36M39 26H41" />
        )}
      </g>
    </svg>
  );
}
function roomOf(d: Machine) {
  return d.location.join(' / ') || 'Unplaced';
}
export function Atlas({ list, state, open, save, selected, select, move, planned, isolated, scope, focus }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(1);
  useEffect(() => {
    if (!root.current) return;
    const resize = new ResizeObserver(([e]) => {
      if (e) setCount(Math.max(1, Math.floor((e.contentRect.width - 18) / 339)));
    });
    resize.observe(root.current);
    return () => resize.disconnect();
  }, []);
  const [level, zoom] = useState(1);
  const [wires, toggle] = useState(false);
  const [folded, fold] = useState<string[]>([]);
  const [hover, trace] = useState('');
  const [drop, highlight] = useState('');
  const [pinMode, pinning] = useState(false);
  const rooms = new Map<string, Machine[]>();
  for (const d of list) {
    const room = roomOf(d);
    if (!rooms.has(room)) rooms.set(room, []);
    rooms.get(room)?.push(d);
  }
  for (const path of isolated ? [] : (state.locations ?? [])) {
    const name = path.join(' / ');
    if (!rooms.has(name) && (!scope || name === scope || name.startsWith(`${scope} / `))) rooms.set(name, []);
  }
  const areas = new Map<string, string[]>();
  const roots = locationOptions(state);
  for (const room of rooms.keys()) {
    const path = pathParts(room);
    const region = path.slice(0, path.length > 2 ? 2 : 1).join(' / ');
    if (!areas.has(region)) areas.set(region, []);
    areas.get(region)?.push(room);
  }
  const columns = Array.from({ length: Math.min(count, areas.size) }, () => ({
    height: 0,
    areas: [] as { area: string; children: string[]; idx: number }[],
  }));
  let index = 0;
  for (const [area, children] of areas) {
    const col = columns.reduce((a, b) => (a.height <= b.height ? a : b));
    col.areas.push({ area, children, idx: index++ });
    col.height += 1 + children.reduce((n, c) => n + 1 + Math.ceil((rooms.get(c)?.length ?? 0) / 2), 0);
  }
  const route = new Set<string>();
  let at = hover || focus;
  while (at && !route.has(at)) {
    route.add(at);
    at = list.find((d) => d.id === at)?.via;
  }
  function toggleRoom(id: string) {
    fold(folded.includes(id) ? folded.filter((v) => v !== id) : [...folded, id]);
  }
  function onDrop(event: DragEvent, room: string) {
    event.preventDefault();
    highlight('');
    const id = event.dataTransfer.getData('application/keepwatch-device');
    const d = list.find((d) => d.id === id);
    if (!d) return;
    if (pinMode && roomOf(d) === room) {
      const bounds = event.currentTarget.getBoundingClientRect();
      void save(
        deviceEdit(state, id, {
          pinned: { x: Math.round(event.clientX - bounds.left), y: Math.round(event.clientY - bounds.top) },
        }),
        'Pin position',
      );
    } else move(selected.includes(id) ? selected : [id], room === 'Unplaced' ? [] : pathParts(room));
  }
  return (
    <div className="ia" ref={root}>
      <div className="ia-head">
        <div className="ia-toggle">
          {['Places', 'Wiring'].map((name, i) => (
            <button key={name} type="button" aria-pressed={wires === !!i} onClick={() => toggle(!!i)}>
              {name}
            </button>
          ))}
        </div>
        <span>
          {list.length} devices · {rooms.size} groups
        </span>
        {!wires && (
          <>
            <button
              type="button"
              className="ia-pin"
              aria-pressed={pinMode}
              title="Drag within a room to pin order"
              onClick={() => pinning(!pinMode)}
            >
              <Icon name="pin" size={15} /> Arrange
            </button>
            <div className="ia-toggle">
              {['Overview', 'Devices', 'Services'].map((label, n) => (
                <button type="button" key={label} aria-pressed={level === n} onClick={() => zoom(n)}>
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {wires ? (
        <Suspense fallback={<p>Routing connections…</p>}>
          <div className="ia-wire">
            <Wiring isolated={isolated} list={list} state={state} planned={planned} open={open} focus={focus} />
          </div>
        </Suspense>
      ) : (
        <>
          <div className="ia-sheet" data-depth={level}>
            {!rooms.size && <p>No matching devices. Change the filter or add a location.</p>}
            {columns.map((col) => (
              <div key={col.areas[0]?.area} className="ia-column">
                {col.areas.map(({ area, children, idx }) => (
                  <section className="ia-region" data-tone={idx % 4} key={area}>
                    <header>
                      <button
                        type="button"
                        aria-expanded={!folded.includes(`area:${area}`)}
                        onClick={() => toggleRoom(`area:${area}`)}
                      >
                        <Icon name="chev" size={16} />
                        {area}
                      </button>
                      {roots.includes(area) && (
                        <button
                          type="button"
                          title="Edit location"
                          aria-label={`Edit ${area}`}
                          onClick={() => open({ type: 'location', id: area })}
                        >
                          <Icon name="dots" size={17} />
                        </button>
                      )}
                      <LocationArt
                        index={
                          children.some((c) => rooms.get(c)?.some((d) => d.kind === 'cloud'))
                            ? 1
                            : area.includes('/')
                              ? 0
                              : 2
                        }
                      />
                    </header>
                    {!folded.includes(`area:${area}`) &&
                      children.map((room) => {
                        const devices = rooms.get(room) ?? [];
                        const bad = devices.filter(
                          (d) => d.live && ['warn', 'crit', 'down'].includes(d.live.status),
                        ).length;
                        const expanded = level !== 0 && !folded.includes(room);
                        return (
                          <fieldset
                            aria-label={room}
                            className="ia-room"
                            key={room}
                            data-drop={drop === room}
                            onDragOver={(e) => {
                              if (e.dataTransfer.types.includes('application/keepwatch-device')) {
                                e.preventDefault();
                                highlight(room);
                              }
                            }}
                            onDrop={(e) => onDrop(e, room)}
                          >
                            <div className="ia-room-title">
                              <button
                                type="button"
                                onClick={() => {
                                  if (!level) zoom(1);
                                  if (level || folded.includes(room)) toggleRoom(room);
                                }}
                                aria-expanded={expanded}
                              >
                                <Icon name="chev" size={13} />
                                {room === area ? 'Devices' : room.slice(area.length + 3)} <span>{devices.length}</span>
                              </button>
                              {bad > 0 && <b>{bad} alerts</b>}
                              {room !== 'Unplaced' && (
                                <button
                                  type="button"
                                  title="Edit room"
                                  aria-label={`Edit room ${room}`}
                                  onClick={() => open({ type: 'location', id: room })}
                                >
                                  <Icon name="dots" size={16} />
                                </button>
                              )}
                            </div>
                            {!expanded ? (
                              <div className="ia-summary">
                                {devices.map((d) => (
                                  <button
                                    type="button"
                                    key={d.id}
                                    title={d.label}
                                    aria-label={d.label}
                                    onClick={() => open({ type: 'device', id: d.id })}
                                  >
                                    <Icon name={symbol(d)} size={17} />
                                  </button>
                                ))}
                              </div>
                            ) : (
                              <div className="ia-devices">
                                {[...devices]
                                  .sort(
                                    (a, b) =>
                                      (a.pinned?.y ?? Infinity) - (b.pinned?.y ?? Infinity) ||
                                      (a.pinned?.x ?? 0) - (b.pinned?.x ?? 0),
                                  )
                                  .map((d) => {
                                    const picked = selected.includes(d.id);
                                    const health = d.live?.status;
                                    const info = d.planned
                                      ? 'Planned'
                                      : d.plan
                                        ? 'Change planned'
                                        : d.groups.length
                                          ? `${d.groups.length} ${d.groups.length === 1 ? 'app' : 'apps'}`
                                          : d.live?.ip ||
                                            d.medium ||
                                            d.observations?.find((o) => o.model)?.model ||
                                            d.kind;
                                    return (
                                      <fieldset
                                        key={d.id}
                                        aria-label={d.label}
                                        className="ia-device"
                                        data-route={route.has(d.id)}
                                        data-active={picked || focus === d.id}
                                        data-change={
                                          !!(
                                            d.planned ||
                                            d.plan ||
                                            (planned && d.groups.some((g) => g.moved || g.planned))
                                          )
                                        }
                                        draggable={state.editable}
                                        onDragStart={(e) => {
                                          e.dataTransfer.setData('application/keepwatch-device', d.id);
                                          e.dataTransfer.effectAllowed = 'move';
                                        }}
                                        onDragEnd={() => highlight('')}
                                        onMouseEnter={() => trace(d.id)}
                                        onMouseLeave={() => trace('')}
                                      >
                                        <button
                                          type="button"
                                          className="ia-tile"
                                          title={[
                                            d.label,
                                            d.note,
                                            d.via && `via ${list.find((a) => a.id === d.via)?.label ?? d.via}`,
                                          ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                          onClick={(e) => {
                                            if (pinMode && d.pinned) {
                                              void save(deviceEdit(state, d.id, { pinned: undefined }), 'Unpin device');
                                              return;
                                            }
                                            if (e.shiftKey || e.metaKey || e.ctrlKey || selected.length)
                                              select(picked ? selected.filter((s) => s !== d.id) : [...selected, d.id]);
                                            else open({ type: 'device', id: d.id });
                                          }}
                                        >
                                          <i>
                                            <Icon name={symbol(d)} size={19} />
                                            {health && <em data-status={health} title={health} />}
                                          </i>
                                          <span>
                                            <strong>{d.label}</strong>
                                            <small>
                                              {d.pinned ? '◆ ' : ''}
                                              {info}
                                            </small>
                                          </span>
                                        </button>
                                        {state.editable && (
                                          <input
                                            type="checkbox"
                                            checked={picked}
                                            aria-label={`Select ${d.label}`}
                                            onChange={() =>
                                              select(
                                                picked ? selected.filter((id) => id !== d.id) : [...selected, d.id],
                                              )
                                            }
                                          />
                                        )}
                                        {planned && (
                                          <div className="ia-apps plan-apps">
                                            {d.plan?.note && (
                                              <button type="button" onClick={() => open({ type: 'device', id: d.id })}>
                                                {d.plan.note}
                                              </button>
                                            )}
                                            {d.groups
                                              .filter((g) => g.planned || g.moved)
                                              .map((g) => (
                                                <button
                                                  key={g.id}
                                                  type="button"
                                                  onClick={() => open({ type: 'app', id: g.id })}
                                                >
                                                  {g.name} ·{' '}
                                                  {g.moved
                                                    ? `from ${list.find((m) => m.id === g.host)?.label ?? g.host}`
                                                    : 'New'}
                                                </button>
                                              ))}
                                            {state.links
                                              ?.filter((l) => l.planned && l.from === d.id)
                                              .map((l) => (
                                                <button
                                                  key={l.id}
                                                  type="button"
                                                  onClick={() => open({ type: 'link', id: l.id })}
                                                >
                                                  {l.label} → {list.find((m) => m.id === l.to)?.label ?? l.to}
                                                </button>
                                              ))}
                                            {d.plan?.via && (
                                              <button type="button" onClick={() => open({ type: 'device', id: d.id })}>
                                                {d.medium} → {list.find((m) => m.id === d.via)?.label ?? d.via}
                                              </button>
                                            )}
                                          </div>
                                        )}
                                        {level === 2 && (
                                          <div className="ia-apps">
                                            {d.groups
                                              .filter((g) => !planned || !(g.planned || g.moved))
                                              .map((g) => (
                                                <button
                                                  type="button"
                                                  key={g.id}
                                                  onClick={() => open({ type: 'app', id: g.id })}
                                                >
                                                  <Icon name="cube" size={14} />
                                                  {g.name}
                                                  <small>{g.members.length || ''}</small>
                                                </button>
                                              ))}
                                            {d.loose.length > 0 && (
                                              <details>
                                                <summary>{d.loose.length} other services</summary>
                                                {d.loose.map((s) => (
                                                  <p key={s.id}>{state.serviceNames?.[s.id] ?? s.name}</p>
                                                ))}
                                              </details>
                                            )}
                                          </div>
                                        )}
                                      </fieldset>
                                    );
                                  })}
                                {!devices.length && <small>Drop devices here</small>}
                              </div>
                            )}
                          </fieldset>
                        );
                      })}
                  </section>
                ))}
              </div>
            ))}
          </div>
          <footer>
            {pinMode
              ? 'Drag within a room to pin display order. Click a pinned device to reset.'
              : route.size
                ? [...route]
                    .map((id) => list.find((d) => d.id === id)?.label ?? id)
                    .reverse()
                    .join(' → ')
                : 'Select a device to inspect · Drag to move · Shift-click to select several'}
          </footer>
        </>
      )}
    </div>
  );
}
