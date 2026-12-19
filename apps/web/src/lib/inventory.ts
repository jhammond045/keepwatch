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
}: FleetInventory): FleetInventory {
  return { devices, applications, locations, links, ignored, serviceNames };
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
