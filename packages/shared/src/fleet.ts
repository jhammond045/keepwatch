/**
 * Fleet map inventory: places, wiring and application groups that no collector can see. Kept in `inventory.db`
 * as numbered revisions. Device IDs match Keepwatch host IDs, so reported hosts join their inventory entry.
 */

export type FleetDeviceKind = 'host' | 'switch' | 'router' | 'storage' | 'cloud' | 'device';

/** What a plan may change on a device that exists today. Unset fields keep their current value. */
export interface FleetDevicePlan {
  name?: string;
  location?: string[];
  via?: string;
  medium?: string;
  note?: string;
}

export interface FleetDevice {
  id: string;
  name?: string;
  /** From broad to specific, e.g. ["Home", "Upstairs", "Office"]. Empty means unplaced. */
  location: string[];
  kind: FleetDeviceKind;
  plan?: FleetDevicePlan;
  /** Other IDs that name this same device, such as a second collector's host ID. */
  sources?: string[];
  owner?: string;
  icon?: string;
  /** Display order inside a room. */
  pinned?: { x: number; y: number };
  /** The one primary upstream device, and the link label ("Ethernet"). */
  via?: string;
  medium?: string;
  /** Only exists in the Planned view. */
  planned?: boolean;
  note?: string;
}

/**
 * A runtime piece of an app on one host. `name` names a Compose project, unit or container; `path` a folder. A unit
 * is a system unit unless it is a user unit: `user` names whose (`user: dev`), or the name says `user/<unit>` (any
 * user's) or `user/<user>/<unit>`, as `services` and runbooks write them.
 */
export interface FleetComponent {
  kind: 'compose' | 'unit' | 'container' | 'deploy' | 'data';
  host: string;
  name?: string;
  path?: string;
  /** A unit only: the user whose service manager runs it. */
  user?: string;
}

/** A unit as an app names it: its unit name, and whether it must be a user unit (and whose). */
export interface UnitRef {
  name: string;
  /** `user`: only a user unit matches. Unset: a system unit, else any user's unit of that name. */
  scope?: 'user';
  user?: string;
}

/** A local login name, as the agent, components and `actions.ssh` accept it (useradd's default rule). */
export const UNIT_USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const UNIT_REF = new RegExp(`^user/(?:(${UNIT_USER.source.slice(1, -1)})/)?([^/]+)$`);

/**
 * How every place that names a unit reads it (components, `exclude`, an app's `services`, the SSH restart runbook):
 * `user/<unit>` (a user unit), `user/<user>/<unit>` (that user's), or a plain name. Unit names never hold a `/`; a
 * user name that isn't a plain login name leaves the whole text a plain name, which matches no unit. `user` is a
 * component's `user` field.
 */
export function parseUnitRef(name: string, user?: string): UnitRef {
  const match = UNIT_REF.exec(name);
  if (match) return { name: match[2] as string, scope: 'user', user: user ?? match[1] };
  return user ? { name, scope: 'user', user } : { name };
}

/** A unit's one-line id on its host: `name` for a system unit, `user/<user>/<name>` (or `user/<name>`) for a user's. */
export const unitRef = (unit: { name: string; scope?: 'system' | 'user'; user?: string }) =>
  unit.scope === 'user' ? `user/${unit.user ? `${unit.user}/` : ''}${unit.name}` : unit.name;

/** Where an app answers: a URL, or a port on a host, on one network. */
export interface FleetEndpoint {
  url?: string;
  host?: string;
  port?: number;
  network: 'public' | 'tailnet' | 'lan';
  /** The launcher app or uptime monitor that checks it (its id). */
  monitor?: string;
  /** The reverse-proxy route that serves it, e.g. its virtual host. */
  proxy?: string;
}

/** One running copy of an app: `prod`, `staging`, `dev`. Its components may sit on any number of hosts. */
export interface FleetDeployment {
  name: string;
  components: FleetComponent[];
  endpoints: FleetEndpoint[];
}

/**
 * Where an app's code lives. A T3 Code project by its logical key (all checkouts) or by environment and project id
 * (one checkout), or a folder on a host. The identity fields let Keepwatch follow a folder when it moves; they are
 * filled in when the link is first resolved or accepted from a suggestion.
 */
export type FleetCodeLink = { role: 'source' | 'deploy' | 'data' } & (
  | { kind: 't3-project'; key?: string; environmentId?: string; projectId?: string }
  | { kind: 'directory'; host: string; path: string; rootCommit?: string; remote?: string; marker?: string }
);

export interface FleetApplication {
  id: string;
  name: string;
  /** Other names people and agents use for it, matched by search and suggestions. */
  aliases?: string[];
  description?: string;
  /** Where it runs when it has no deployments, and where single-host services are matched. */
  host: string;
  /** Follow this Compose project on the host; `exclude` lists exceptions and `services` adds others. */
  project?: string;
  exclude?: string[];
  /** The Keepwatch app this group belongs to, when the name alone doesn't match. */
  appId?: string;
  /** Planned migration target. `host` stays the current host until the move is applied. */
  moveTo?: string;
  services: string[];
  dependsOn: string[];
  /** Shown in the Development view. */
  development?: boolean;
  planned?: boolean;
  url?: string;
  note?: string;
  deployments?: FleetDeployment[];
  code?: FleetCodeLink[];
}

/** A named connection that isn't a device's primary uplink (a backup link, a VPN). */
export interface FleetLink {
  id: string;
  from: string;
  to: string;
  label: string;
  planned?: boolean;
}

/** A folder the owner keeps out of version control on purpose: never listed as "Not in git". */
export interface FleetUnversionedIgnore {
  /** The Keepwatch host id (or, for a T3 Code environment no host matches, its environment id). */
  host: string;
  path: string;
  note?: string;
}

/** The editable document: what import, export and every saved revision hold. */
export interface FleetInventory {
  /** Display names for services, by service ID. */
  serviceNames?: Record<string, string>;
  /** Locations that exist without any device in them yet. */
  locations?: string[][];
  links?: FleetLink[];
  /** Observation IDs dismissed from the inbox. */
  ignored?: string[];
  devices: FleetDevice[];
  applications: FleetApplication[];
  /** Folders that are meant to be outside git (see `GET /api/code/unversioned`). */
  unversionedIgnore?: FleetUnversionedIgnore[];
}

/**
 * Something a discovery source saw on the network: an interface, a tailnet node, a LAN client. IDs are stable and
 * scoped to the source; addresses are never identity keys. A device claims one by listing its ID in `sources`.
 */
export interface FleetObservation {
  id: string;
  /** Who saw it, e.g. "interface", "tailscale", "mdns". */
  source: string;
  name?: string;
  ip?: string;
  mac?: string;
  medium?: string;
  model?: string;
  /** The device it connects through, when the source knows. */
  via?: string;
  kind?: FleetDeviceKind;
  /** Epoch ms of the last sighting. */
  seen: number;
  /** Epoch ms after which `via` no longer holds (a Wi-Fi client roams). */
  expires?: number;
  /** Details from the Wyze inventory file, joined by MAC. */
  wyze?: FleetWyzeDetails;
}

export interface FleetWyzeDetails {
  name?: string;
  model?: string;
  product?: string;
  firmware?: string;
  groups?: string[];
  status?: 'online' | 'offline';
  /** Epoch ms of the Wyze export. */
  seen: number;
}

/** A running development workload from the development feed, e.g. a preview build. */
export interface FleetWorkload {
  id: string;
  /** Keepwatch host ID. */
  host: string;
  name: string;
  state: string;
}

export interface InventoryRevision {
  revision: number;
  /** ISO 8601. */
  at: string;
  author: string;
  message: string;
}

/** `GET /api/inventory`: the latest revision plus what the editor needs around it. */
export interface InventoryState extends FleetInventory {
  /** 0 before the first save. A save must name the revision it started from. */
  revision: number;
  history: InventoryRevision[];
  /** Short, safe notes, e.g. an unreadable seed file. */
  warnings: string[];
  editable: boolean;
  /** Everything discovery saw in the last 90 days, claimed or not. */
  observations: FleetObservation[];
  /** From the development feed; empty when it is off, stale or invalid. */
  workloads: FleetWorkload[];
  /** Services and apps from the discovery feed, shown on the map beside the collectors' own. */
  discoveredServices?: import('./types').ServiceSummary[];
  discoveredApps?: import('./types').App[];
}

/** An assistant's proposed inventory, waiting for the owner in Fleet map → History. */
export interface InventoryProposal {
  id: string;
  /** The MCP client (token label) that proposed it. */
  client: string;
  /** ISO 8601. */
  at: string;
  message: string;
  /** The revision it was made from. It can only be approved while that is still the latest. */
  revision: number;
  inventory: FleetInventory;
}

/** A systemd service or timer a keepwatch-agent reported (`inventory.units`). Never its command line or env. */
export interface HostUnit {
  name: string;
  scope: 'system' | 'user';
  /** For a user unit: whose service manager runs it. Older agents leave it out. */
  user?: string;
  /** systemd ActiveState: active, inactive, failed... */
  state: string;
  sub?: string;
  /** systemd UnitFileState: enabled, disabled, static... */
  enabled?: string;
  workingDirectory?: string;
  /** The program path of the first ExecStart, without arguments. */
  exec?: string;
  /** For a timer: the unit it starts. */
  triggers?: string;
}

/** A git repo or `.keepwatch-app` folder a keepwatch-agent found under one of its scan roots. */
export interface HostLocation {
  path: string;
  /** The scan root it was found under. */
  root: string;
  git: boolean;
  /** The app id in the folder's `.keepwatch-app`. */
  marker?: string;
  /** The repo's oldest root commit: the same in every clone and copy. */
  rootCommit?: string;
  /** Canonical remote, `host/owner/name`. */
  remote?: string;
  branch?: string;
  /** ISO 8601. */
  lastCommit?: string;
  /** Null when not checked. */
  dirty?: boolean | null;
}

/** `GET /api/hosts/:id/inventory`: a host's latest agent inventory. */
export interface HostInventory {
  hostId: string;
  /** ISO 8601: when the agent scanned, when Keepwatch took it, and when it last confirmed it unchanged. */
  at: string;
  receivedAt: string;
  seen: string;
  hash: string;
  roots?: string[];
  units?: HostUnit[];
  /**
   * Users whose user units the agent read in full (`inventory.user_units`, or a user agent's own). Only their units
   * can be missing; anyone else's are unknown. Older agents leave it out.
   */
  unitUsers?: string[];
  locations?: HostLocation[];
  truncated?: boolean;
  skipped?: { source: 'units' | 'locations' | 'git'; reason: string }[];
  /**
   * Folders to add to the agent's `inventory.locations.roots`: where T3 Code projects on this host live outside
   * the current roots. Only with the `t3code` connector.
   */
  suggestedRoots?: string[];
}

/** One place an app's code was found: a folder an agent reported, or a T3 Code checkout, or both. */
export interface AppCodeCopy {
  hostId?: string;
  path: string;
  /** The copy the link follows when there are several. */
  primary?: boolean;
  branch?: string;
  lastCommit?: string;
  dirty?: boolean | null;
  rootCommit?: string;
  remote?: string;
  marker?: string;
  /** The T3 Code checkout at this folder, if any. */
  t3?: { environmentId: string; projectId: string; title: string; checkoutLink: string };
}

export interface AppCodeView {
  /** Position in the application's `code` list. */
  index: number;
  role: 'source' | 'deploy' | 'data';
  kind: 't3-project' | 'directory';
  /**
   * `ok`: found where expected. `moved`: followed to a new folder or host. `copies`: found in several places.
   * `missing`: gone everywhere for over an hour. `unknown`: no agent or T3 Code read covers it.
   */
  state: 'ok' | 'moved' | 'copies' | 'missing' | 'unknown';
  /** What the owner wrote: folder and host, or the T3 Code key. */
  label: string;
  copies: AppCodeCopy[];
  /** The T3 Code logical project, when there is one. */
  t3?: { key: string; title: string; link: string };
  /** The last move, for 24 h. */
  moved?: { from: string; to: string; at: string };
  /** ISO 8601: since when it is gone. */
  goneSince?: string;
}

export interface AppComponentView {
  kind: FleetComponent['kind'];
  hostId: string;
  name?: string;
  path?: string;
  /** A unit: `user` for a user unit, with whose when known. Unset: a system unit (or not found). */
  scope?: 'system' | 'user';
  user?: string;
  /** Running, active, failed, missing... `missing`: an agent reports the host and doesn't see it. */
  state?: string;
  /** How it was found: written in the app, or matched by folder or name. */
  match: 'authored' | 'path' | 'name';
  /** Service ids (Services page) it matched. */
  services?: string[];
}

export interface AppEndpointView extends FleetEndpoint {
  /** The monitor's or launcher app's status. */
  status?: import('./types').Status;
  monitorName?: string;
}

export interface AppDeploymentView {
  name: string;
  hosts: { hostId: string; components: AppComponentView[] }[];
  endpoints: AppEndpointView[];
}

export interface AppEvent {
  at: string;
  appId: string;
  kind: 'moved' | 'missing' | 'found';
  /** Short text: "source moved from devbox:/src/a to devbox:/src/b". */
  text: string;
}

/** `GET /api/fleet/apps`: a fleet application with its code, deployments and monitors resolved. */
export interface FleetAppView {
  id: string;
  name: string;
  aliases: string[];
  description?: string;
  code: AppCodeView[];
  deployments: AppDeploymentView[];
  /** The launcher app linked to it (by `appId`, id or name), with its URLs and status. */
  appId?: string;
  status?: import('./types').Status;
  events: AppEvent[];
}

/**
 * A link Keepwatch thinks belongs to an app: a unit or container under a code folder, or a T3 Code project or repo
 * whose name matches an app or alias. Accepting it adds it to the inventory; ignoring it lists its id in `ignored`.
 */
export type AppSuggestionLink = {
  /** Stable: `suggest:<hash>`. */
  id: string;
  /** The app it would join; unset for "new app". */
  appId?: string;
  reason: string;
} & ({ kind: 'component'; component: FleetComponent } | { kind: 'code'; code: FleetCodeLink; title: string });

/**
 * Why a project is listed as not in version control. `not-git`: the folder isn't a git repo. `no-remote`: a repo with
 * no remote, so nothing outside the host has it. `unknown`: no agent scan covers the folder, so Keepwatch can't tell.
 */
export type UnversionedReason = 'not-git' | 'no-remote' | 'unknown';

/** A project (a T3 Code project or an app's source code) that isn't safely in git. */
export interface UnversionedItem {
  hostId?: string;
  /** The T3 Code environment, when no Keepwatch host matches it. */
  environmentId?: string;
  path: string;
  reason: UnversionedReason;
  t3?: { title: string; link: string; checkoutLink: string };
  /** The Fleet map app whose source code it is. */
  appId?: string;
  /** ISO 8601: when the agent scan (or T3 Code read) that says so last saw it. */
  lastSeen?: string;
  /** Ignored items: the owner's note. */
  note?: string;
}

/** `GET /api/code/unversioned`. */
export interface UnversionedState {
  /** `not-git` and `no-remote`, by host and path. */
  items: UnversionedItem[];
  /** Projects no agent scan covers: Keepwatch can't tell whether they are in git. */
  unknown: UnversionedItem[];
  /** Items the Fleet map's `unversionedIgnore` lists, with its note. */
  ignored: UnversionedItem[];
}

export interface FleetAppsState {
  apps: FleetAppView[];
  suggestions: AppSuggestionLink[];
  /** Units (as `unitRef` writes them) and containers on hosts with an agent that no app claims, by host. */
  unattributed: { hostId: string; units: string[]; services: string[] }[];
  /** `fleet.editor_url`: opens a folder in an editor, with `{host}` and `{path}`. Unset: the web app's default. */
  editorUrl?: string;
  /** Projects that aren't in git or have no remote. */
  unversioned: UnversionedState;
}

/** Every word an app can be found by: names, aliases, units and containers, folders, T3 Code titles, endpoints. */
export function appWords(app: FleetAppView): string[] {
  return [
    app.id,
    app.name,
    ...app.aliases,
    app.description ?? '',
    ...app.code.flatMap((c) => [c.label, c.t3?.title ?? '', ...c.copies.flatMap((p) => [p.path, p.t3?.title ?? ''])]),
    ...app.deployments.flatMap((d) => [
      d.name,
      ...d.hosts.flatMap((h) => [h.hostId, ...h.components.flatMap((c) => [c.name ?? '', c.path ?? ''])]),
      ...d.endpoints.map((e) => e.url ?? `${e.host}:${e.port}`),
    ]),
  ].filter(Boolean);
}
