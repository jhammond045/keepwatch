/**
 * Apps as a whole: a fleet application's code (folders and T3 Code checkouts), its deployments with components on
 * any number of hosts, and its endpoints. Resolves each code link against what agents and T3 Code report, follows it
 * when the code moves, matches units and containers to the app by folder and by name, and suggests links it can't be
 * sure of. The authored document stays in `inventory.db` revisions; what was observed (where each link was last
 * found, and move events) is kept beside it (see `AppStateStore`).
 */
import type {
  App,
  AppCodeCopy,
  AppCodeView,
  AppComponentView,
  AppDeploymentView,
  AppEndpointView,
  AppEvent,
  AppSuggestionLink,
  Finding,
  FleetApplication,
  FleetAppsState,
  FleetAppView,
  FleetCodeLink,
  FleetComponent,
  FleetInventory,
  HostInventory,
  HostUnit,
  Monitor,
  ServiceSummary,
  T3Environment,
  T3Project,
} from '@keepwatch/shared';
import { stableKey } from './apps';

/** What Keepwatch learned about one code link: how to recognise it, and where it was last found. */
export interface LinkState {
  identity?: {
    t3?: { environmentId: string; projectId: string };
    rootCommit?: string;
    remote?: string;
    marker?: string;
  };
  hostId?: string;
  path?: string;
  /** Epoch ms since it is gone everywhere. */
  goneSince?: number;
  moved?: { from: string; to: string; at: number };
}

/** Where link state and events are kept (`InventoryStore`; a map in tests). */
export interface AppStateStore {
  linkState(app: string, link: string): LinkState | undefined;
  setLinkState(app: string, link: string, state: LinkState): void;
  events(app: string): AppEvent[];
  addEvent(event: AppEvent): void;
}

export interface AppModelInput {
  inventory: FleetInventory;
  hosts: HostInventory[];
  services: ServiceSummary[];
  t3Projects: T3Project[];
  t3Environments: T3Environment[];
  apps: App[];
  monitors: Monitor[];
  now: number;
}

/** A move stays news for a day; code gone for an hour is missing. An inventory older than 30 min doesn't count. */
export const movedForMs = 24 * 3600_000;
export const missingAfterMs = 3600_000;
const freshForMs = 30 * 60_000;
const maxSuggestions = 50;

/** One folder some source reported: an agent location, a T3 Code checkout, or both merged. */
interface Place extends AppCodeCopy {
  t3Key?: string;
}

const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const base = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? path;
const under = (path: string | undefined, root: string) =>
  Boolean(path) && (path === root || (path as string).startsWith(`${root.replace(/\/+$/, '')}/`));
const where = (hostId: string | undefined, path: string) => `${hostId ?? '?'}:${path}`;

/** A stable key for a link as written, so its state survives edits to other links. */
export const linkKey = (link: FleetCodeLink) =>
  stableKey(
    JSON.stringify(
      link.kind === 'directory'
        ? [link.role, link.kind, link.host, link.path]
        : [link.role, link.kind, link.key, link.environmentId, link.projectId],
    ),
  );

/** Every folder agents and T3 Code report, merged by host and path. */
function places(input: AppModelInput): Place[] {
  const byWhere = new Map<string, Place>();
  for (const host of input.hosts)
    for (const l of host.locations ?? [])
      byWhere.set(where(host.hostId, l.path), {
        hostId: host.hostId,
        path: l.path,
        branch: l.branch,
        lastCommit: l.lastCommit,
        dirty: l.dirty,
        rootCommit: l.rootCommit,
        remote: l.remote,
        marker: l.marker,
      });
  const envHost = new Map(input.t3Environments.map((e) => [e.environmentId, e.hostId]));
  for (const p of input.t3Projects) {
    const hostId = envHost.get(p.environmentId);
    const path = p.workspaceRoot.replace(/(.)\/+$/, '$1');
    const at = where(hostId, path);
    const t3 = { environmentId: p.environmentId, projectId: p.projectId, title: p.title, checkoutLink: p.checkoutLink };
    const seen = byWhere.get(at);
    byWhere.set(at, {
      ...(seen ?? { hostId, path }),
      t3,
      t3Key: p.key,
      remote: seen?.remote ?? p.repository?.canonicalKey,
    });
  }
  return [...byWhere.values()];
}

const fresh = (input: AppModelInput, hostId: string | undefined) => {
  const host = input.hosts.find((h) => h.hostId === hostId);
  return host && input.now - Date.parse(host.seen) <= freshForMs ? host : undefined;
};

/** True when the host's agent scans `path` (it is under one of its roots) and reported recently. */
const covered = (input: AppModelInput, hostId: string | undefined, path: string | undefined) => {
  const host = fresh(input, hostId);
  return Boolean(host && path && (host.roots ?? []).some((root) => under(path, root)));
};

/**
 * Finds a code link's copies, strongest identity first: T3 project id, root commit (and remote), marker, then the
 * path itself. A T3 checkout whose folder an agent covers but no longer sees doesn't count: the folder moved without
 * T3 Code knowing, and the root commit finds it.
 */
function candidates(link: FleetCodeLink, state: LinkState, all: Place[], input: AppModelInput): Place[] {
  const id = state.identity ?? {};
  const agentSees = (p: Place) =>
    !covered(input, p.hostId, p.path) ||
    input.hosts.some((h) => h.hostId === p.hostId && h.locations?.some((l) => l.path === p.path));
  const tiers: (() => Place[])[] = [
    () =>
      link.kind === 't3-project' && link.key && !(link.environmentId && link.projectId)
        ? all.filter((p) => p.t3Key === link.key)
        : [],
    () => {
      const t3 = link.kind === 't3-project' && link.environmentId && link.projectId ? link : id.t3;
      if (!t3?.environmentId || !t3.projectId) return [];
      return all.filter(
        (p) => p.t3?.environmentId === t3.environmentId && p.t3?.projectId === t3.projectId && agentSees(p),
      );
    },
    () =>
      id.rootCommit
        ? all.filter((p) => p.rootCommit === id.rootCommit && (!id.remote || !p.remote || p.remote === id.remote))
        : [],
    () => (id.marker ? all.filter((p) => p.marker === id.marker) : []),
    () => (link.kind === 'directory' ? all.filter((p) => p.hostId === link.host && p.path === link.path) : []),
  ];
  for (const tier of tiers) {
    const found = tier();
    if (found.length) return found;
  }
  return [];
}

/** Learns how to recognise a link from where it was found, keeping what the owner wrote. */
function learn(link: FleetCodeLink, state: LinkState, place: Place | undefined): LinkState['identity'] {
  const own = link.kind === 'directory' ? link : undefined;
  return {
    // A folder holding a repo is known by its root commit (which finds every clone); T3 ids are for the rest.
    t3:
      state.identity?.t3 ??
      (place?.t3 && !(own && (own.rootCommit ?? place.rootCommit))
        ? { environmentId: place.t3.environmentId, projectId: place.t3.projectId }
        : undefined),
    rootCommit: own?.rootCommit ?? state.identity?.rootCommit ?? place?.rootCommit,
    remote: own?.remote ?? state.identity?.remote ?? place?.remote,
    marker: own?.marker ?? state.identity?.marker ?? place?.marker,
  };
}

const label = (link: FleetCodeLink) =>
  link.kind === 'directory' ? where(link.host, link.path) : (link.key ?? `${link.environmentId}/${link.projectId}`);

/** Resolves one code link, records moves and absences, and returns what the app page shows. */
function resolveCode(
  app: FleetApplication,
  link: FleetCodeLink,
  index: number,
  all: Place[],
  input: AppModelInput,
  store: AppStateStore,
): AppCodeView {
  const key = linkKey(link);
  const before = store.linkState(app.id, key) ?? {};
  // First time: recognise it by what sits at the folder (or checkout) as written.
  const seed =
    before.identity ??
    learn(
      link,
      {},
      link.kind === 'directory' ? all.find((p) => p.hostId === link.host && p.path === link.path) : undefined,
    );
  const state: LinkState = { ...before, identity: seed };
  const found = candidates(link, state, all, input);
  const authored =
    link.kind === 'directory'
      ? { hostId: link.host, path: link.path }
      : { hostId: found[0]?.hostId, path: found[0]?.path ?? '' };
  const last = { hostId: before.hostId ?? authored.hostId, path: before.path ?? authored.path };
  const event = (kind: AppEvent['kind'], text: string) =>
    store.addEvent({ at: new Date(input.now).toISOString(), appId: app.id, kind, text });
  const view: AppCodeView = {
    index,
    role: link.role,
    kind: link.kind,
    state: 'ok',
    label: label(link),
    copies: [],
  };
  if (!found.length) {
    const watched =
      covered(input, last.hostId, last.path) || (link.kind === 't3-project' && input.t3Projects.length > 0);
    if (watched && (state.identity?.rootCommit || state.identity?.marker || state.identity?.t3 || before.hostId)) {
      state.goneSince = before.goneSince ?? input.now;
      if (!before.goneSince) event('missing', `${link.role} not found at ${where(last.hostId, last.path)}`);
    }
    view.state = state.goneSince && input.now - state.goneSince > missingAfterMs ? 'missing' : 'unknown';
    view.goneSince = state.goneSince ? new Date(state.goneSince).toISOString() : undefined;
  } else {
    const primary =
      found.find((p) => p.hostId === last.hostId && p.path === last.path) ??
      found.find((p) => p.hostId === last.hostId) ??
      found.find((p) => p.hostId === authored.hostId) ??
      (found[0] as Place);
    // A folder found elsewhere than written (or than last time) moved: follow it. A T3 key has no path of its own.
    const tracked = before.hostId !== undefined || link.kind === 'directory';
    if (tracked && (primary.hostId !== last.hostId || primary.path !== last.path)) {
      const from = where(last.hostId, last.path);
      const to = where(primary.hostId, primary.path);
      state.moved = { from, to, at: input.now };
      event('moved', `${link.role} moved from ${from} to ${to}`);
    }
    if (before.goneSince) event('found', `${link.role} back at ${where(primary.hostId, primary.path)}`);
    state.goneSince = undefined;
    state.hostId = primary.hostId;
    state.path = primary.path;
    state.identity = learn(link, state, primary);
    const recent = state.moved && input.now - state.moved.at < movedForMs ? state.moved : undefined;
    view.state = recent ? 'moved' : found.length > 1 ? 'copies' : 'ok';
    view.moved = recent && { from: recent.from, to: recent.to, at: new Date(recent.at).toISOString() };
    view.copies = found.map((place) => {
      const { t3Key: _key, ...copy } = place;
      return place === primary ? { ...copy, primary: true } : copy;
    });
    const t3Key = link.kind === 't3-project' && link.key ? link.key : primary.t3Key;
    const t3 = t3Key ? input.t3Projects.find((p) => p.key === t3Key) : undefined;
    if (t3) view.t3 = { key: t3.key, title: t3.title, link: t3.link };
  }
  if (JSON.stringify(state) !== JSON.stringify(before)) store.setLinkState(app.id, key, state);
  return view;
}

/* ----------------------------------------------------------- components */

const unitNames = (name: string) => (/\.(service|timer)$/.test(name) ? [name] : [`${name}.service`, `${name}.timer`]);

/** The names an app answers to: its id, name and aliases, normalised. */
const namesOf = (app: FleetApplication) =>
  new Set([app.id, app.name, ...(app.aliases ?? [])].map(norm).filter((n) => n.length >= 3));

/** A unit named after the app (`<name>.service`, `<name>-worker.timer`). */
const unitNamed = (unit: HostUnit, names: Set<string>) => {
  const stem = unit.name.replace(/\.(service|timer)$/, '');
  return names.has(norm(stem)) || [...names].some((n) => norm(stem.split(/[-_@]/)[0] ?? '') === n);
};

interface Runtime {
  units: (HostUnit & { hostId: string })[];
  services: ServiceSummary[];
}

function runtime(input: AppModelInput): Runtime {
  return {
    units: input.hosts.flatMap((h) => (h.units ?? []).map((u) => ({ ...u, hostId: h.hostId }))),
    services: input.services,
  };
}

const serviceState = (list: ServiceSummary[]) =>
  !list.length
    ? undefined
    : list.every((s) => s.state === 'running')
      ? 'running'
      : list.some((s) => s.state === 'running')
        ? 'partial'
        : (list[0]?.state ?? 'unknown');

/** The live state of an authored component: a unit's ActiveState, its containers', or `missing`. */
function componentView(c: FleetComponent, rt: Runtime, input: AppModelInput, match: AppComponentView['match']) {
  const view: AppComponentView = { kind: c.kind, hostId: c.host, name: c.name, path: c.path, match };
  const reported = fresh(input, c.host);
  if (c.kind === 'unit' && c.name) {
    const names = unitNames(c.name);
    const unit = rt.units.find((u) => u.hostId === c.host && names.includes(u.name));
    if (unit) view.name = unit.name;
    view.state = unit?.state ?? (reported?.units ? 'missing' : undefined);
  } else if (c.kind === 'compose' || c.kind === 'container') {
    const list = rt.services.filter(
      (s) => s.hostId === c.host && (c.kind === 'compose' ? s.composeProject === c.name : s.name === c.name),
    );
    view.services = list.map((s) => s.id);
    view.state = serviceState(list) ?? (rt.services.some((s) => s.hostId === c.host) ? 'missing' : undefined);
  } else if (c.path) {
    const path = c.path;
    const seen = input.hosts.find((h) => h.hostId === c.host)?.locations?.some((l) => l.path === path);
    view.state = seen ? 'present' : undefined;
  }
  return view;
}

const componentId = (c: Pick<AppComponentView, 'kind' | 'hostId' | 'name' | 'path'>) =>
  `${c.kind}|${c.hostId}|${c.name ?? ''}|${c.path ?? ''}`;

/**
 * Units and containers that belong to the app without being written in it: running from one of its code folders
 * (or deploy and data folders), or named after it. Plus the legacy single-host `project` and `services`.
 */
function matched(app: FleetApplication, folders: { hostId: string; path: string }[], rt: Runtime): AppComponentView[] {
  const out: AppComponentView[] = [];
  const names = namesOf(app);
  for (const u of rt.units) {
    const byPath = folders.some(
      (f) => f.hostId === u.hostId && (under(u.workingDirectory, f.path) || under(u.exec, f.path)),
    );
    if (byPath || unitNamed(u, names))
      out.push({ kind: 'unit', hostId: u.hostId, name: u.name, state: u.state, match: byPath ? 'path' : 'name' });
  }
  const projects = new Map<string, ServiceSummary[]>();
  for (const s of rt.services) {
    const legacy =
      s.hostId === app.host &&
      (app.services.includes(s.name) ||
        (app.project && app.project === s.composeProject && !app.exclude?.includes(s.name)));
    const byPath = folders.some((f) => f.hostId === s.hostId && under(s.composeDir, f.path));
    const byName = names.has(norm(s.composeProject ?? s.name));
    if (!legacy && !byPath && !byName) continue;
    const match: AppComponentView['match'] = legacy ? 'authored' : byPath ? 'path' : 'name';
    if (s.composeProject) {
      const key = `${s.hostId}|${s.composeProject}|${match}`;
      projects.set(key, [...(projects.get(key) ?? []), s]);
    } else out.push({ kind: 'container', hostId: s.hostId, name: s.name, state: s.state, match, services: [s.id] });
  }
  for (const [key, list] of projects) {
    const [hostId, name, match] = key.split('|') as [string, string, AppComponentView['match']];
    out.push({ kind: 'compose', hostId, name, state: serviceState(list), match, services: list.map((s) => s.id) });
  }
  return out;
}

/* ------------------------------------------------------------ endpoints */

function endpointView(e: AppEndpointView, input: AppModelInput): AppEndpointView {
  if (!e.monitor) return e;
  const monitor = input.monitors.find((m) => m.id === e.monitor);
  const app = input.apps.find((a) => a.id === e.monitor);
  return { ...e, status: monitor?.status ?? app?.status, monitorName: monitor?.name ?? app?.name };
}

/* ------------------------------------------------------------------ all */

/** The launcher app a fleet application belongs to: by `appId`, by id, else by name. */
export const launcherApp = (a: FleetApplication, apps: App[]) =>
  apps.find((c) => c.id === (a.appId ?? a.id)) ?? apps.find((c) => c.name === a.name);

export interface AppModelResult extends FleetAppsState {
  findings: Finding[];
}

/** Resolves every application. Writes link state and events to `store` only when something changed. */
export function resolveApps(input: AppModelInput, store: AppStateStore): AppModelResult {
  const all = places(input);
  const rt = runtime(input);
  const findings: Finding[] = [];
  const claimedUnits = new Set<string>();
  const claimedServices = new Set<string>();
  const claimedFolders: { hostId?: string; path: string; appId: string }[] = [];
  const views: FleetAppView[] = input.inventory.applications.map((app) => {
    const code = (app.code ?? []).map((link, i) => resolveCode(app, link, i, all, input, store));
    const folders = [
      ...code.flatMap((c) =>
        c.copies.flatMap((copy) => (copy.hostId ? [{ hostId: copy.hostId, path: copy.path }] : [])),
      ),
      ...(app.deployments ?? []).flatMap((d) =>
        d.components.flatMap((c) => (c.path ? [{ hostId: c.host, path: c.path }] : [])),
      ),
    ];
    for (const f of folders) claimedFolders.push({ ...f, appId: app.id });
    const deployments: AppDeploymentView[] = (
      app.deployments?.length ? app.deployments : [{ name: 'default', components: [], endpoints: [] }]
    ).map((d) => ({
      name: d.name,
      hosts: [],
      endpoints: d.endpoints.map((e) => endpointView(e, input)),
    }));
    const add = (deployment: AppDeploymentView, c: AppComponentView) => {
      let host = deployment.hosts.find((h) => h.hostId === c.hostId);
      if (!host) {
        host = { hostId: c.hostId, components: [] };
        deployment.hosts.push(host);
      }
      host.components.push(c);
    };
    const seen = new Set<string>();
    (app.deployments ?? []).forEach((d, i) => {
      for (const c of d.components) {
        const view = componentView(c, rt, input, 'authored');
        seen.add(componentId(view));
        add(deployments[i] as AppDeploymentView, view);
      }
    });
    for (const c of matched(app, folders, rt)) {
      if (seen.has(componentId(c))) continue;
      seen.add(componentId(c));
      const target =
        deployments.find((d) => d.hosts.some((h) => h.hostId === c.hostId)) ??
        deployments.find((d) => d.hosts.length === 0 && d.name === 'default') ??
        (deployments[0] as AppDeploymentView);
      add(target, c);
    }
    for (const d of deployments)
      for (const h of d.hosts)
        for (const c of h.components) {
          if (c.kind === 'unit' && c.name) claimedUnits.add(`${c.hostId}|${c.name}`);
          for (const id of c.services ?? []) claimedServices.add(id);
        }
    const launcher = launcherApp(app, input.apps);
    if (launcher)
      for (const u of launcher.urls) {
        const d = deployments[0] as AppDeploymentView;
        if (!d.endpoints.some((e) => e.url === u.url))
          d.endpoints.push({
            url: u.url,
            network: u.kind,
            monitor: launcher.id,
            status: launcher.status,
            monitorName: launcher.name,
          });
      }
    if (app.url && !deployments.some((d) => d.endpoints.some((e) => e.url === app.url)))
      (deployments[0] as AppDeploymentView).endpoints.push({ url: app.url, network: 'lan' });
    for (const c of code) {
      const id = `${app.id}:${c.index}`;
      if (c.state === 'moved' && c.moved)
        findings.push({
          id: `app:moved:${id}`,
          severity: 'info',
          title: `${app.name} code moved`.slice(0, 60),
          source: 'rule',
          basedOn: [`from ${c.moved.from}`, `to ${c.moved.to}`],
          since: c.moved.at,
          link: { page: 'application', id: app.id },
        });
      if (c.state === 'missing')
        findings.push({
          id: `app:missing:${id}`,
          severity: 'warn',
          title: `${app.name} code missing`.slice(0, 60),
          source: 'rule',
          basedOn: [c.label, `gone since ${c.goneSince}`],
          since: c.goneSince,
          link: { page: 'application', id: app.id },
        });
    }
    return {
      id: app.id,
      name: app.name,
      aliases: app.aliases ?? [],
      description: app.description,
      code,
      deployments: deployments.filter((d) => d.name !== 'default' || d.hosts.length || d.endpoints.length),
      appId: launcher?.id,
      status: launcher?.status,
      events: store.events(app.id),
    };
  });
  return {
    apps: views,
    suggestions: suggest(input, all, rt, views, claimedUnits, claimedServices, claimedFolders),
    unattributed: input.hosts.map((h) => ({
      hostId: h.hostId,
      units: (h.units ?? []).filter((u) => !claimedUnits.has(`${h.hostId}|${u.name}`)).map((u) => u.name),
      services: input.services.filter((s) => s.hostId === h.hostId && !claimedServices.has(s.id)).map((s) => s.id),
    })),
    findings,
  };
}

/* ---------------------------------------------------------- suggestions */

/**
 * - A unit or container running from a folder an agent found, that no app claims: join the app that folder looks
 *   like (by name), or a new app.
 * - A T3 Code project or a repo whose name is an app's name or alias, not linked yet: link it as the app's code.
 * Nothing already ignored (its id in the inventory's `ignored`) comes back.
 */
function suggest(
  input: AppModelInput,
  all: Place[],
  rt: Runtime,
  views: FleetAppView[],
  claimedUnits: Set<string>,
  claimedServices: Set<string>,
  claimedFolders: { hostId?: string; path: string; appId: string }[],
): AppSuggestionLink[] {
  const ignored = new Set(input.inventory.ignored ?? []);
  const out = new Map<string, AppSuggestionLink>();
  const push = (s: AppSuggestionLink) => {
    if (!ignored.has(s.id) && !out.has(s.id) && out.size < maxSuggestions) out.set(s.id, s);
  };
  const byName = (name: string | undefined) => {
    if (!name) return;
    const n = norm(name);
    return input.inventory.applications.find((a) => n.length >= 3 && namesOf(a).has(n));
  };
  const folderOf = (hostId: string, path: string | undefined) =>
    path ? all.find((p) => p.hostId === hostId && under(path, p.path)) : undefined;
  for (const u of rt.units) {
    if (claimedUnits.has(`${u.hostId}|${u.name}`)) continue;
    const place = folderOf(u.hostId, u.workingDirectory) ?? folderOf(u.hostId, u.exec);
    if (!place) continue;
    const owner =
      claimedFolders.find((f) => f.hostId === u.hostId && under(place.path, f.path))?.appId ??
      byName(base(place.path))?.id ??
      byName(place.remote?.split('/').pop())?.id;
    push({
      id: `suggest:${stableKey(`unit|${u.hostId}|${u.name}`)}`,
      appId: owner,
      kind: 'component',
      component: { kind: 'unit', host: u.hostId, name: u.name },
      reason: `${u.name} runs from ${place.path}`,
    });
  }
  for (const s of rt.services) {
    if (claimedServices.has(s.id) || !s.composeDir || !s.composeProject) continue;
    const place = folderOf(s.hostId, s.composeDir);
    if (!place) continue;
    push({
      id: `suggest:${stableKey(`compose|${s.hostId}|${s.composeProject}`)}`,
      appId: byName(base(place.path))?.id ?? byName(s.composeProject)?.id,
      kind: 'component',
      component: { kind: 'compose', host: s.hostId, name: s.composeProject },
      reason: `${s.composeProject} runs from ${place.path}`,
    });
  }
  for (const app of input.inventory.applications) {
    const view = views.find((v) => v.id === app.id);
    const linked = (p: Place) =>
      view?.code.some(
        (c) =>
          (p.t3Key && c.t3?.key === p.t3Key) ||
          c.copies.some((copy) => copy.hostId === p.hostId && copy.path === p.path),
      );
    const names = namesOf(app);
    for (const p of all) {
      const candidates = [base(p.path), p.t3?.title, p.remote?.split('/').pop(), p.marker].filter((n): n is string =>
        Boolean(n),
      );
      if (!candidates.some((n) => names.has(norm(n))) || linked(p)) continue;
      const code: FleetCodeLink =
        p.t3Key && p.t3
          ? { role: 'source', kind: 't3-project', key: p.t3Key }
          : {
              role: p.rootCommit || p.remote ? 'source' : 'deploy',
              kind: 'directory',
              host: p.hostId ?? '',
              path: p.path,
              rootCommit: p.rootCommit,
              remote: p.remote,
              marker: p.marker,
            };
      if (code.kind === 'directory' && !code.host) continue;
      push({
        id: `suggest:${stableKey(`code|${app.id}|${code.kind === 't3-project' ? code.key : where(p.hostId, p.path)}`)}`,
        appId: app.id,
        kind: 'code',
        code,
        title: p.t3?.title ?? base(p.path),
        reason: p.t3
          ? `T3 Code project ${p.t3.title}`
          : `${p.rootCommit ? 'Repo' : 'Folder'} ${where(p.hostId, p.path)}`,
      });
    }
  }
  return [...out.values()];
}

/** In-memory `AppStateStore`, for tests and demo mode. */
export class MemoryAppState implements AppStateStore {
  private readonly links = new Map<string, LinkState>();
  private readonly log: AppEvent[] = [];
  linkState(app: string, link: string) {
    return this.links.get(`${app}\n${link}`);
  }
  setLinkState(app: string, link: string, state: LinkState) {
    this.links.set(`${app}\n${link}`, state);
  }
  events(app: string) {
    return this.log
      .filter((e) => e.appId === app)
      .slice(-20)
      .reverse();
  }
  addEvent(event: AppEvent) {
    this.log.push(event);
  }
}
