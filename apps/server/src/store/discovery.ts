/**
 * The discovery feed (`fleet.discovery`): a JSON snapshot that a local producer replaces atomically. It adds network
 * observations for the fleet map's inbox, and services and apps the collectors don't see. See docs/discovery.md.
 */
import { open } from 'node:fs/promises';
import type { App, FleetObservation, ServiceSummary } from '@keepwatch/shared';
import { z } from 'zod';
import { httpUrl } from '../config';

/** Larger than any sane snapshot; a bigger file is refused unread. */
export const maxFeedBytes = 4 * 1024 * 1024;
/** A feed older than this is ignored, so a dead producer can't keep stale data on the map. */
export const feedMaxAgeMs = 10 * 60 * 1000;

const text = z.string().min(1).max(512);
const kind = z.enum(['host', 'switch', 'router', 'storage', 'cloud', 'device']);
const observation = z.object({
  id: text,
  source: text,
  name: text.optional(),
  ip: text.optional(),
  mac: text.optional(),
  medium: text.optional(),
  model: text.optional(),
  via: text.optional(),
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

/** Reads a small local file, refusing anything over `max` bytes without reading it. */
export async function readSmallFile(path: string, max: number): Promise<string> {
  const file = await open(path, 'r');
  try {
    if ((await file.stat()).size > max) throw Error('File too large');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/** Parses a feed. Throws when it is invalid or more than ten minutes from now. */
export function parseDiscovery(input: unknown, now = Date.now()): DiscoveryFeed {
  const data = feed.parse(input);
  if (Math.abs(Date.parse(data.updated) - now) > feedMaxAgeMs) throw Error('Stale feed');
  return {
    observations: data.observations,
    services: data.services,
    apps: data.apps.map((a) => ({ ...a, auth: 'unknown', pinned: false, status: 'unknown' })),
  };
}

export async function readDiscovery(path: string, now = Date.now()): Promise<DiscoveryFeed> {
  return parseDiscovery(JSON.parse(await readSmallFile(path, maxFeedBytes)), now);
}
