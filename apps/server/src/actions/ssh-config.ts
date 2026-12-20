/**
 * `actions.ssh`: the plain Linux hosts (no Proxmox) Keepwatch may run approved plans on over SSH. Only a host listed
 * here can ever become a command target, and only for the units it lists. The system ssh client resolves the
 * destination from its config, but the key (`identity_file`) and the known_hosts file are pinned here. Keepwatch never
 * reads the key or holds a password.
 *
 * One machine, one entry: the engine locks hosts by host id, so two ids for the same destination could run two
 * actions on one machine at once. Duplicate ids and duplicate `ssh` destinations are refused. Two different
 * destinations (an alias and `user@host`) can still name one machine; the docs say to use one canonical host id.
 */
import { parseUnitRef, UNIT_USER } from '@keepwatch/shared';
import { z } from 'zod';

/** `user@host` or an ssh_config alias. Same rule as `collectors.security.hosts[].ssh`. */
export const SSH_DESTINATION = /^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.:-]*$/;
export const HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
/** A local Linux user name (useradd's default rule): the same rule as the agent's and app components'. */
export const USER = UNIT_USER;
/**
 * A local file for ssh's own `-o` options: absolute or under `~/`, and no whitespace, quotes, `=` or `%` (ssh would
 * split or expand those).
 */
export const LOCAL_PATH = /^(?:~\/|\/)[\w@+./-]{1,1024}$/;

/** Plain systemd unit names with an explicit type, so a sudoers line can match them exactly. No `\` escapes. */
export const UNIT = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,120}\.(?:service|socket|timer|path|target)$/;

const units = z
  .array(z.string().regex(UNIT))
  .max(64)
  .default([])
  .refine((list) => new Set(list).size === list.length);

/**
 * A `user_units` entry, read by the shared unit-reference parser: `syncthing.service` (or `user/syncthing.service`)
 * is `unit_user`'s unit, or the SSH user's; `user/alice/syncthing.service` is alice's. Undefined for anything else,
 * including a user name that isn't a plain login name.
 */
export function userUnitEntry(value: string): { unit: string; user?: string } | undefined {
  const ref = parseUnitRef(value);
  if (!UNIT.test(ref.name)) return undefined;
  return ref.user ? { unit: ref.name, user: ref.user } : { unit: ref.name };
}

/** How an entry is kept: `unit`, or `user/<user>/<unit>` when it names its user. */
const entryText = (entry: { unit: string; user?: string }) =>
  entry.user ? `user/${entry.user}/${entry.unit}` : entry.unit;

const userUnits = z
  .array(
    z
      .string()
      .max(200)
      .refine((value) => userUnitEntry(value) !== undefined, 'A unit, or user/<user>/<unit>'),
  )
  .max(64)
  .default([])
  .transform((list) => list.map((value) => entryText(userUnitEntry(value) as { unit: string; user?: string })))
  .refine((list) => new Set(list).size === list.length);

const host = z
  .object({
    host_id: z.string().regex(HOST_ID),
    ssh: z.string().max(255).regex(SSH_DESTINATION),
    /** Root commands run as `sudo -n <exact argv>`. Off: the SSH user must already be allowed to run them. */
    sudo: z.boolean().default(true),
    /** System units it may restart. */
    units,
    /**
     * `systemctl --user` units it may restart: `unit_user`'s (default: the SSH user's), or `user/<user>/<unit>` for a
     * named user's, reached as root through `--machine=<user>@` (needs `sudo`).
     */
    user_units: userUnits,
    /** Whose plain user units those are. Default: the SSH user. Another user needs `sudo` (`--machine=<user>@`). */
    unit_user: z.string().regex(USER).optional(),
    /** May restart Docker containers the agent reports on this host. */
    docker: z.boolean().default(false),
    /** This host's key and known_hosts file, instead of the ones for all hosts. */
    identity_file: z.string().regex(LOCAL_PATH).optional(),
    known_hosts_file: z.string().regex(LOCAL_PATH).optional(),
  })
  .strict()
  .refine((h) => !h.units.some((unit) => h.user_units.includes(unit)), { path: ['user_units'] })
  .refine((h) => !h.unit_user || h.sudo, { path: ['unit_user'] })
  .refine((h) => h.sudo || !h.user_units.some((entry) => entry.startsWith('user/')), {
    path: ['user_units'],
    message: "A unit named with its user needs sudo: true (list the SSH user's own units plainly)",
  });

export const sshActionsSchema = z
  .object({
    /**
     * The private key Keepwatch logs in with (`IdentityFile`, with `IdentitiesOnly=yes`): only this key is offered,
     * whatever ssh_config or an agent holds. Required once a host is listed, unless each host sets its own.
     */
    identity_file: z.string().regex(LOCAL_PATH).optional(),
    /** The only known_hosts file ssh reads (`UserKnownHostsFile`; the global one is off). Plans bind to its keys. */
    known_hosts_file: z.string().regex(LOCAL_PATH).default('~/.ssh/known_hosts'),
    hosts: z.array(host).max(64).default([]),
  })
  .strict()
  .refine(({ hosts, identity_file }) => hosts.every((h) => h.identity_file ?? identity_file), {
    path: ['identity_file'],
    message: 'Set identity_file: the key Keepwatch logs in with',
  })
  .refine(({ hosts }) => new Set(hosts.map((h) => h.host_id)).size === hosts.length, {
    path: ['hosts'],
    message: 'Each host_id once',
  })
  .refine(({ hosts }) => new Set(hosts.map((h) => h.ssh.toLowerCase())).size === hosts.length, {
    path: ['hosts'],
    message: 'Each ssh destination once: one host_id per machine',
  });

export type SshHostConfig = z.infer<typeof host>;
export type SshActionsConfig = z.infer<typeof sshActionsSchema>;
