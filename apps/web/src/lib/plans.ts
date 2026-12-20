import type { FleetInventory } from '@keepwatch/shared';
import type { Target } from '../components/inventory/Inspector';
import type { Machine } from './fleet';
import { documentOf } from './inventory';

export const keyOf = (t: Target) => `${t.type}:${t.id}`;

// A move or connection must never point to an endpoint that only exists in the future.
export function applyPlan(state: FleetInventory, targets: Target[]) {
  const keys = new Set(targets.map(keyOf));
  const device = (id?: string) => {
    const d = state.devices.find((v) => v.id === id);
    if (!d?.planned || keys.has(`device:${id}`)) return;
    keys.add(`device:${id}`);
    device(d.plan?.via ?? d.via);
  };
  function app(id: string) {
    const a = state.applications.find((v) => v.id === id);
    if (!a) return;
    keys.add(`app:${id}`);
    device(a.moveTo ?? a.host);
    for (const dep of a.dependsOn)
      if (!keys.has(`app:${dep}`) && state.applications.some((v) => v.id === dep && v.planned)) app(dep);
  }
  for (const t of targets) {
    if (t.type === 'app') app(t.id);
    if (t.type === 'device') {
      const d = state.devices.find((v) => v.id === t.id);
      device(d?.plan?.via ?? d?.via);
    }
    if (t.type === 'link') {
      const l = state.links?.find((v) => v.id === t.id);
      device(l?.from);
      device(l?.to);
    }
  }
  const next = documentOf(state);
  next.devices = state.devices.map((d) => {
    if (!keys.has(`device:${d.id}`)) return d;
    const { plan, planned, ...base } = d;
    return { ...base, ...plan };
  });
  next.applications = state.applications.map((a) => {
    if (!keys.has(`app:${a.id}`)) return a;
    const { planned, moveTo, ...base } = a;
    return { ...base, host: moveTo ?? a.host };
  });
  next.links = state.links?.map((l) => {
    if (!keys.has(`link:${l.id}`)) return l;
    const { planned, ...base } = l;
    return base;
  });
  return { next, keys };
}

export function changesOnly(list: Machine[], state: FleetInventory) {
  const ids = new Set<string>();
  for (const d of list) {
    if (d.plan || d.planned) {
      ids.add(d.id);
      if (d.via && (d.planned || d.plan?.via || d.plan?.medium)) ids.add(d.via);
    }
    for (const g of d.groups)
      if (g.planned || g.moved) {
        ids.add(d.id);
        if (g.moved) ids.add(g.host);
      }
  }
  for (const l of state.links ?? [])
    if (l.planned) {
      ids.add(l.from);
      ids.add(l.to);
    }
  return list
    .filter((d) => ids.has(d.id))
    .map((d) => ({ ...d, groups: d.groups.filter((g) => g.planned || g.moved), jobs: [], loose: [] }));
}
