import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { sshActionsSchema } from './actions/ssh-config';
import { cloudBackupSchema } from './cloud';
import { muteConfig } from './mutes';
import { notifySchema } from './notify/config';
import { securitySchema } from './security/config';

const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const duration = z.string().transform((value, ctx) => {
  const match = /^(\d+(?:\.\d+)?)\s*([smhd])$/.exec(value);
  const seconds = match ? Number(match[1]) * (units[match[2] ?? ''] ?? 0) : 0;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) {
    ctx.addIssue({ code: 'custom', message: 'Expected a duration between 1s and 1d' });
    return z.NEVER;
  }
  return seconds;
});

const retentionUnits: Record<string, number> = { h: 3600, d: 86400, w: 7 * 86400, y: 365 * 86400 };
/** A retention window such as `48h`, `90d`, `6w` or `2y`, in whole hours, between `min` and `max` seconds. */
const retention = (min: number, max: number) =>
  z.string().transform((value, ctx) => {
    const match = /^(\d+)\s*([hdwy])$/.exec(value);
    const seconds = match ? Number(match[1]) * (retentionUnits[match[2] ?? ''] ?? 0) : 0;
    if (!Number.isSafeInteger(seconds) || seconds < min || seconds > max) {
      ctx.addIssue({
        code: 'custom',
        message: 'Expected a retention such as 48h, 90d or 2y, within the allowed range',
      });
      return z.NEVER;
    }
    return seconds;
  });
const HOURS = 3600;
const DAYS = 86400;
/** How long each history tier is kept. Defaults match Keepwatch 0.1. */
const historySchema = z
  .object({
    /** One-minute samples. 24 h charts use them when they reach back 24 h. */
    raw: retention(2 * HOURS, 30 * DAYS).prefault('48h'),
    /** Hourly rollups (average, min, max). */
    hourly: retention(7 * DAYS, 2 * 365 * DAYS).prefault('90d'),
    /** Daily rollups (average, min, max). */
    daily: retention(30 * DAYS, 10 * 365 * DAYS).prefault('2y'),
    /** Uptime check results per day. The monitor strip shows the last 90 days. */
    checks: retention(30 * DAYS, 10 * 365 * DAYS).prefault('90d'),
    /** Collector run results. */
    runs: retention(DAYS, 2 * 365 * DAYS).prefault('90d'),
    /** Log lines (all levels) in logs.db. */
    logs: retention(1 * DAYS, 365 * DAYS).prefault('14d'),
    /** Most log lines kept in logs.db, newest first. */
    log_lines: z.number().int().min(1_000).max(5_000_000).default(50_000),
  })
  .refine(({ raw, hourly, daily }) => raw <= hourly && hourly <= daily, {
    message: 'Expected raw <= hourly <= daily',
  });

export function expandHome(path: string) {
  return path === '~' || path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
}

const path = z.string().min(1).transform(expandHome);
const secretRef = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith('env:') || /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value));
export const httpUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return Boolean(url && !url.username && !url.password);
});
const sourceUrl = httpUrl.refine((value) => {
  const url = URL.parse(value);
  return Boolean(url && !url.search && !url.hash);
});
/** One T3 Code server for the `t3code` connector (collectors/t3code.ts). */
export const t3ServerSchema = z.strictObject({
  /** Names the server in Keepwatch (ids, findings). */
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
    .default('t3'),
  url: sourceUrl,
  /** Mode 0600: the bare token, or the JSON `t3 auth session issue --json` prints. */
  token_file: path,
  /** The origin links open, when the browser reaches T3 Code elsewhere than Keepwatch does. */
  public_url: httpUrl.optional(),
  /** Environment id or label → Keepwatch host id, where the label isn't the host's id or name. */
  hosts: z.record(z.string().max(200), z.string().max(200)).default({}),
  /** How this T3 Code groups projects (its sidebar setting): links use the same keys. */
  grouping: z.enum(['repository', 'repository_path', 'separate']).default('repository'),
});
export type T3ServerConfig = z.infer<typeof t3ServerSchema>;

const auth = z.enum(['login', 'public', 'none', 'whitelist', 'unknown']);
const appFields = z.object({
  name: z.string().trim().min(1).max(120),
  group: z.string().trim().min(1).max(120),
  icon: z.string().min(1).max(120).optional(),
  tint: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
  urls: z.array(z.object({ kind: z.enum(['lan', 'tailnet', 'public']), url: httpUrl })).max(30),
  hostId: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  auth: auth.default('unknown'),
  pinned: z.boolean().default(false),
  note: z.string().max(2000).optional(),
});

export const appInput = appFields.extend({
  group: appFields.shape.group.default('Ungrouped'),
  urls: appFields.shape.urls.default([]),
});
export const appPatch = appFields
  .pick({ name: true, group: true, urls: true })
  .extend({ pinned: z.boolean() })
  .partial();

const ssh = z.object({
  host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/),
  user: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)
    .optional(),
  // Remote globbing is limited to directory entries; literal paths are shell-quoted.
  paths: z.array(z.string().regex(/^\/[^\0\r\n]*$/)).min(1),
});

const proxmoxSettings = {
  interval: duration.prefault('30s'),
  insecure_tls: z.boolean().default(false),
  /** Read cluster, node and guest firewall rules + 24 h drop counts (GET only). */
  firewall: z.boolean().default(true),
  /** Read node syslog + task log into Logs (token needs Sys.Syslog + Sys.Audit on /nodes). */
  logs: z.boolean().default(true),
};
const beszelSettings = { interval: duration.prefault('60s') };
const nginxSettings = {
  interval: duration.prefault('10m'),
  /** Host id, name or IP of the machine running nginx, for the network map (defaults to ssh.host). */
  host: z.string().min(1).optional(),
};
const synologySettings = { interval: duration.prefault('5m'), insecure_tls: z.boolean().default(false) };
const asusSettings = { interval: duration.prefault('10m'), insecure_tls: z.boolean().default(false) };
const modemSettings = {
  interval: duration.prefault('5m'),
  /** Modem driver. Only Hitron (CODA series) for now. */
  kind: z.enum(['hitron']).default('hitron'),
};
const tplinkSettings = {
  interval: duration.prefault('10m'),
  insecure_tls: z.boolean().default(false),
  /** Which web API the router speaks. Only Deco mesh units for now. */
  model: z.enum(['deco']).default('deco'),
  /** Read UPnP mappings over the LAN (UPnP IGD, no login). */
  upnp: z.boolean().default(true),
};
const probeSettings = { interval: duration.prefault('1h') };
const agentsSettings = { interval: duration.prefault('2m') };
const keepwatchAgentSettings = {
  interval: duration.prefault('30s'),
  /** Optional second listener (e.g. a LAN address) that serves only the report route, for hosts outside the tailnet. */
  listen: z.object({ host: z.string().min(1), port: z.number().int().min(1).max(65535) }).optional(),
};
/** Failed probes in a row before a check counts as down. */
const downAfter = z.number().int().min(1).max(60);
const bindHost = z.string().refine((value) => isIP(value) !== 0 || /^[a-z0-9][a-z0-9.-]*$/i.test(value));
const configSchema = z
  .object({
    mode: z.enum(['demo', 'live']).default('demo'),
    server: z
      .object({
        host: bindHost.default('127.0.0.1'),
        port: z.number().int().min(1).max(65535).default(8762),
        data_dir: path.prefault('./data'),
        /** Base URL people open Keepwatch at; notification links point here. */
        public_url: httpUrl.optional(),
        /**
         * Reverse proxies on other machines (IP addresses) whose HTTPS requests Keepwatch accepts, and the host names
         * they may forward. A proxy on this machine (loopback) is trusted already. Needs an owner password.
         */
        trusted_proxies: z.array(z.string().refine((value) => isIP(value) !== 0, 'Expected an IP address')).default([]),
        allowed_hosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9.-]*$/i)).default([]),
      })
      .prefault({}),
    auth: z.object({ password_hash_file: path.optional() }).prefault({}),
    lab: z
      .object({
        name: z.string().min(1).default('Home lab'),
        timezone: z
          .string()
          .refine((value) => {
            try {
              new Intl.DateTimeFormat('en', { timeZone: value });
              return true;
            } catch {
              return false;
            }
          })
          .default('UTC'),
      })
      .prefault({}),
    collectors: z
      .object({
        security: securitySchema.prefault({}),
        proxmox: z
          .discriminatedUnion('enabled', [
            z.object({ ...proxmoxSettings, enabled: z.literal(true), url: sourceUrl, token_file: secretRef }),
            z.object({
              ...proxmoxSettings,
              enabled: z.literal(false),
              url: sourceUrl.optional(),
              token_file: secretRef.optional(),
            }),
          ])
          .prefault({ enabled: false }),
        beszel: z
          .discriminatedUnion('enabled', [
            z.object({ ...beszelSettings, enabled: z.literal(true), url: sourceUrl, credentials_file: secretRef }),
            z.object({
              ...beszelSettings,
              enabled: z.literal(false),
              url: sourceUrl.optional(),
              credentials_file: secretRef.optional(),
            }),
          ])
          .prefault({ enabled: false }),
        nginx: z
          .discriminatedUnion('enabled', [
            z
              .object({ ...nginxSettings, enabled: z.literal(true), conf_dir: path.optional(), ssh: ssh.optional() })
              .refine(({ conf_dir, ssh }) => Boolean(conf_dir) !== Boolean(ssh)),
            z.object({ ...nginxSettings, enabled: z.literal(false), conf_dir: path.optional(), ssh: ssh.optional() }),
          ])
          .prefault({ enabled: false }),
        synology: z
          .discriminatedUnion('enabled', [
            z.object({ ...synologySettings, enabled: z.literal(true), url: sourceUrl, credentials_file: secretRef }),
            z.object({
              ...synologySettings,
              enabled: z.literal(false),
              url: sourceUrl.optional(),
              credentials_file: secretRef.optional(),
            }),
          ])
          .prefault({ enabled: false }),
        asus: z
          .discriminatedUnion('enabled', [
            z.object({
              ...asusSettings,
              enabled: z.literal(true),
              url: sourceUrl,
              credentials_file: secretRef,
              /** Read UPnP mappings over the LAN (UPnP IGD, no login) as a fallback. */
              upnp: z.boolean().default(true),
            }),
            z.object({
              ...asusSettings,
              enabled: z.literal(false),
              url: sourceUrl.optional(),
              credentials_file: secretRef.optional(),
              upnp: z.boolean().default(true),
            }),
          ])
          .prefault({ enabled: false }),
        modem: z
          .discriminatedUnion('enabled', [
            z.object({ ...modemSettings, enabled: z.literal(true), url: sourceUrl }),
            z.object({ ...modemSettings, enabled: z.literal(false), url: sourceUrl.optional() }),
          ])
          .prefault({ enabled: false }),
        tplink: z
          .discriminatedUnion('enabled', [
            z.object({ ...tplinkSettings, enabled: z.literal(true), url: sourceUrl, credentials_file: secretRef }),
            z.object({
              ...tplinkSettings,
              enabled: z.literal(false),
              url: sourceUrl.optional(),
              credentials_file: secretRef.optional(),
            }),
          ])
          .prefault({ enabled: false }),
        probe: z
          .discriminatedUnion('enabled', [
            z.object({ ...probeSettings, enabled: z.literal(true), url: sourceUrl, secret_file: secretRef }),
            z.object({
              ...probeSettings,
              enabled: z.literal(false),
              url: sourceUrl.optional(),
              secret_file: secretRef.optional(),
            }),
          ])
          .prefault({ enabled: false }),
        agents: z
          .discriminatedUnion('enabled', [
            z.object({
              ...agentsSettings,
              enabled: z.literal(true),
              /** Where agent activity lives on this machine (Builder K defines what each source reads). */
              sources: z.array(z.object({ kind: z.string().min(1), path: path })).default([]),
              /** Directories with env-style secret files: Keepwatch reads NAMES only, never values. */
              secret_dirs: z.array(path).default([]),
            }),
            z.object({
              ...agentsSettings,
              enabled: z.literal(false),
              sources: z.array(z.object({ kind: z.string(), path })).default([]),
              secret_dirs: z.array(path).default([]),
            }),
          ])
          .prefault({ enabled: false }),
        /** Reports pushed by keepwatch-agent (apps/agent); one bearer token per host in `tokens_file`. */
        keepwatch_agent: z
          .discriminatedUnion('enabled', [
            z.object({ ...keepwatchAgentSettings, enabled: z.literal(true), tokens_file: path }),
            z.object({ ...keepwatchAgentSettings, enabled: z.literal(false), tokens_file: path.optional() }),
          ])
          .prefault({ enabled: false }),
        checks: z
          .object({
            enabled: z.boolean().default(true),
            interval: duration.prefault('60s'),
            extra: z
              .array(
                z.object({
                  name: z.string().min(1),
                  kind: z.enum(['http', 'tcp', 'ping']),
                  target: z.string().trim().min(1),
                  hostId: z.string().min(1).optional(),
                  /** Overrides `rules.checks.down_after` for this check. */
                  down_after: downAfter.optional(),
                }),
              )
              .default([]),
          })
          .prefault({}),
      })
      .prefault({}),
    /** When findings and statuses call a disk, pool or volume full, or a check down. */
    rules: z
      .object({
        /** Free space below a percentage, or below an optional GB floor, whichever comes first. */
        disk: z
          .object({
            warn_free_pct: z.number().min(0).max(100).default(10),
            crit_free_pct: z.number().min(0).max(100).default(5),
            warn_free_gb: z.number().positive().optional(),
            crit_free_gb: z.number().positive().optional(),
          })
          .prefault({})
          .refine(({ warn_free_pct, crit_free_pct }) => crit_free_pct <= warn_free_pct, {
            message: 'crit_free_pct must not be above warn_free_pct',
            path: ['crit_free_pct'],
          })
          .refine(
            ({ warn_free_gb, crit_free_gb }) =>
              warn_free_gb === undefined || crit_free_gb === undefined || crit_free_gb <= warn_free_gb,
            { message: 'crit_free_gb must not be above warn_free_gb', path: ['crit_free_gb'] },
          ),
        /** A check is down only after this many failed probes in a row; 1 reports every failure. */
        checks: z.object({ down_after: downAfter.default(1) }).prefault({}),
      })
      .prefault({}),
    /** rclone cloud backup (see cloud.ts): off by default; `items` is everything that can ever be synced. */
    cloud_backup: cloudBackupSchema.prefault({}),
    /** Tell the owner about new findings and waiting approvals (notify/). Off by default. */
    notify: notifySchema.prefault({}),
    /** Phase 3: allow Keepwatch to change the lab (each run still needs an approval). Off by default. */
    actions: z
      .object({
        enabled: z.boolean().default(false),
        /** Minutes a plan stays valid for approval. */
        plan_ttl: duration.prefault('30m'),
        /** Plain Linux hosts it may run approved plans on over SSH (actions/ssh-config.ts). */
        ssh: sshActionsSchema.prefault({}),
      })
      .prefault({}),
    /** How long metrics, checks, collector runs and logs are kept. */
    history: historySchema.prefault({}),
    /**
     * Fleet map: an optional YAML or JSON inventory that seeds the editor until the first save, an optional discovery
     * feed (docs/discovery.md) and an optional development feed (docs/fleet-map.md).
     */
    fleet: z
      .strictObject({
        inventory: path.optional(),
        discovery: path.optional(),
        development: path.optional(),
        wyze: path.optional(),
        /** Opens an app's code folder in an editor: a URL template with `{host}` and `{path}`. */
        editor_url: z
          .string()
          .max(300)
          .regex(/^[a-z][a-z0-9+.-]*:[^\s]*\{path\}[^\s]*$/i, 'Use a URL with {path} (and {host})')
          .refine((s) => !/^(javascript|data|vbscript|file):/i.test(s), 'Use an editor URL scheme')
          .optional(),
      })
      .prefault({}),
    /** T3 Code servers whose environments and projects Keepwatch reads (collectors/t3code.ts). Off when empty. */
    t3code: z
      .strictObject({
        interval: duration.prefault('10m'),
        servers: z
          .array(t3ServerSchema)
          .max(10)
          .default([])
          .refine((list) => new Set(list.map((s) => s.id)).size === list.length, 'Give each server its own id'),
      })
      .prefault({}),
    apps: z.array(appInput).default([]),
    /** Findings or hosts to keep out of Needs you and alerts. */
    mutes: z.array(muteConfig).max(500).default([]),
    mcp: z
      .object({
        enabled: z.boolean().default(true),
        tokens_file: path.optional(),
        http_path: z
          .string()
          .regex(/^\/(?:[\w-]+\/)*[\w-]+$/)
          .refine((value) => value !== '/api' && !value.startsWith('/api/'))
          .default('/mcp'),
      })
      .prefault({}),
  })
  // Agent and MCP tokens live in separate files so neither kind can pass for the other.
  .refine(
    ({ mcp, collectors }) => {
      const agent = collectors.keepwatch_agent.tokens_file;
      return !agent || !mcp.tokens_file || resolve(agent) !== resolve(mcp.tokens_file);
    },
    { path: ['collectors', 'keepwatch_agent', 'tokens_file'] },
  );

export type Config = z.infer<typeof configSchema>;
export type AppInput = z.infer<typeof appInput>;
export type AppPatch = z.infer<typeof appPatch>;

export function parseConfig(source: string): Config {
  let value: unknown;
  try {
    value = parse(source);
  } catch {
    throw new Error('Invalid Keepwatch YAML');
  }
  const config = configSchema.safeParse(value ?? {});
  if (!config.success) {
    throw new Error(
      `Invalid Keepwatch config at ${config.error.issues.map((issue) => issue.path.join('.') || 'root').join(', ')}`,
    );
  }
  return config.data;
}

export async function loadConfig(file = process.env.KEEPWATCH_CONFIG ?? './keepwatch.yaml'): Promise<Config> {
  let source: string;
  try {
    source = await readFile(expandHome(file), 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return parseConfig('');
    throw new Error('Cannot read Keepwatch config');
  }
  return parseConfig(source);
}

export async function readSecret(ref: string): Promise<string> {
  try {
    const value = ref.startsWith('env:') ? process.env[ref.slice(4)] : await readFile(expandHome(ref), 'utf8');
    if (value?.trim()) return value.trim();
  } catch {
    throw new Error('Cannot read collector secret');
  }
  throw new Error('Collector secret is empty or missing');
}
