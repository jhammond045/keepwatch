/**
 * Fleet map inventory: the schema every revision, import and seed file must pass, plus the reference checks zod
 * can't express (unique IDs, known hosts, no uplink cycles today or in the plan).
 */
import type { FleetInventory, FleetWorkload } from '@keepwatch/shared';
import { parse } from 'yaml';
import { z } from 'zod';
import { readBoundedFile } from './files';
import { readSmallFile } from './store/discovery';

const label = z.string().trim().min(1).max(180);
const id = label.regex(/^[\w.:@/-]+$/);
const device = z.strictObject({
  id,
  name: label.optional(),
  location: z.array(label).max(12).default([]),
  kind: z.enum(['host', 'switch', 'router', 'storage', 'cloud', 'device']).default('host'),
  sources: z.array(label).optional(),
  owner: label.optional(),
  icon: label.optional(),
  pinned: z.strictObject({ x: z.number().min(-100000).max(100000), y: z.number().min(-100000).max(100000) }).optional(),
  via: id.optional(),
  medium: label.optional(),
  planned: z.boolean().optional(),
  note: z.string().max(800).optional(),
});
const mappedDevice = device.extend({
  plan: device
    .pick({ via: true, medium: true, note: true, name: true })
    .partial()
    .extend({ location: z.array(label).max(12).optional() })
    .optional(),
});
const application = z.strictObject({
  id,
  name: label,
  host: id,
  project: label.optional(),
  exclude: z.array(label).optional(),
  appId: label.optional(),
  moveTo: id.optional(),
  services: z.array(label).default([]),
  dependsOn: z.array(id).default([]),
  development: z.boolean().optional(),
  planned: z.boolean().optional(),
  url: z
    .httpUrl()
    .refine((s) => {
      const u = new URL(s);
      return !u.username && !u.password;
    })
    .optional(),
  note: z.string().max(800).optional(),
});
const schema = z.strictObject({
  serviceNames: z.record(label, label).optional(),
  locations: z.array(z.array(label).min(1).max(12)).optional(),
  links: z.array(z.strictObject({ id, from: id, to: id, label, planned: z.boolean().optional() })).optional(),
  ignored: z.array(label).optional(),
  devices: z.array(mappedDevice).default([]),
  applications: z.array(application).default([]),
});
export const inventorySchema = schema;
/** Parses YAML or JSON (JSON is YAML) and validates it. Throws on anything invalid. */
export function parseFleet(source: string): FleetInventory {
  return validateInventory(parse(source));
}
export function validateInventory(value: unknown): FleetInventory {
  const inventory = schema.parse(value);
  const devices = new Map(inventory.devices.map((d) => [d.id, d]));
  const apps = new Set(inventory.applications.map((a) => a.id));
  if (devices.size !== inventory.devices.length || apps.size !== inventory.applications.length)
    throw Error('Duplicate inventory ID');
  const sources = new Set<string>();
  for (const d of inventory.devices)
    for (const source of [d.id, ...(d.sources ?? [])]) {
      if (sources.has(source)) throw Error('A source may only belong to one device');
      sources.add(source);
    }
  const links = new Set<string>();
  for (const l of inventory.links ?? []) {
    if (links.has(l.id) || l.from === l.to || !devices.has(l.from) || !devices.has(l.to))
      throw Error('Invalid connection');
    links.add(l.id);
  }
  for (const planned of [false, true]) {
    for (const d of devices.values()) {
      if (!planned && d.planned) continue;
      const seen = new Set([d.id]);
      let current = d;
      while (true) {
        const via = (planned && current.plan?.via) || current.via;
        if (!via) break;
        const parent = devices.get(via);
        if (!parent || (!planned && parent.planned) || seen.has(via)) throw Error(`Invalid uplink for ${d.id}`);
        seen.add(via);
        current = parent;
      }
    }
  }
  for (const a of inventory.applications) {
    if (
      !devices.has(a.host) ||
      (a.moveTo && !devices.has(a.moveTo)) ||
      a.dependsOn.some((dep) => dep === a.id || !apps.has(dep))
    )
      throw Error(`Invalid reference for ${a.id}`);
  }
  return inventory;
}
/** The largest seed or import document, as stored. A seed file may be twice that, for comments and YAML layout. */
export const maxInventoryBytes = 224 * 1024;

/** The optional seed file: imported as revision 1 the first time the map is read. */
export async function readSeed(path?: string): Promise<{ inventory?: FleetInventory; warnings: string[] }> {
  if (!path) return { warnings: [] };
  try {
    const { text } = await readBoundedFile(path, 2 * maxInventoryBytes);
    return { inventory: parseFleet(text ?? ''), warnings: [] };
  } catch {
    // Never echo the path or the parse error: both can name private files.
    return { warnings: ['Inventory file unavailable or invalid.'] };
  }
}

const developmentFeed = z.strictObject({
  updated: z.iso.datetime(),
  workloads: z.array(z.strictObject({ id: label, host: id, name: label, state: label })).max(1000),
});
/** A feed older than this hides its workloads: a dead producer must not leave previews looking alive. */
export const developmentMaxAgeMs = 3 * 60 * 1000;

/** Validates a development feed's text. Throws when invalid. */
export function parseDevelopment(text: string): { updated: number; workloads: FleetWorkload[] } {
  const data = developmentFeed.parse(JSON.parse(text));
  return { updated: Date.parse(data.updated), workloads: data.workloads };
}

/** Workloads of a parsed feed, or none with a warning once it is three minutes from now. */
export function developmentNow(
  feed: { updated: number; workloads: FleetWorkload[] },
  now = Date.now(),
): { workloads: FleetWorkload[]; warning?: string } {
  if (Math.abs(now - feed.updated) > developmentMaxAgeMs)
    return { workloads: [], warning: 'Development feed is stale. Workloads hidden.' };
  return { workloads: feed.workloads };
}

export const developmentUnavailable = 'Development feed unavailable or invalid.';
export const maxDevelopmentBytes = 1024 * 1024;

/** The development feed (`fleet.development`). Never throws: a problem becomes a short warning without the path. */
export async function readDevelopment(
  path: string,
  now = Date.now(),
): Promise<{ workloads: FleetWorkload[]; warning?: string }> {
  try {
    return developmentNow(parseDevelopment(await readSmallFile(path, maxDevelopmentBytes)), now);
  } catch {
    return { workloads: [], warning: developmentUnavailable };
  }
}
