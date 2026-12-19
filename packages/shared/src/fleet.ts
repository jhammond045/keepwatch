export interface FleetDevice {
  id: string;
  name?: string;
  location: string[];
  kind: 'host' | 'switch' | 'router' | 'storage' | 'cloud' | 'device';
  plan?: { location?: string[]; via?: string; medium?: string; note?: string; name?: string };
  sources?: string[];
  owner?: string;
  icon?: string;
  pinned?: { x: number; y: number };
  via?: string;
  medium?: string;
  planned?: boolean;
  note?: string;
}
export interface FleetApplication {
  id: string;
  name: string;
  host: string;
  project?: string;
  exclude?: string[];
  appId?: string;
  moveTo?: string;
  services: string[];
  dependsOn: string[];
  development?: boolean;
  planned?: boolean;
  url?: string;
  note?: string;
}
export interface FleetInventory {
  serviceNames?: Record<string, string>;
  locations?: string[][];
  links?: FleetLink[];
  ignored?: string[];
  devices: FleetDevice[];
  applications: FleetApplication[];
}
export interface FleetSnapshot extends FleetInventory {
  workloads: { id: string; host: string; name: string; state: string }[];
  updated?: string;
  warnings: string[];
}

/** Observed endpoints have stable, source-scoped IDs. Addresses are never identity keys. */
export interface FleetObservation {
  id: string;
  source: string;
  expires?: number;
  wyze?: {
    name?: string;
    model?: string;
    product?: string;
    firmware?: string;
    groups?: string[];
    status?: 'online' | 'offline';
    seen: number;
  };
  name?: string;
  ip?: string;
  mac?: string;
  medium?: string;
  model?: string;
  via?: string;
  kind?: FleetDevice['kind'];
  seen: number;
}
export interface FleetLink {
  id: string;
  from: string;
  to: string;
  label: string;
  planned?: boolean;
}
export interface InventoryState extends FleetSnapshot {
  discoveredApps?: import('./types').App[];
  discoveredServices?: import('./types').ServiceSummary[];
  revision: number;
  history: { revision: number; at: number; author: string; message: string }[];
  observations: FleetObservation[];
  editable: boolean;
}
