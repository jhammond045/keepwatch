import type { Finding, Mute, MutedFinding } from '@keepwatch/shared';
import { z } from 'zod';
import type { Subject } from './notify';

const target = z.string().trim().min(1).max(200);
/** `until`: a time with offset, or a date (start of that day, UTC). */
const until = z.union([z.iso.datetime({ offset: true }), z.iso.date()]).transform((v) => new Date(v).toISOString());
const note = z.string().trim().max(200).optional();
const oneTarget = (mute: { hostId?: string; findingId?: string }) => Boolean(mute.hostId) !== Boolean(mute.findingId);

/** `POST /api/mutes` body: exactly one of `hostId` or `findingId`. */
export const muteInput = z
  .object({ hostId: target.optional(), findingId: target.optional(), until: until.optional(), note })
  .strict()
  .refine(oneTarget, { message: 'Give a host or a finding' });

/** `mutes` in keepwatch.yaml: exactly one of `host` or `finding`. */
export const muteConfig = z
  .object({ host: target.optional(), finding: target.optional(), until: until.optional(), note })
  .strict()
  .refine((m) => oneTarget({ hostId: m.host, findingId: m.finding }), { message: 'Give a host or a finding' });

export type MuteInput = z.infer<typeof muteInput>;
export type MuteConfig = z.infer<typeof muteConfig>;

export function muteId(mute: { hostId?: string; findingId?: string }) {
  return mute.hostId ? `host:${mute.hostId}` : `finding:${mute.findingId}`;
}

export function configMutes(entries: MuteConfig[]): Mute[] {
  return entries.map(({ host, finding, until, note }) => {
    const mute = { hostId: host, findingId: finding };
    return { id: muteId(mute), ...mute, until, note, config: true };
  });
}

/** Mutes still in force at `now`; config mutes win over saved ones with the same id. */
export function activeMutes(mutes: Mute[], now: Date): Mute[] {
  const at = now.getTime();
  const byId = new Map<string, Mute>();
  for (const mute of mutes) {
    if (byId.has(mute.id) || (mute.until && Date.parse(mute.until) <= at)) continue;
    byId.set(mute.id, mute);
  }
  return [...byId.values()];
}

/**
 * Other ids each host has been seen under: a Proxmox guest and the Beszel system merged into it. When Proxmox stops
 * reporting the guest, the Beszel id takes over, and a mute set on either id still applies.
 */
export type HostAliases = ReadonlyMap<string, ReadonlySet<string>>;

const hostIds = (hostId: string, aliases?: HostAliases) => [hostId, ...(aliases?.get(hostId) ?? [])];

/** Aliases from matched `[beszel system, proxmox guest]` pairs, both ways. */
export function aliasMap(pairs: Iterable<readonly [string, string]>): HostAliases {
  const map = new Map<string, Set<string>>();
  const add = (id: string, other: string) => map.set(id, (map.get(id) ?? new Set()).add(other));
  for (const [system, guest] of pairs) {
    add(system, guest);
    add(guest, system);
  }
  return map;
}

/** A host's own mute, or one set on another id of the same host. */
export function hostMuteFor(hostId: string, mutes: Mute[], aliases?: HostAliases) {
  const ids = hostIds(hostId, aliases);
  return mutes.find((m) => m.hostId !== undefined && ids.includes(m.hostId));
}

/**
 * Where a finding id names its host: `<host>:…` (rules, drift), `security:<encoded host>:…` and
 * `agent:<encoded host>:…`. The host is only ever swapped at that spot, so a host id that also occurs later in the id
 * (`pve` in `pve:drift:pve-backup`) is left alone and the alias id can't name another finding.
 */
const HOST_SEGMENTS: readonly { prefix: string; form: (hostId: string) => string }[] = [
  { prefix: '', form: (hostId) => hostId },
  { prefix: 'security:', form: encodeURIComponent },
  { prefix: 'agent:', form: encodeURIComponent },
];

/** The finding's id, and the same finding as it reads under its host's other ids. */
function findingIds({ id, hostId }: FindingRef, aliases?: HostAliases) {
  const others = hostId ? hostIds(hostId, aliases).slice(1) : [];
  if (!hostId || !others.length) return [id];
  for (const { prefix, form } of HOST_SEGMENTS) {
    const head = `${prefix}${form(hostId)}`;
    if (id !== head && !id.startsWith(`${head}:`)) continue;
    const rest = id.slice(head.length);
    return [id, ...others.map((alias) => `${prefix}${form(alias)}${rest}`)];
  }
  return [id];
}

export type FindingRef = Pick<Finding, 'id' | 'hostId'>;

/** A finding's own mute, under any id of its host. */
function findingMuteFor(finding: FindingRef, mutes: Mute[], aliases?: HostAliases) {
  const ids = findingIds(finding, aliases);
  return mutes.find((m) => m.findingId !== undefined && ids.includes(m.findingId));
}

/** The mute that hides a finding: its own first, then its host's. */
export function muteFor(finding: FindingRef, mutes: Mute[], aliases?: HostAliases) {
  return (
    findingMuteFor(finding, mutes, aliases) ??
    (finding.hostId ? hostMuteFor(finding.hostId, mutes, aliases) : undefined)
  );
}

/**
 * The mute on the same target as `input`, by any id of its host: the same host, or the same finding. `finding` is
 * the muted finding as Keepwatch knows it, for its host.
 */
export function sameTargetMute(
  input: { hostId?: string; findingId?: string },
  mutes: Mute[],
  aliases?: HostAliases,
  finding?: FindingRef,
) {
  if (input.hostId) return hostMuteFor(input.hostId, mutes, aliases);
  if (!input.findingId) return undefined;
  return findingMuteFor(finding?.id === input.findingId ? finding : { id: input.findingId }, mutes, aliases);
}

export function splitFindings(findings: Finding[], mutes: Mute[], aliases?: HostAliases) {
  const active: Finding[] = [];
  const muted: MutedFinding[] = [];
  for (const finding of findings) {
    const mute = muteFor(finding, mutes, aliases);
    if (mute) muted.push({ ...finding, muteId: mute.id });
    else active.push(finding);
  }
  return { active, muted };
}

/** Milliseconds until the next mute ends, if any does. */
export function nextExpiry(mutes: Mute[], now: Date) {
  const ends = mutes.flatMap((m) => (m.until ? [Date.parse(m.until) - now.getTime()] : []));
  return ends.length ? Math.max(0, Math.min(...ends)) : undefined;
}

/**
 * Whether a waiting notification must not go: it is about a muted finding or host. Approvals always go. With a mute
 * in force, a message whose host is unknown (queued before notify.db v3) is dropped too: no mute can be ruled out.
 */
export function suppressNotification(subject: Subject, mutes: Mute[], aliases?: HostAliases) {
  if (subject.type === 'approval' || !mutes.length) return false;
  if (subject.findingId === undefined || !subject.hostKnown) return true;
  return muteFor({ id: subject.findingId, hostId: subject.hostId }, mutes, aliases) !== undefined;
}
