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
  devices: FleetDevice[];
  applications: FleetApplication[];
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
