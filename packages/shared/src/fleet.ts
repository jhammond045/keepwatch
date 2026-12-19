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

export interface FleetApplication {
  id: string;
  name: string;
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
}

/** A named connection that isn't a device's primary uplink (a backup link, a VPN). */
export interface FleetLink {
  id: string;
  from: string;
  to: string;
  label: string;
  planned?: boolean;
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
  locations?: HostLocation[];
  truncated?: boolean;
  skipped?: { source: 'units' | 'locations' | 'git'; reason: string }[];
  /**
   * Folders to add to the agent's `inventory.locations.roots`: where T3 Code projects on this host live outside
   * the current roots. Only with the `t3code` connector.
   */
  suggestedRoots?: string[];
}
