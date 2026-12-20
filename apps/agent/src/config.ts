/**
 * Agent config: a YAML file and/or env. Env wins. The file is KEEPWATCH_AGENT_CONFIG, else `./keepwatch-agent.yaml`;
 * as root it is KEEPWATCH_AGENT_CONFIG or `/etc/keepwatch/agent.yaml`, and only a file root controls is read.
 *
 *   url: https://keepwatch.example.test   # KEEPWATCH_URL
 *   host_id: web-01                       # KEEPWATCH_HOST_ID
 *   token_file: /etc/keepwatch/agent.token # or KEEPWATCH_AGENT_TOKEN (as root: root's, mode 0600)
 *   interval: 60s
 *   tools:                                 # macOS only, optional: absolute paths (as root, root-owned)
 *     smartctl: /opt/homebrew/bin/smartctl
 *   inventory:                             # optional, off by default (see inventory.ts; user_units for root)
 *     units: true
 *     compose_dirs: true
 *     locations: { roots: [~/src, /srv] }
 */
import { existsSync, readFileSync } from 'node:fs';
import { type InventoryConfig, parseInventoryConfig } from './inventory';
import {
  currentPlatform,
  darwinToolDirs,
  type OpenFs,
  type Platform,
  readRootFile,
  rootControlledPath,
  rootSecretPath,
  type ToolPaths,
} from './run';

export interface AgentConfig {
  url: string;
  hostId: string;
  token: string;
  intervalSeconds: number;
}

type Env = Record<string, string | undefined>;
/** Reads a file; undefined when it doesn't exist. `secret` is set for the token file. */
type Read = (file: string, secret?: boolean) => string | undefined;

const readText: Read = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`Cannot read ${file}`);
  }
};

function seconds(value: unknown) {
  if (value === undefined) return 60;
  const match = /^(\d+)\s*([smh]?)$/.exec(String(value).trim());
  const n = match ? Number(match[1]) * ({ s: 1, m: 60, h: 3600 }[match[2] || 's'] ?? 1) : Number.NaN;
  if (!Number.isInteger(n) || n < 10 || n > 86_400) throw new Error('Use an interval from 10s to 24h.');
  return n;
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** The config file when KEEPWATCH_AGENT_CONFIG is unset. As root, never the working directory's. */
export const localConfigFile = './keepwatch-agent.yaml';
export const systemConfigFile = '/etc/keepwatch/agent.yaml';

export interface ConfigTrust {
  /** The agent runs as root: the file must be one only root can change. */
  root?: boolean;
  /** The verified real path of a file only root can change, or undefined. Swappable for tests. */
  controlled?: (file: string) => string | undefined;
  /** As `controlled`, for the token file, which must also be unreadable by group and others. Swappable for tests. */
  secret?: (file: string) => string | undefined;
  exists?: (file: string) => boolean;
  /** How the root reader opens and checks a file (see `readRootFile`). Swappable for tests. */
  files?: OpenFs;
}

const isRoot = () => process.getuid?.() === 0;

/** The reader to use when none is given: as root, one that checks the descriptor it reads (see `readRootFile`). */
const defaultRead = (trust: ConfigTrust): Read =>
  trust.root ? (file, secret) => readRootFile(file, secret, trust.files) : readText;

/**
 * The config file to read, or undefined for none. As root it must be absolute, owned by root and writable by no one
 * else, and so must every directory above it and any symlink on the way: otherwise a user could rewrite the config
 * and pick the tools root runs. The verified real path is what gets read.
 */
export function configFile(env: Env, trust: ConfigTrust = { root: isRoot() }): string | undefined {
  const explicit = text(env.KEEPWATCH_AGENT_CONFIG);
  if (!trust.root) return explicit ?? localConfigFile;
  const file = explicit ?? systemConfigFile;
  if (!file.startsWith('/')) throw new Error('As root, set KEEPWATCH_AGENT_CONFIG to an absolute path.');
  const real = (trust.controlled ?? rootControlledPath)(file);
  if (real) return real;
  if (!(trust.exists ?? existsSync)(file)) return;
  throw new Error(`As root, ${file} and every directory above it must be owned by root and writable only by root.`);
}

function readYaml(env: Env, read: Read, trust: ConfigTrust) {
  const file = configFile(env, trust);
  const source = file ? read(file) : undefined;
  const parsed: unknown = source ? Bun.YAML.parse(source) : {};
  return (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
}

/**
 * `tools` from the config file: absolute paths for the tools macOS keeps outside the system directories (smartctl,
 * docker, socketfilterfw). As root, each must still pass the same root check as a tool found by search. Empty when
 * unset, and on Linux, where the file isn't even read for it.
 */
export function loadTools(
  env: Env = process.env,
  read?: Read,
  trust: ConfigTrust = { root: isRoot() },
  platform: Platform = currentPlatform(),
): ToolPaths {
  if (platform !== 'darwin') return {};
  const tools = readYaml(env, read ?? defaultRead(trust), trust).tools;
  if (tools === undefined || tools === null) return {};
  if (typeof tools !== 'object' || Array.isArray(tools)) throw new Error('tools: use a map of tool name to path.');
  const names = Object.keys(darwinToolDirs);
  return Object.fromEntries(
    Object.entries(tools).map(([name, path]) => {
      if (!names.includes(name)) throw new Error(`tools: only ${names.join(', ')} can be set.`);
      if (typeof path !== 'string' || !/^\/[^\0]*[^/]$/.test(path) || path.split('/').includes('..'))
        throw new Error(`tools: use an absolute path for ${name}.`);
      return [name, path];
    }),
  );
}

/**
 * The token file to read. As root it must be absolute, a file only root can change (as the config is) and readable
 * by no one else: otherwise a user could read the token, or swap in their own. The verified real path gets read.
 * Undefined when it doesn't exist.
 */
export function tokenFile(file: string, trust: ConfigTrust = { root: isRoot() }): string | undefined {
  if (!trust.root) return file;
  if (!file.startsWith('/')) throw new Error('As root, set token_file to an absolute path.');
  const real = (trust.secret ?? rootSecretPath)(file);
  if (real) return real;
  if (!(trust.exists ?? existsSync)(file)) return;
  throw new Error(
    `As root, ${file} must be owned by root and readable only by root (mode 0600), in directories only root can change.`,
  );
}

/**
 * `inventory` from the config file: units, Compose folders and code locations, all off unless set (see
 * inventory.ts). Undefined when off.
 */
export function loadInventory(
  env: Env = process.env,
  read?: Read,
  trust: ConfigTrust = { root: isRoot() },
  platform: Platform = currentPlatform(),
): InventoryConfig | undefined {
  return parseInventoryConfig(readYaml(env, read ?? defaultRead(trust), trust).inventory, platform);
}

export function loadConfig(env: Env = process.env, read?: Read, trust: ConfigTrust = { root: isRoot() }): AgentConfig {
  const reader = read ?? defaultRead(trust);
  const yaml = readYaml(env, reader, trust);

  const url = text(env.KEEPWATCH_URL) ?? text(yaml.url);
  const parsedUrl = url ? URL.parse(url) : null;
  if (!parsedUrl || !/^https?:$/.test(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password)
    throw new Error('Set KEEPWATCH_URL (or url) to the Keepwatch server, e.g. https://keepwatch.example.test.');

  const hostId = text(env.KEEPWATCH_HOST_ID) ?? text(yaml.host_id);
  // The exact host id Keepwatch shows, which may hold `:` (such as `pve:qemu:122`).
  if (!hostId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(hostId))
    throw new Error('Set KEEPWATCH_HOST_ID (or host_id) to the host id the token was made for.');

  const file = text(yaml.token_file);
  const fromFile = () => {
    const real = file ? tokenFile(file, trust) : undefined;
    return real ? text(reader(real, true)) : undefined;
  };
  const token = text(env.KEEPWATCH_AGENT_TOKEN) ?? (file ? fromFile() : text(yaml.token));
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Set KEEPWATCH_AGENT_TOKEN (or token_file) to the token from `cli.ts agent-token add`.');

  return { url: parsedUrl.href.replace(/\/+$/, ''), hostId, token, intervalSeconds: seconds(yaml.interval) };
}
