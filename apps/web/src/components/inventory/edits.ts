import type { FleetDevice, FleetInventory } from '@keepwatch/shared';

export const pathParts = (path: string) =>
  path
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
export const samePath = (a: string[], b: string[]) => a.length === b.length && under(a, b);
export const under = (path: string[], base: string[]) => base.every((part, i) => path[i] === part);
export function locationOptions(state: FleetInventory) {
  const paths = new Set<string>();
  for (const path of [
    ...(state.locations ?? []),
    ...state.devices.flatMap((d) => [d.location, d.plan?.location ?? []]),
  ]) {
    for (let i = 1; i <= path.length; i++) paths.add(path.slice(0, i).join(' / '));
  }
  return [...paths].sort();
}

export function changeLocation(state: FleetInventory, oldPath: string[], newPath: string[]) {
  const explicit = state.locations ?? [];
  if (!newPath.length) {
    if (!oldPath.length) throw Error('Enter a location.');
    if (
      state.devices.some((d) => under(d.location, oldPath) || (d.plan?.location && under(d.plan.location, oldPath))) ||
      explicit.some((p) => p.length > oldPath.length && under(p, oldPath))
    )
      throw Error('Move the contents of this location first.');
    return { ...state, locations: explicit.filter((p) => !samePath(p, oldPath)) };
  }
  if (!samePath(oldPath, newPath) && locationOptions(state).some((p) => samePath(pathParts(p), newPath)))
    throw Error('That location already exists.');
  if (!oldPath.length) return { ...state, locations: [...explicit, newPath] };
  if (newPath.length > oldPath.length && under(newPath, oldPath)) throw Error('Choose a parent outside this location.');
  const rename = (p: string[]) => (under(p, oldPath) ? [...newPath, ...p.slice(oldPath.length)] : p);
  return {
    ...state,
    locations: explicit.map(rename),
    devices: state.devices.map((d) => ({
      ...d,
      location: rename(d.location),
      plan: d.plan?.location ? { ...d.plan, location: rename(d.plan.location) } : d.plan,
    })),
  };
}
export function upsert<T extends { id: string }>(items: T[], item: T) {
  return items.some((i) => i.id === item.id) ? items.map((i) => (i.id === item.id ? item : i)) : [...items, item];
}
/** Referencing an observed host needs just an ID anchor, never a stored copy of its runtime properties. */
export function withAnchors(next: FleetInventory, ids: (string | undefined)[]) {
  const devices = [...next.devices];
  for (const id of ids) if (id && !devices.some((d) => d.id === id)) devices.push({ id, location: [], kind: 'host' });
  return { ...next, devices };
}

export function removeDevice(state: FleetInventory, id: string) {
  if (
    state.applications.some((a) => a.host === id || a.moveTo === id) ||
    state.devices.some((d) => d.via === id || d.plan?.via === id) ||
    state.links?.some((l) => l.from === id || l.to === id)
  )
    throw Error('Move applications and remove connections to this device first.');
  return { ...state, devices: state.devices.filter((d) => d.id !== id) };
}
export function clearOverrides(d: FleetDevice): FleetDevice {
  return {
    id: d.id,
    sources: d.sources,
    kind: 'host',
    location: d.location,
    planned: d.planned,
    plan: d.plan,
    pinned: d.pinned,
  };
}
