import { readFile } from 'node:fs/promises';
import type { App, FleetObservation, ServiceSummary } from '@keepwatch/shared';
import { z } from 'zod';

const text = z.string().min(1).max(512);
const observation = z.object({
  id: text,
  source: text,
  name: text.optional(),
  ip: text.optional(),
  mac: text.optional(),
  medium: text.optional(),
  model: text.optional(),
  via: text.optional(),
  seen: z.number().int().positive(),
});
const service = z.object({
  id: text,
  name: text,
  hostId: text,
  state: z.enum(['running', 'exited', 'restarting', 'paused', 'unknown']),
  ports: z.array(z.object({ port: z.number().int(), protocol: z.enum(['tcp', 'udp']) })),
  source: z.literal('config'),
});
const app = z.object({
  id: text,
  name: text,
  group: text,
  hostId: text,
  urls: z.array(
    z.object({
      kind: z.enum(['lan', 'public', 'tailnet']),
      url: z.httpUrl().refine((s) => {
        const u = new URL(s);
        return !u.username && !u.password;
      }),
    }),
  ),
  source: z.literal('config'),
});
const feed = z.object({
  updated: z.iso.datetime({ offset: true }),
  observations: z.array(observation),
  services: z.array(service),
  apps: z.array(app),
});
export async function discovery(
  path: string,
): Promise<{ observations: FleetObservation[]; services: ServiceSummary[]; apps: App[] }> {
  const data = feed.parse(JSON.parse(await readFile(path, 'utf8')));
  if (Math.abs(Date.parse(data.updated) - Date.now()) > 600000) throw Error('Stale feed');
  return { ...data, apps: data.apps.map((a) => ({ ...a, auth: 'unknown', pinned: false, status: 'unknown' })) };
}

const wyzeFeed = z.object({
  updated: z.number().int().positive(),
  devices: z
    .array(
      z.object({
        mac: z
          .string()
          .regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/)
          .optional(),
        sourceId: z
          .string()
          .regex(/^wyze:[a-f0-9]{64}$/)
          .optional(),
        name: text.optional(),
        model: text.optional(),
        product: text.optional(),
        firmware: text.optional(),
        groups: z.array(text).max(32).optional(),
        status: z.enum(['online', 'offline']).optional(),
      }),
    )
    .max(5000),
});

// Join at read time so removing the adapter leaves inventory and LAN telemetry untouched.
export function withWyze(observations: FleetObservation[], input: unknown, now = Date.now()): FleetObservation[] {
  const { updated, devices } = wyzeFeed.parse(input);
  if (Math.abs(now - updated) > 20 * 60 * 1000) throw Error('Stale Wyze feed');
  const result = new Map(observations.map((o) => [o.id, o]));
  const used = new Set<string>();
  for (const { mac, sourceId, ...metadata } of devices) {
    if (!!mac === !!sourceId) throw Error('Expected one Wyze identity');
    const id = sourceId ?? `lan:${mac?.toLowerCase()}`;
    if (used.has(id)) throw Error('Ambiguous Wyze identity');
    used.add(id);
    const lan = result.get(id);
    if (lan && lan.mac?.toUpperCase() !== mac) continue;
    result.set(id, {
      id,
      mac,
      source: 'Wyze',
      seen: updated,
      kind: 'device',
      ...lan,
      name: lan?.name ?? metadata.name,
      model: lan?.model ?? metadata.model,
      wyze: { ...metadata, seen: updated },
    });
  }
  return [...result.values()];
}
