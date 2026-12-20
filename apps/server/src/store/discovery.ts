/**
 * The discovery feed (`fleet.discovery`): a JSON snapshot that a local producer replaces atomically. It adds network
 * observations for the fleet map's inbox, and services and apps the collectors don't see. See docs/discovery.md.
 */
import type { App, FleetObservation, ServiceSummary } from '@keepwatch/shared';
import { z } from 'zod';
import { httpUrl } from '../config';
import { readBoundedFile } from '../files';

/** Larger than any sane snapshot; a bigger file is refused unread. */
export const maxFeedBytes = 4 * 1024 * 1024;
/** A feed older than this is ignored, so a dead producer can't keep stale data on the map. */
export const feedMaxAgeMs = 10 * 60 * 1000;

const text = z.string().min(1).max(512);
/** As long as the inventory's labels, so a device's `sources` and `ignored` can name every observation. */
const reference = z.string().trim().min(1).max(180);
const kind = z.enum(['host', 'switch', 'router', 'storage', 'cloud', 'device']);
const observation = z.object({
  id: reference,
  source: text,
  name: text.optional(),
  ip: text.optional(),
  mac: text.optional(),
  medium: text.optional(),
  model: text.optional(),
  via: reference.optional(),
  kind: kind.optional(),
  seen: z.number().int().positive(),
});
const service = z.object({
  id: text,
  name: text,
  hostId: text,
  state: z.enum(['running', 'exited', 'restarting', 'paused', 'unknown']),
  ports: z.array(z.object({ port: z.number().int().min(1).max(65535), protocol: z.enum(['tcp', 'udp']) })).max(100),
  source: z.literal('config'),
});
const app = z.object({
  id: text,
  name: text,
  group: text,
  hostId: text,
  urls: z.array(z.object({ kind: z.enum(['lan', 'public', 'tailnet']), url: httpUrl })).max(30),
  source: z.literal('config'),
});
const feed = z.object({
  updated: z.iso.datetime({ offset: true }),
  observations: z.array(observation).max(5000),
  services: z.array(service).max(5000),
  apps: z.array(app).max(1000),
});

export interface DiscoveryFeed {
  observations: FleetObservation[];
  services: ServiceSummary[];
  apps: App[];
}

/**
 * Reads a small local file: one no-follow handle, a regular file only, never more than `max` bytes. A bigger file is
 * refused unread.
 */
export async function readSmallFile(path: string, max: number): Promise<string> {
  return (await readBoundedFile(path, max)).text ?? '';
}

/** Validates a feed without the age check. */
export function parseFeed(input: unknown): DiscoveryFeed & { updated: number } {
  const data = feed.parse(input);
  return {
    updated: Date.parse(data.updated),
    observations: data.observations,
    services: data.services,
    apps: data.apps.map((a) => ({ ...a, auth: 'unknown', pinned: false, status: 'unknown' })),
  };
}

/** Whether a feed's `updated` time is within ten minutes of now. */
export const fresh = (updated: number, now = Date.now()) => Math.abs(updated - now) <= feedMaxAgeMs;

/** Parses a feed. Throws when it is invalid or more than ten minutes from now. */
export function parseDiscovery(input: unknown, now = Date.now()): DiscoveryFeed {
  const { updated, ...parsed } = parseFeed(input);
  if (!fresh(updated, now)) throw Error('Stale feed');
  return parsed;
}

export async function readDiscovery(path: string, now = Date.now()): Promise<DiscoveryFeed> {
  return parseDiscovery(JSON.parse(await readSmallFile(path, maxFeedBytes)), now);
}
