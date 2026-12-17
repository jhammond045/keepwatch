/**
 * `actions.ssh`: the plain Linux hosts (no Proxmox) Keepwatch may run approved plans on over SSH. Only a host listed
 * here can ever become a command target, and only for the units it lists. Keys come from the system ssh client's own
 * config, agent and known_hosts: Keepwatch never holds a password or key.
 *
 * One machine, one entry: the engine locks hosts by host id, so two ids for the same destination could run two
 * actions on one machine at once. Duplicate ids and duplicate `ssh` destinations are refused. Two different
 * destinations (an alias and `user@host`) can still name one machine; the docs say to use one canonical host id.
 */
import { z } from 'zod';

/** `user@host` or an ssh_config alias. Same rule as `collectors.security.hosts[].ssh`. */
export const SSH_DESTINATION = /^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.:-]*$/;
export const HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
/** A local Linux user name (useradd's default rule). */
export const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
/** Plain systemd unit names with an explicit type, so a sudoers line can match them exactly. No `\` escapes. */
export const UNIT = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,120}\.(?:service|socket|timer|path|target)$/;

const units = z
  .array(z.string().regex(UNIT))
  .max(64)
  .default([])
  .refine((list) => new Set(list).size === list.length);

const host = z
  .object({
    host_id: z.string().regex(HOST_ID),
    ssh: z.string().max(255).regex(SSH_DESTINATION),
    /** Root commands run as `sudo -n <exact argv>`. Off: the SSH user must already be allowed to run them. */
    sudo: z.boolean().default(true),
    /** System units it may restart. */
    units,
    /** `systemctl --user` units it may restart: the SSH user's, or `unit_user`'s. */
    user_units: units,
    /** Whose user units those are. Default: the SSH user. Another user needs `sudo` (`--machine=<user>@`). */
    unit_user: z.string().regex(USER).optional(),
    /** May restart Docker containers the agent reports on this host. */
    docker: z.boolean().default(false),
  })
  .strict()
  .refine((h) => !h.units.some((unit) => h.user_units.includes(unit)), { path: ['user_units'] })
  .refine((h) => !h.unit_user || h.sudo, { path: ['unit_user'] });

export const sshActionsSchema = z
  .object({ hosts: z.array(host).max(64).default([]) })
  .strict()
  .refine(({ hosts }) => new Set(hosts.map((h) => h.host_id)).size === hosts.length, {
    path: ['hosts'],
    message: 'Each host_id once',
  })
  .refine(({ hosts }) => new Set(hosts.map((h) => h.ssh.toLowerCase())).size === hosts.length, {
    path: ['hosts'],
    message: 'Each ssh destination once: one host_id per machine',
  });

export type SshHostConfig = z.infer<typeof host>;
