/**
 * Apps as a whole: a fleet application's code (folders and T3 Code checkouts), its deployments with components on
 * any number of hosts, and its endpoints. Resolves each code link against what agents and T3 Code report, follows it
 * when the code moves, matches units and containers to the app by folder and by name, and suggests links it can't be
 * sure of. The authored document stays in `inventory.db` revisions; what was observed (where each link was last
 * found, and move events) is kept beside it (see `AppStateStore`).
 */
import {
  type App,
  type AppCodeCopy,
  type AppCodeView,
  type AppComponentView,
  type AppDeploymentView,
  type AppEndpointView,
  type AppEvent,
  type AppSuggestionLink,
  type Finding,
  type FleetApplication,
  type FleetAppsState,
  type FleetAppView,
  type FleetCodeLink,
  type FleetComponent,
  type FleetInventory,
  type HostInventory,
  type HostUnit,
  type Monitor,
  parseUnitRef,
  type ServiceSummary,
  type T3Environment,
  type T3Project,
  type T3Server,
  type UnitRef,
  type UnversionedItem,
  type UnversionedState,
  unitRef,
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
  /** Drops the state of every link not listed (the app or link left the inventory). */
  pruneLinks?(keep: { app: string; link: string }[]): void;
  events(app: string): AppEvent[];
  addEvent(event: AppEvent): void;
}

export interface AppModelInput {
  inventory: FleetInventory;
  hosts: HostInventory[];
  services: ServiceSummary[];
  t3Projects: T3Project[];
  t3Environments: T3Environment[];
  /** Each T3 Code server's status: an environment only counts as fresh when its server's last read worked. */
  t3Servers?: Pick<T3Server, 'id' | 'readAt' | 'error'>[];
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
/** The key a place is merged by: host and path, or for a T3 environment with no known host, the environment. */
const placeKey = (hostId: string | undefined, path: string, environmentId?: string) =>
  hostId ? `${hostId}:${path}` : `?${environmentId ?? ''}:${path}`;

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
      byWhere.set(placeKey(host.hostId, l.path), {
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
    // Two environments with no known host must not merge just because their folders share a path.
    const at = placeKey(hostId, path, p.environmentId);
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

/** What the agent's walk never enters (apps/agent/src/inventory.ts), besides hidden folders. */
const skipDirs = new Set(['node_modules', 'vendor', 'target', 'dist', 'build', '__pycache__', 'venv', 'lost+found']);
/** How deep the agent walks below a root. */
const scanDepth = 2;

/**
 * True only when the host's agent would have found `path` had it been there: the host reported recently, its last
 * scan was complete (not truncated, nothing skipped), and `path` is at most two levels under a root, through no
 * hidden or skipped folder and not inside another location (the walk never enters one). Only then does absence count.
 */
const covered = (input: AppModelInput, hostId: string | undefined, path: string | undefined) => {
  const host = fresh(input, hostId);
  if (!host || !path || !host.locations || host.truncated) return false;
  if (host.skipped?.some((s) => s.source === 'locations')) return false;
  if (host.locations.some((l) => l.path !== path && under(path, l.path))) return false;
  return (host.roots ?? []).some((root) => {
    if (!under(path, root)) return false;
    const parts = path.slice(root.replace(/\/+$/, '').length).split('/').filter(Boolean);
    return parts.length <= scanDepth && parts.every((part) => !part.startsWith('.') && !skipDirs.has(part));
  });
};

/**
 * True when T3 Code's view of an environment (or, without one, of every environment) is current: read in full this
 * time, by a server whose last read worked.
 */
const t3Fresh = (input: AppModelInput, environmentId?: string) => {
  const envs = environmentId
    ? input.t3Environments.filter((e) => e.environmentId === environmentId)
    : input.t3Environments;
  return (
    envs.length > 0 &&
    envs.every((e) => {
      if (e.stale) return false;
      if (!input.t3Servers) return true;
      const server = input.t3Servers.find((s) => s.id === e.server);
      return Boolean(server?.readAt && !server.error);
    })
  );
};

/**
 * Finds a code link's copies, strongest identity first: T3 project key or id, root commit (and remote), marker, then
 * the path itself. A T3 checkout whose folder an agent covers but no longer sees doesn't count: the folder moved
 * without T3 Code knowing, and the root commit finds it. A root commit alone (no remote on one side) is shared by
 * forks and copies of a template, so it only counts with more evidence: the same host or folder name as last time, or
 * the marker. Clones it can't vouch for come back as `ambiguous`, for suggestions, never followed.
 */
function candidates(
  link: FleetCodeLink,
  state: LinkState,
  all: Place[],
  input: AppModelInput,
): { found: Place[]; ambiguous: Place[] } {
  const id = state.identity ?? {};
  const agentSees = (p: Place) =>
    !covered(input, p.hostId, p.path) ||
    input.hosts.some((h) => h.hostId === p.hostId && h.locations?.some((l) => l.path === p.path));
  let ambiguous: Place[] = [];
  const byHistory = () => {
    if (!id.rootCommit) return [];
    const same = all.filter((p) => p.rootCommit === id.rootCommit);
    const strong = same.filter((p) => id.remote && p.remote === id.remote);
    if (strong.length) return strong;
    const weak = same.filter((p) => !id.remote || !p.remote);
    const lastPath = state.path ?? (link.kind === 'directory' ? link.path : undefined);
    const lastHost = state.hostId ?? (link.kind === 'directory' ? link.host : undefined);
    const vouched = weak.filter(
      (p) =>
        p.hostId === lastHost ||
        (lastPath !== undefined && base(p.path) === base(lastPath)) ||
        (id.marker !== undefined && p.marker === id.marker),
    );
    ambiguous = weak.filter((p) => !vouched.includes(p));
    return vouched;
  };
  const tiers: (() => Place[])[] = [
    () =>
      link.kind === 't3-project' && link.key && !(link.environmentId && link.projectId)
        ? all.filter((p) => p.t3Key === link.key && agentSees(p))
        : [],
    () => {
      const t3 = link.kind === 't3-project' && link.environmentId && link.projectId ? link : id.t3;
      if (!t3?.environmentId || !t3.projectId) return [];
      return all.filter(
        (p) => p.t3?.environmentId === t3.environmentId && p.t3?.projectId === t3.projectId && agentSees(p),
      );
    },
    byHistory,
    () => (id.marker ? all.filter((p) => p.marker === id.marker) : []),
    () => (link.kind === 'directory' ? all.filter((p) => p.hostId === link.host && p.path === link.path) : []),
  ];
  for (const tier of tiers) {
    const found = tier();
    if (found.length) return { found, ambiguous: ambiguous.filter((p) => !found.includes(p)) };
  }
  return { found: [], ambiguous };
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
  ambiguousOut: Place[] = [],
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
  const { found, ambiguous } = candidates(link, state, all, input);
  ambiguousOut.push(...ambiguous);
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
    // Absence only counts when it is confirmed now, by a complete scan that would have found the code, or by a
    // current T3 Code read of its environment. Otherwise the clock restarts: an offline host never ages a link.
    const t3Env = link.kind === 't3-project' ? (link.environmentId ?? state.identity?.t3?.environmentId) : undefined;
    const watched =
      !ambiguous.length &&
      (link.kind === 't3-project' && !before.hostId
        ? t3Fresh(input, t3Env)
        : covered(input, last.hostId, last.path) && (link.kind !== 't3-project' || t3Fresh(input, t3Env)));
    if (watched && (state.identity?.rootCommit || state.identity?.marker || state.identity?.t3 || before.hostId)) {
      state.goneSince = before.goneSince ?? input.now;
      if (!before.goneSince) event('missing', `${link.role} not found at ${where(last.hostId, last.path)}`);
    } else state.goneSince = undefined;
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

/** `Site Builder`, `site_builder` → `site-builder`: words joined by one separator, for boundary matches. */
const words = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/**
 * Which app a unit, container or Compose project name belongs to by name. A name matches an app's id, name or alias
 * in full (`site-builder.service`) or as its leading words at a separator (`site-builder-worker.timer`), never part
 * of a word (`site` is not `site-builder`). The longest matching name wins; a tie between two apps is ambiguous.
 * `prefix` false allows only full matches (containers, whose names carry suffixes like `-db-1`).
 */
export function nameOwner(
  applications: FleetApplication[],
  name: string,
  prefix = true,
): { appId?: string; ambiguous?: string[] } {
  const stem = words(name.replace(/\.(service|timer)$/, ''));
  const exact = norm(name.replace(/\.(service|timer)$/, ''));
  let best = 0;
  let owners = new Set<string>();
  for (const app of applications) {
    for (const alias of [app.id, app.name, ...(app.aliases ?? [])]) {
      const w = words(alias);
      if (w.length < 3) continue;
      const hit = norm(alias) === exact || stem === w || (prefix && stem.startsWith(`${w}-`));
      if (!hit) continue;
      if (w.length > best) {
        best = w.length;
        owners = new Set([app.id]);
      } else if (w.length === best) owners.add(app.id);
      break;
    }
  }
  if (owners.size > 1) return { ambiguous: [...owners].sort() };
  return { appId: [...owners][0] };
}

/** Whether `app.exclude` names this unit, container or Compose project: it never joins the app by inference. */
const excludes = (app: FleetApplication, ...names: (string | undefined)[]) =>
  names.some((n) => n && (app.exclude ?? []).some((x) => x === n || x === n.replace(/\.(service|timer)$/, '')));

/** The names `exclude` may give a unit: its name, and for a user unit `user/<name>` and `user/<user>/<name>`. */
const unitAliases = (u: Pick<HostUnit, 'name' | 'scope' | 'user'>) =>
  u.scope === 'user' ? [u.name, `user/${u.name}`, unitRef(u)] : [u.name];

/**
 * The unit an authored name means on a host. A user unit (`user:`, `user/…`) matches only a user unit, of that user
 * when one is named. A plain name is the system unit, else any user's unit of that name.
 */
function findUnit(units: Runtime['units'], hostId: string, ref: UnitRef) {
  const names = unitNames(ref.name);
  const here = units.filter((u) => u.hostId === hostId && names.includes(u.name));
  if (ref.scope === 'user') return here.find((u) => u.scope === 'user' && (!ref.user || u.user === ref.user));
  return here.find((u) => u.scope === 'system') ?? here.find((u) => u.scope === 'user');
}

/**
 * True when the host's agent would have reported the unit: it reports units, and for a user unit it read that user's
 * (or, for any user's, someone's) units in full. Older agents never say whose units they read: user units stay
 * unknown there.
 */
function unitsScanned(host: HostInventory | undefined, ref: UnitRef) {
  if (!host?.units) return false;
  if (ref.scope !== 'user') return true;
  if (host.truncated) return false;
  return ref.user ? Boolean(host.unitUsers?.includes(ref.user)) : Boolean(host.unitUsers?.length);
}

/** How a suggestion names a unit: a user unit with its user, or `user/<name>` when the agent didn't say whose. */
const unitComponent = (u: Runtime['units'][number]): FleetComponent =>
  u.scope === 'user'
    ? u.user
      ? { kind: 'unit', host: u.hostId, name: u.name, user: u.user }
      : { kind: 'unit', host: u.hostId, name: `user/${u.name}` }
    : { kind: 'unit', host: u.hostId, name: u.name };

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
    const ref = parseUnitRef(c.name, c.user);
    const unit = findUnit(rt.units, c.host, ref);
    view.name = unit?.name ?? ref.name;
    view.scope = unit?.scope ?? ref.scope;
    view.user = unit ? unit.user : ref.user;
    view.state = unit?.state ?? (unitsScanned(reported, ref) ? 'missing' : undefined);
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

const componentId = (c: Pick<AppComponentView, 'kind' | 'hostId' | 'name' | 'path' | 'scope' | 'user'>) =>
  `${c.kind}|${c.hostId}|${c.scope ?? ''}|${c.user ?? ''}|${c.name ?? ''}|${c.path ?? ''}`;

/** A unit's key on its host, as claimed and as `unattributed` lists it. */
const unitKey = (hostId: string, u: { name: string; scope?: 'system' | 'user'; user?: string }) =>
  `${hostId}|${unitRef(u)}`;

/**
 * Units and containers that belong to the app without being written in it: running from one of its code folders
 * (or deploy and data folders), or named after it. Plus the legacy single-host `project` and `services` (containers
 * and units). What the app excludes is left out first; a name several apps answer to equally joins none of them
 * (see `nameOwner`).
 */
function matched(
  app: FleetApplication,
  folders: { hostId: string; path: string }[],
  rt: Runtime,
  input: AppModelInput,
): AppComponentView[] {
  const applications = input.inventory.applications;
  const out: AppComponentView[] = [];
  // The legacy `services` list names units too, as components do (`user/<user>/<unit>`, `user/<unit>`, plain), on
  // the app's host. A user unit always shows (missing, or unknown, when absent); a plain name only when a unit has it,
  // since it may as well name a container.
  for (const name of app.services) {
    const ref = parseUnitRef(name);
    if (ref.scope !== 'user' && !findUnit(rt.units, app.host, ref)) continue;
    out.push(componentView({ kind: 'unit', host: app.host, name }, rt, input, 'authored'));
  }
  for (const u of rt.units) {
    if (excludes(app, ...unitAliases(u))) continue;
    const byPath = folders.some(
      (f) => f.hostId === u.hostId && (under(u.workingDirectory, f.path) || under(u.exec, f.path)),
    );
    if (byPath || nameOwner(applications, u.name).appId === app.id)
      out.push({
        kind: 'unit',
        hostId: u.hostId,
        name: u.name,
        scope: u.scope,
        user: u.user,
        state: u.state,
        match: byPath ? 'path' : 'name',
      });
  }
  const projects = new Map<string, ServiceSummary[]>();
  for (const s of rt.services) {
    const legacy =
      s.hostId === app.host && (app.services.includes(s.name) || (app.project && app.project === s.composeProject));
    // Authored service lists stand; exclusions cut everything else, inferred or by project.
    if (!app.services.includes(s.name) && excludes(app, s.name, s.composeProject)) continue;
    const byPath = folders.some((f) => f.hostId === s.hostId && under(s.composeDir, f.path));
    const byName = nameOwner(applications, s.composeProject ?? s.name, false).appId === app.id;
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
  const ambiguous: { appId: string; place: Place }[] = [];
  const views: FleetAppView[] = input.inventory.applications.map((app) => {
    const code = (app.code ?? []).map((link, i) => {
      const unsure: Place[] = [];
      const view = resolveCode(app, link, i, all, input, store, unsure);
      for (const place of unsure) ambiguous.push({ appId: app.id, place });
      return view;
    });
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
    for (const c of matched(app, folders, rt, input)) {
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
          if (c.kind === 'unit' && c.name) claimedUnits.add(unitKey(c.hostId, { ...c, name: c.name }));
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
  store.pruneLinks?.(
    input.inventory.applications.flatMap((app) =>
      (app.code ?? []).map((link) => ({ app: app.id, link: linkKey(link) })),
    ),
  );
  const unversioned = findUnversioned(input, views);
  if (unversioned.items.length) findings.push(unversionedFinding(unversioned.items));
  return {
    apps: views,
    unversioned,
    suggestions: suggest(input, all, rt, views, claimedUnits, claimedServices, claimedFolders, ambiguous),
    unattributed: input.hosts.map((h) => ({
      hostId: h.hostId,
      units: (h.units ?? []).filter((u) => !claimedUnits.has(unitKey(h.hostId, u))).map((u) => unitRef(u)),
      services: input.services.filter((s) => s.hostId === h.hostId && !claimedServices.has(s.id)).map((s) => s.id),
    })),
    findings,
  };
}

/* ---------------------------------------------------------- not in git */

/** True when T3 Code knows no repo for a checkout: its key is `environmentId:workspaceRoot`, not a remote's. */
const repoless = (p: T3Project) => !p.repository?.canonicalKey;

/**
 * Projects that aren't safely in git: T3 Code projects and app source code whose folder isn't a git repo
 * (`not-git`) or is one with no remote (`no-remote`). What an agent reports at the folder decides; a T3 checkout
 * with no repo, at a folder a complete agent scan covers and didn't find as a repo, isn't one either. A folder no scan
 * covers is `unknown`. Deploy and data folders and marker-only folders are never listed: they are not meant to be
 * repos. The Fleet map's `unversionedIgnore` moves an item to `ignored`.
 */
export function findUnversioned(input: AppModelInput, views: FleetAppView[]): UnversionedState {
  const byPlace = new Map<string, UnversionedItem>();
  const envOf = new Map(input.t3Environments.map((e) => [e.environmentId, e]));
  const readAt = (server: string) => input.t3Servers?.find((s) => s.id === server)?.readAt;
  const location = (hostId: string, path: string) => {
    const host = input.hosts.find((h) => h.hostId === hostId);
    return { host, found: host?.locations?.find((l) => l.path === path) };
  };
  /** What the sources say about one folder; undefined when it is a repo with a remote, or nothing says otherwise. */
  const judge = (
    hostId: string | undefined,
    path: string,
    t3: T3Project | undefined,
  ): Pick<UnversionedItem, 'reason' | 'lastSeen'> | undefined => {
    if (hostId) {
      const { host, found } = location(hostId, path);
      if (found) {
        if (!found.git) return { reason: 'not-git', lastSeen: host?.seen };
        return found.remote ? undefined : { reason: 'no-remote', lastSeen: host?.seen };
      }
      if (t3 && !repoless(t3)) return;
      if (covered(input, hostId, path)) return t3 ? { reason: 'not-git', lastSeen: host?.seen } : undefined;
    } else if (t3 && !repoless(t3)) return;
    return { reason: 'unknown', lastSeen: t3 ? readAt(t3.server) : undefined };
  };
  const add = (item: UnversionedItem) => {
    const key = placeKey(item.hostId, item.path, item.environmentId);
    const seen = byPlace.get(key);
    byPlace.set(key, {
      ...seen,
      ...item,
      t3: item.t3 ?? seen?.t3,
      appId: seen?.appId ?? item.appId,
      reason: seen && seen.reason !== 'unknown' ? seen.reason : item.reason,
      lastSeen: seen?.lastSeen ?? item.lastSeen,
    });
  };
  const t3At = (hostId: string | undefined, path: string, environmentId?: string) =>
    input.t3Projects.find(
      (p) =>
        !p.archived &&
        p.workspaceRoot.replace(/(.)\/+$/, '$1') === path &&
        (hostId ? envOf.get(p.environmentId)?.hostId === hostId : p.environmentId === environmentId),
    );
  for (const p of input.t3Projects) {
    if (p.archived) continue;
    const hostId = envOf.get(p.environmentId)?.hostId;
    const path = p.workspaceRoot.replace(/(.)\/+$/, '$1');
    const verdict = judge(hostId, path, p);
    if (!verdict) continue;
    add({
      hostId,
      environmentId: hostId ? undefined : p.environmentId,
      path,
      t3: { title: p.title, link: p.link, checkoutLink: p.checkoutLink },
      ...verdict,
    });
  }
  for (const view of views) {
    const app = input.inventory.applications.find((a) => a.id === view.id);
    for (const code of view.code) {
      if (code.role !== 'source') continue;
      const copy = code.copies.find((c) => c.primary) ?? code.copies[0];
      const link = app?.code?.[code.index];
      if (!copy) {
        // Not found anywhere: only a folder link names a place to report as unknown.
        if (link?.kind === 'directory' && !covered(input, link.host, link.path))
          add({ hostId: link.host, path: link.path, appId: view.id, reason: 'unknown' });
        continue;
      }
      const t3 =
        copy.t3 &&
        input.t3Projects.find((p) => p.environmentId === copy.t3?.environmentId && p.projectId === copy.t3?.projectId);
      const verdict = judge(copy.hostId, copy.path, t3 ?? t3At(copy.hostId, copy.path));
      if (!verdict) continue;
      add({
        hostId: copy.hostId,
        environmentId: copy.hostId ? undefined : copy.t3?.environmentId,
        path: copy.path,
        appId: view.id,
        t3: t3 && { title: t3.title, link: t3.link, checkoutLink: t3.checkoutLink },
        ...verdict,
      });
    }
  }
  const ignores = input.inventory.unversionedIgnore ?? [];
  const order = (a: UnversionedItem, b: UnversionedItem) =>
    `${a.hostId ?? a.environmentId}\n${a.path}`.localeCompare(`${b.hostId ?? b.environmentId}\n${b.path}`);
  const out: UnversionedState = { items: [], unknown: [], ignored: [] };
  for (const item of [...byPlace.values()].sort(order)) {
    const ignore = ignores.find((i) => i.host === (item.hostId ?? item.environmentId) && i.path === item.path);
    if (ignore) out.ignored.push({ ...item, note: ignore.note });
    else if (item.reason === 'unknown') out.unknown.push(item);
    else out.items.push(item);
  }
  return out;
}

/** One finding for all of them, linking to the list: not one per folder. */
export function unversionedFinding(items: UnversionedItem[]): Finding {
  const n = items.length;
  return {
    id: 'code:unversioned',
    severity: 'info',
    title: n === 1 ? "1 project isn't in git or has no remote" : `${n} projects aren't in git or have no remote`,
    source: 'rule',
    basedOn: [
      ...items.slice(0, 3).map((i) => `${i.hostId ?? i.environmentId ?? '?'}:${i.path} (${i.reason})`),
      ...(n > 3 ? [`and ${n - 3} more`] : []),
    ],
    link: { page: 'unversioned' },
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
  ambiguous: { appId: string; place: Place }[] = [],
): AppSuggestionLink[] {
  const ignored = new Set(input.inventory.ignored ?? []);
  const out = new Map<string, AppSuggestionLink>();
  const push = (s: AppSuggestionLink) => {
    if (!ignored.has(s.id) && !out.has(s.id) && out.size < maxSuggestions) out.set(s.id, s);
  };
  const byName = (name: string | undefined) => {
    if (!name) return;
    const owner = nameOwner(input.inventory.applications, name, false).appId;
    return input.inventory.applications.find((a) => a.id === owner);
  };
  // A unit several apps answer to by name joins none: suggest it, for the owner to place.
  for (const u of rt.units) {
    if (claimedUnits.has(unitKey(u.hostId, u))) continue;
    const tie = nameOwner(input.inventory.applications, u.name).ambiguous;
    if (tie)
      push({
        id: `suggest:${stableKey(`unit|${u.hostId}|${unitRef(u)}`)}`,
        kind: 'component',
        component: unitComponent(u),
        reason: `${u.name} matches ${tie.join(', ')}`,
      });
  }
  // Clones that share a link's history but that nothing else vouches for: offered, never followed.
  for (const { appId, place } of ambiguous) {
    if (!place.hostId) continue;
    push({
      id: `suggest:${stableKey(`code|${appId}|${where(place.hostId, place.path)}`)}`,
      appId,
      kind: 'code',
      code: {
        role: 'source',
        kind: 'directory',
        host: place.hostId,
        path: place.path,
        rootCommit: place.rootCommit,
        remote: place.remote,
        marker: place.marker,
      },
      title: base(place.path),
      reason: `Same history as this app's code, at ${where(place.hostId, place.path)}`,
    });
  }
  const folderOf = (hostId: string, path: string | undefined) =>
    path ? all.find((p) => p.hostId === hostId && under(path, p.path)) : undefined;
  for (const u of rt.units) {
    if (claimedUnits.has(unitKey(u.hostId, u))) continue;
    const place = folderOf(u.hostId, u.workingDirectory) ?? folderOf(u.hostId, u.exec);
    if (!place) continue;
    const owner =
      claimedFolders.find((f) => f.hostId === u.hostId && under(place.path, f.path))?.appId ??
      byName(base(place.path))?.id ??
      byName(place.remote?.split('/').pop())?.id;
    push({
      id: `suggest:${stableKey(`unit|${u.hostId}|${unitRef(u)}`)}`,
      appId: owner,
      kind: 'component',
      component: unitComponent(u),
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
  pruneLinks(keep: { app: string; link: string }[]) {
    const wanted = new Set(keep.map((k) => `${k.app}\n${k.link}`));
    for (const key of this.links.keys()) if (!wanted.has(key)) this.links.delete(key);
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
