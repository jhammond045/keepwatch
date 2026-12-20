import type { FleetDevice, FleetInventory, InventoryState, ServiceSummary } from '@keepwatch/shared';
import type { Machine } from './fleet';

/** Saves a whole document as the next revision. Resolves false when the save failed (the page shows why). */
export type Save = (next: FleetInventory, message: string) => Promise<boolean>;

/** Only the document fields: what a save, an export or an undo step holds. */
export function documentOf({
  devices,
  applications,
  locations,
  links,
  ignored,
  serviceNames,
  unversionedIgnore,
}: FleetInventory): FleetInventory {
  return { devices, applications, locations, links, ignored, serviceNames, unversionedIgnore };
}
export function deviceEdit(state: FleetInventory, id: string, patch: Partial<FleetDevice>): FleetInventory {
  const d = state.devices.find((v) => v.id === id);
  return {
    ...documentOf(state),
    devices: d
      ? state.devices.map((v) => (v === d ? { ...d, ...patch } : v))
      : [...state.devices, { id, kind: 'host', location: [], ...patch }],
  };
}
/** Folds `source` into `target`: its ID and sources, links, uplinks and applications move over. */
export function mergeDevices(state: FleetInventory, source: string, target: string): FleetInventory {
  if (source === target) throw Error('Select two different devices');
  const from = state.devices.find((d) => d.id === source);
  const into = state.devices.find((d) => d.id === target);
  const replace = (s?: string) => (s === source ? target : s);
  const merged = deviceEdit(state, target, {
    sources: [...new Set([...(into?.sources ?? []), source, ...(from?.sources ?? [])])].filter((s) => s !== target),
  });
  return {
    ...merged,
    devices: merged.devices
      .filter((d) => d.id !== source)
      .map((d) => ({
        ...d,
        via: d.id === target && d.via === source ? from?.via : replace(d.via),
        plan: d.plan ? { ...d.plan, via: replace(d.plan.via) } : undefined,
      })),
    applications: merged.applications.map((a) => ({
      ...a,
      host: replace(a.host) ?? a.host,
      moveTo: replace(a.moveTo),
    })),
    links: merged.links
      ?.map((l) => ({ ...l, from: replace(l.from) ?? l.from, to: replace(l.to) ?? l.to }))
      .filter((l) => l.from !== l.to),
  };
}
/** Observations no device claims and nobody ignored. `known` holds reported host IDs, which need no claiming. */
export function unassigned(state: InventoryState, known: { id: string }[] = []) {
  const used = new Set([
    ...state.devices.flatMap((d) => [d.id, ...(d.sources ?? [])]),
    ...(state.ignored ?? []),
    ...known.map((k) => k.id),
  ]);
  return state.observations.filter((o) => !used.has(o.id));
}
/** Moves a service into `group`, taking it out of (or excluding it from) the others on that device. */
export function assignService(state: FleetInventory, m: Machine, service: ServiceSummary, group: string) {
  const next = deviceEdit(state, m.id, {});
  for (const g of m.groups) {
    if (!g.members.includes(service) && g.id !== group) continue;
    const raw = next.applications.find((a) => a.id === g.id) ?? {
      id: g.id,
      name: g.name,
      host: m.id,
      project: g.project,
      services: [],
      dependsOn: [],
    };
    const services = raw.services.filter((s) => s !== service.name);
    const exclude = (raw.exclude ?? []).filter((s) => s !== service.name);
    if (g.id === group) services.push(service.name);
    else if (raw.project) exclude.push(service.name);
    next.applications = next.applications.filter((a) => a.id !== g.id).concat({ ...raw, services, exclude });
  }
  return next;
}

/**
 * A plain-text diff of two documents, by device, application and link ID, in one pass over each list. Order is
 * part of the document (it drives the map's layout), so a reordered list is reported too.
 */
export function documentDiff(before: FleetInventory, after: FleetInventory) {
  const lines: string[] = [];
  for (const field of ['devices', 'applications', 'links'] as const) {
    const a = before[field] ?? [],
      b = after[field] ?? [];
    const old = new Map<string, string>(a.map((i) => [i.id, JSON.stringify(i)]));
    const next = new Map<string, string>(b.map((i) => [i.id, JSON.stringify(i)]));
    for (const id of new Set([...old.keys(), ...next.keys()])) {
      const was = old.get(id),
        now = next.get(id);
      if (was !== now) lines.push([field, id, was && `- ${was}`, now && `+ ${now}`].filter(Boolean).join('\n'));
    }
    const kept = (list: { id: string }[], other: Map<string, string>) =>
      list.filter((i) => other.has(i.id)).map((i) => i.id);
    if (kept(a, next).join('\n') !== kept(b, old).join('\n')) lines.push(`${field} order → ${kept(b, old).join(', ')}`);
  }
  for (const field of ['ignored', 'locations', 'serviceNames'] as const)
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field]))
      lines.push(`${field} → ${JSON.stringify(after[field] ?? [])}`);
  return lines.join('\n\n') || 'No changes';
}

/** Undo and redo keep this many steps. */
export const maxUndo = 50;

/** Adds a step to an undo or redo stack, dropping the oldest past `maxUndo`. */
export function pushStep<T>(stack: T[], item: T) {
  stack.push(item);
  if (stack.length > maxUndo) stack.splice(0, stack.length - maxUndo);
}

/** A random ID. `crypto.randomUUID` only exists on secure origins, and Keepwatch is often served over plain HTTP. */
export function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The save request for an edit: `change` applied to `base`, submitted against `base`'s revision, so the server
 * refuses it (409) when anyone saved since `base` was read.
 */
export function inventoryEdit(base: InventoryState, change: (doc: FleetInventory) => FleetInventory, message: string) {
  return {
    inventory: documentOf(change(documentOf(base))),
    message: message.slice(0, 180),
    revision: base.revision,
  };
}
