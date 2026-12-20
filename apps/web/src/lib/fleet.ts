import type {
  App,
  FleetApplication,
  FleetDevice,
  FleetInventory,
  FleetObservation,
  FleetWorkload,
  HostSummary,
  ServiceSummary,
} from '@keepwatch/shared';

export type View = 'Physical' | 'Applications' | 'Development' | 'Planned';
/** An application with the services it matched on its host, and its Keepwatch app check if any. */
export type Group = FleetApplication & { check?: App; members: ServiceSummary[]; moved: boolean };
/** One device on the map: its inventory entry joined with the live host, its groups and its loose services. */
export type Machine = FleetDevice & {
  label: string;
  /** What discovery saw for this device (its ID or its sources), newest first. */
  observations?: FleetObservation[];
  live?: HostSummary;
  groups: Group[];
  loose: ServiceSummary[];
  /** Development workloads on this device. */
  jobs: FleetWorkload[];
};
/**
 * Joins the inventory with what collectors report. Reported hosts without an entry appear unplaced, Compose
 * projects nobody grouped become their own group, and in the Planned view plans and moves apply.
 */
export function machines(
  snapshot: FleetInventory & { observations?: FleetObservation[]; workloads?: FleetWorkload[] },
  hosts: HostSummary[],
  services: ServiceSummary[],
  apps: App[],
  view: View,
): Machine[] {
  const plan = view === 'Planned';
  const devices = new Map(snapshot.devices.map((d) => [d.id, plan && d.plan ? { ...d, ...d.plan } : d]));
  const aliases = new Map(snapshot.devices.flatMap((d) => (d.sources ?? []).map((source) => [source, d.id] as const)));
  const resolve = (id: string) => aliases.get(id) ?? id;
  for (const h of hosts)
    if (!devices.has(resolve(h.id)))
      devices.set(h.id, {
        id: h.id,
        kind: h.kind === 'router' ? 'router' : h.kind === 'nas' ? 'storage' : 'host',
        location: [],
        via: h.parentId,
        medium: h.parentId ? 'Guest' : undefined,
      });
  const groups: Group[] = [];
  const checks = new Set<string>();
  for (const a of snapshot.applications) {
    const check =
      apps.find((c) => c.id === (a.appId ?? a.id)) ||
      apps.find((c) => c.name === a.name && (!c.hostId || c.hostId === a.host));
    if (check) checks.add(check.id);
    if (a.planned && !plan) continue;
    const moved = !!(plan && a.moveTo && a.moveTo !== a.host);
    groups.push({
      ...a,
      moved,
      check,
      members: services.filter(
        (s) =>
          resolve(s.hostId) === a.host &&
          (a.services.includes(s.name) ||
            (a.project && a.project === s.composeProject && !a.exclude?.includes(s.name))),
      ),
    });
  }
  const projects = new Map<string, Group>();
  const assignedNames = new Set(groups.flatMap((g) => g.members));
  for (const s of services) {
    const project = s.composeProject,
      host = resolve(s.hostId);
    if (!project || assignedNames.has(s) || snapshot.applications.some((a) => a.host === host && a.project === project))
      continue;
    const id = `compose:${host}:${project}`;
    if (snapshot.applications.some((a) => a.id === id)) continue;
    if (!projects.has(id))
      projects.set(id, { id, name: project, host, project, moved: false, services: [], members: [], dependsOn: [] });
    projects.get(id)?.members.push(s);
  }
  groups.push(...projects.values());
  for (const c of apps)
    if (c.hostId && !checks.has(c.id))
      groups.push({
        id: c.id,
        name: c.name,
        host: resolve(c.hostId),
        check: c,
        moved: false,
        members: [],
        services: [],
        dependsOn: [],
      });
  const workloads = snapshot.workloads ?? [];
  for (const id of [
    ...groups.map((g) => g.host),
    ...workloads.map((w) => resolve(w.host)),
    ...services.map((s) => resolve(s.hostId)),
  ])
    if (!devices.has(id)) devices.set(id, { id, kind: 'host', location: [] });
  const assigned = new Set(groups.flatMap((g) => g.members));
  const result: Machine[] = [];
  for (const d of devices.values()) {
    if (d.planned && !plan) continue;
    const live = hosts.find((h) => h.id === d.id) ?? hosts.find((h) => resolve(h.id) === d.id);
    const observations = (snapshot.observations ?? [])
      .filter((o) => resolve(o.id) === d.id)
      .sort((a, b) => b.seen - a.seen);
    const via = d.via ?? observations.find((o) => o.via)?.via ?? live?.parentId;
    const parent = via ? resolve(via) : undefined;
    const jobs = workloads.filter((w) => resolve(w.host) === d.id);
    const own = groups.filter(
      (g) => (g.moved ? g.moveTo : g.host) === d.id && (view !== 'Development' || g.development),
    );
    const loose = services.filter((s) => resolve(s.hostId) === d.id && !assigned.has(s));
    if (view === 'Development' && !own.length && !jobs.length) continue;
    if (view === 'Applications' && !own.length && !loose.length) continue;
    result.push({
      ...d,
      plan: plan ? d.plan : undefined,
      label:
        d.name ||
        live?.name ||
        observations.find((o) => o.wyze?.name)?.wyze?.name ||
        observations.find((o) => o.name)?.name ||
        d.id,
      observations,
      via: parent !== d.id ? parent : undefined,
      medium: d.medium ?? observations.find((o) => o.medium)?.medium,
      live,
      groups: own,
      loose: view === 'Development' ? [] : loose,
      jobs,
    });
  }
  return result;
}
export const pathName = (d: FleetDevice) => d.location.join(' / ') || 'Unplaced';

/** Every application that depends on `id`, directly or through others. */
export function impact(list: Machine[], id: string) {
  const affected = new Set([id]);
  const groups = list.flatMap((m) => m.groups);
  let changed = true;
  while (changed) {
    changed = false;
    for (const g of groups)
      if (!affected.has(g.id) && g.dependsOn.some((dep) => affected.has(dep))) {
        affected.add(g.id);
        changed = true;
      }
  }
  return groups.filter((g) => g.id !== id && affected.has(g.id));
}
