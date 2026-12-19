/**
 * The Wyze inventory file (`fleet.wyze`): account device metadata that an outside program exports. Joined to the
 * fleet map's observations by exact MAC when read, so removing it leaves the inventory and LAN data untouched.
 */
import type { FleetObservation } from '@keepwatch/shared';
import { z } from 'zod';

/** After this the details are hidden: Wyze's cloud view and the LAN can disagree once the export stops. */
export const wyzeMaxAgeMs = 20 * 60 * 1000;

const text = z.string().min(1).max(512);
const wyzeFeed = z.object({
  updated: z.number().int().positive(),
  devices: z
    .array(
      z.object({
        mac: z
          .string()
          .regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/)
          .optional(),
        /** For devices without a LAN address (hub accessories): a stable hash. */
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

/**
 * Adds Wyze details to the observation with the same MAC, or a Wyze-only observation when no LAN source saw it.
 * Throws when the file is invalid, stale, or names one identity twice; nothing else is copied from it.
 */
export function withWyze(observations: FleetObservation[], input: unknown, now = Date.now()): FleetObservation[] {
  const { updated, devices } = wyzeFeed.parse(input);
  if (Math.abs(now - updated) > wyzeMaxAgeMs) throw Error('Stale Wyze feed');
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
