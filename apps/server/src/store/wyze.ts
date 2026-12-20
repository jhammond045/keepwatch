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

/** `AA-BB-…` or `aa:bb:…` → `aa:bb:…`; undefined unless it is a MAC. */
export function normalMac(mac?: string) {
  const m = mac?.toLowerCase().replaceAll('-', ':');
  return m && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) ? m : undefined;
}

/** Validates a Wyze file. Throws when it is invalid. */
export const parseWyze = (input: unknown) => wyzeFeed.parse(input);

/**
 * Adds Wyze details to every observation with the same MAC, whatever its ID (`lan:<mac>` from the Deco,
 * `interface:…` from a discovery feed), or a Wyze-only observation when no source saw it. Throws when the file is
 * invalid, stale, or names one identity twice; nothing else is copied from it.
 */
export function withWyze(observations: FleetObservation[], input: unknown, now = Date.now()): FleetObservation[] {
  const { updated, devices } = parseWyze(input);
  if (Math.abs(now - updated) > wyzeMaxAgeMs) throw Error('Stale Wyze feed');
  const result = new Map(observations.map((o) => [o.id, o]));
  const byMac = new Map<string, FleetObservation[]>();
  for (const o of observations) {
    const mac = normalMac(o.mac);
    if (mac) byMac.set(mac, [...(byMac.get(mac) ?? []), o]);
  }
  const used = new Set<string>();
  for (const { mac, sourceId, ...metadata } of devices) {
    if (!!mac === !!sourceId) throw Error('Expected one Wyze identity');
    const id = sourceId ?? `lan:${mac?.toLowerCase()}`;
    if (used.has(id)) throw Error('Ambiguous Wyze identity');
    used.add(id);
    const wyze = { ...metadata, seen: updated };
    const seen = mac ? (byMac.get(mac.toLowerCase()) ?? []) : [];
    for (const o of seen)
      result.set(o.id, { ...o, name: o.name ?? metadata.name, model: o.model ?? metadata.model, wyze });
    // An observation that has this ID but another MAC is not the same device: leave it, add nothing.
    if (seen.length || result.has(id)) continue;
    result.set(id, {
      id,
      mac,
      source: 'Wyze',
      seen: updated,
      kind: 'device',
      name: metadata.name,
      model: metadata.model,
      wyze,
    });
  }
  return [...result.values()];
}
