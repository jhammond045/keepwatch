import type { FleetDevice, FleetInventory, ServiceSummary } from '@keepwatch/shared';
import type { Machine } from './fleet';

/** Saves a whole document as the next revision. Resolves false when the save failed (the page shows why). */
export type Save = (next: FleetInventory, message: string) => Promise<boolean>;

/** Only the document fields: what a save, an export or an undo step holds. */
export function documentOf({ devices, applications, locations, links, serviceNames }: FleetInventory): FleetInventory {
  return { devices, applications, locations, links, serviceNames };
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
