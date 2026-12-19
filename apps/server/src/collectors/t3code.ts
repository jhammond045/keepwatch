/**
 * T3 Code connector (`t3code`). Reads the environments and projects each configured T3 Code server knows, over T3's
 * own MCP endpoint (`/mcp`) with a read-only `mcp-client` token:
 *
 *   t3 auth session issue --scope orchestration:read --subject mcp-client --label keepwatch --ttl 365d --json
 *
 * Calls only `t3_environment_links`, `t3_environment_read` and `t3_project_list`. One server reaches every
 * environment it is linked to. Thread lists and thread content are never read, stored or exposed. The token file
 * must be readable by its owner only (0600 or 0400) and holds either the bare token or the JSON above, whose
 * `expiresAt` drives the expiry finding.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Finding, HostDetail, T3Environment, T3LogicalProject, T3Project, T3Server } from '@keepwatch/shared';
import { z } from 'zod';
import { expandHome, type T3ServerConfig } from '../config';
import { type Fetch, readCapped, requestFailure, SourceHttpError, SourceRequestError } from './http';
import { type Collector, CollectorError } from './types';

export type { T3ServerConfig };

/* ------------------------------------------------------------- MCP client */

const protocolVersion = '2025-06-18';
const maxResponseBytes = 4 * 1024 * 1024;
const callTimeoutMs = 15_000;

/** What T3 returns, trimmed to what Keepwatch keeps. Unknown fields are dropped. */
const repository = z
  .object({
    canonicalKey: z.string().max(300),
    displayName: z.string().max(300).optional(),
    rootPath: z.string().max(1000).optional(),
    origin: z.object({ canonicalKey: z.string().max(300) }).nullish(),
  })
  .nullish();
const project = z.object({
  id: z.string().min(1).max(300),
  title: z.string().max(300),
  workspaceRoot: z.string().min(1).max(1000),
  repositoryIdentity: repository,
  archivedAt: z.string().nullish(),
  deletedAt: z.string().nullish(),
});
const projectPage = z.object({ projects: z.array(project).max(1000), nextCursor: z.number().int().nullish() });
const links = z.object({
  environmentId: z.string().min(1).max(200),
  links: z
    .array(
      z.object({
        environmentId: z.string().min(1).max(200),
        label: z.string().max(200).nullish(),
        status: z.string().max(40).nullish(),
        expiresAt: z.string().max(40).nullish(),
      }),
    )
    .max(100),
});
const environment = z.object({
  environmentId: z.string().min(1).max(200),
  label: z.string().max(200).nullish(),
  platform: z.object({ os: z.string().max(40).nullish() }).nullish(),
});

const rpcResult = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});
const toolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
});

/** Why a T3 server couldn't be read. `auth`: the token was refused or expired. */
export class T3Error extends CollectorError {
  constructor(
    message: string,
    readonly auth = false,
  ) {
    super(message);
  }
}

/** A streamable-HTTP response is JSON, or SSE whose `data:` lines hold the JSON-RPC messages. */
function rpcMessages(body: string, type: string): unknown[] {
  if (!type.includes('text/event-stream')) return [JSON.parse(body)];
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .flatMap((line) => {
      try {
        return [JSON.parse(line.slice(5))];
      } catch {
        return [];
      }
    });
}

/**
 * A minimal MCP client: initialize, then tool calls on the session. Never sends an `Origin` (T3 refuses browser
 * origins) and never follows redirects. Every failure is a short `T3Error` without bodies, paths or the token.
 */
export class T3Mcp {
  private session?: string;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetcher: Fetch = fetch,
    private readonly signal: AbortSignal = new AbortController().signal,
  ) {}

  private async post(message: object, expectReply: boolean): Promise<unknown> {
    const stop = new AbortController();
    let response: Response;
    try {
      response = await this.fetcher(new URL('/mcp', this.url).href, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': protocolVersion,
          ...(this.session ? { 'mcp-session-id': this.session } : {}),
        },
        body: JSON.stringify(message),
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(callTimeoutMs), stop.signal]),
        redirect: 'error',
      });
    } catch (error) {
      throw new SourceRequestError('T3 Code', requestFailure(error));
    }
    if (response.status === 401 || response.status === 403) {
      stop.abort();
      throw new T3Error(`T3 Code refused the token (HTTP ${response.status})`, true);
    }
    if (!response.ok) {
      stop.abort();
      throw new SourceHttpError('T3 Code', response.status);
    }
    this.session = response.headers.get('mcp-session-id') ?? this.session;
    if (!expectReply) {
      stop.abort();
      return;
    }
    const body = await readCapped(response, maxResponseBytes, callTimeoutMs, { abort: stop });
    if (body === 'too-large' || body === 'timeout') throw new SourceRequestError('T3 Code', body);
    let messages: unknown[];
    try {
      messages = rpcMessages(body, response.headers.get('content-type') ?? '');
    } catch {
      throw new SourceRequestError('T3 Code', 'unexpected');
    }
    const reply = messages
      .map((m) => rpcResult.safeParse(m).data)
      .find((m) => m?.id === (message as { id?: number }).id);
    if (!reply) throw new SourceRequestError('T3 Code', 'unexpected');
    if (reply.error) throw new T3Error('T3 Code MCP call failed');
    return reply.result;
  }

  async connect() {
    await this.post(
      {
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: { protocolVersion, capabilities: {}, clientInfo: { name: 'keepwatch', version: '1' } },
      },
      true,
    );
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
  }

  /** Calls a read tool; the answer is its structured content (or its first text block, parsed). */
  async call<T>(name: string, args: object, schema: z.ZodType<T>): Promise<T> {
    const raw = toolResult.safeParse(
      await this.post(
        { jsonrpc: '2.0', id: this.nextId++, method: 'tools/call', params: { name, arguments: args } },
        true,
      ),
    );
    if (!raw.success) throw new SourceRequestError('T3 Code', 'unexpected');
    if (raw.data.isError) throw new T3Error(`T3 Code refused ${name}`);
    let value = raw.data.structuredContent;
    if (value === undefined) {
      try {
        value = JSON.parse(raw.data.content?.find((c) => c.type === 'text')?.text ?? '');
      } catch {
        throw new SourceRequestError('T3 Code', 'unexpected');
      }
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new SourceRequestError('T3 Code', 'unexpected');
    return parsed.data;
  }
}

/* ----------------------------------------------------------- the token */

export interface T3Token {
  token: string;
  /** Epoch ms, when the file holds the JSON `t3 auth session issue --json` prints. */
  expiresAt?: number;
}

/** One open of a private file: what it is, and at most `max` bytes of it. */
export interface PrivateRead {
  mode: number;
  isFile: boolean;
  size: number;
  text: string;
}

const maxTokenBytes = 8192;

/** Opens the file once, without following a symlink, and reads its mode and contents from that one descriptor. */
async function readOnce(path: string): Promise<PrivateRead> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { mode: info.mode, isFile: false, size: info.size, text: '' };
    const buffer = Buffer.alloc(maxTokenBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { mode: info.mode, isFile: true, size: bytesRead, text: buffer.subarray(0, bytesRead).toString('utf8') };
  } finally {
    await handle.close();
  }
}

/**
 * Reads the token file. It must be a regular file readable by its owner only (0600 or 0400; no group or other bits):
 * it grants read access to every thread on the server. It is opened once, without following a symlink, so the mode
 * checked is the mode of the file read. Errors never name the path.
 */
export async function readT3Token(
  file: string,
  read: (path: string) => Promise<PrivateRead> = readOnce,
): Promise<T3Token> {
  const path = expandHome(file);
  let text: string;
  try {
    const st = await read(path);
    if (!st.isFile) throw new T3Error('T3 Code token file is not a file');
    if (st.mode & 0o077) throw new T3Error('T3 Code token file must be mode 0600');
    if (st.size > maxTokenBytes) throw new T3Error('T3 Code token file has no token');
    text = st.text.trim();
  } catch (error) {
    if (error instanceof T3Error) throw error;
    throw new T3Error('Cannot read the T3 Code token file');
  }
  if (text.startsWith('{')) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new T3Error('T3 Code token file has no token');
    }
    const parsed = z.object({ token: z.string().min(16).max(4096), expiresAt: z.string().optional() }).safeParse(json);
    if (!parsed.success) throw new T3Error('T3 Code token file has no token');
    const expires = parsed.data.expiresAt ? Date.parse(parsed.data.expiresAt) : Number.NaN;
    return { token: parsed.data.token, expiresAt: Number.isFinite(expires) ? expires : undefined };
  }
  if (!/^[\x21-\x7e]{16,4096}$/.test(text)) throw new T3Error('T3 Code token file has no token');
  return { token: text };
}

/* ------------------------------------------------------- keys and links */

/** T3's path normalisation for keys: no trailing slash (but `/` stays). */
const normalize = (path: string) => (path.length > 1 ? path.trim().replace(/\/+$/, '') || '/' : path.trim());

/** `environmentId:workspaceRoot`, T3's key for one checkout. */
export const checkoutKey = (environmentId: string, workspaceRoot: string) =>
  `${environmentId}:${normalize(workspaceRoot)}`;

/**
 * The logical project key T3 Code groups by (and links to), for its `grouping` setting. With the default
 * `repository`, a project in a git repo groups by the repo's canonical key on every machine, and any other project is
 * its own checkout.
 */
export function logicalKey(
  environmentId: string,
  p: Pick<T3Project, 'workspaceRoot' | 'repository'> & { repoKey?: string },
  grouping: T3ServerConfig['grouping'] = 'repository',
) {
  const own = checkoutKey(environmentId, p.workspaceRoot);
  const repo = p.repoKey ?? p.repository?.canonicalKey;
  if (grouping === 'separate' || !repo || repo.includes('\0')) return own;
  if (grouping === 'repository') return repo;
  const root = p.repository?.rootPath ? normalize(p.repository.rootPath) : undefined;
  const ws = normalize(p.workspaceRoot);
  const sub = root && ws.startsWith(`${root}/`) ? ws.slice(root.length + 1) : '';
  return sub ? `${repo}::${sub}` : repo;
}

/** `/projects/<key>` opens a logical project; `checkout` adds the machine and checkout for one copy. */
export function t3Links(origin: string, key: string, environmentId: string, workspaceRoot: string) {
  const base = origin.replace(/\/+$/, '');
  return {
    link: `${base}/projects/${encodeURIComponent(key)}`,
    checkoutLink: `${base}/settings/projects?project=${encodeURIComponent(key)}&machine=${encodeURIComponent(
      environmentId,
    )}&checkout=${encodeURIComponent(checkoutKey(environmentId, workspaceRoot))}`,
  };
}

/* ------------------------------------------------------------- reading */

export interface T3Read {
  server: T3Server;
  environments: Omit<T3Environment, 'hostId'>[];
  projects: T3Project[];
}

export const maxProjectPages = 20;

/** Every page of a project list (at most 20 pages of 200). `complete` is false when pages were left. */
async function allProjects(mcp: T3Mcp, environmentId: string) {
  const out: z.infer<typeof project>[] = [];
  let cursor: number | null | undefined = 0;
  for (let page = 0; page < maxProjectPages && cursor !== null && cursor !== undefined; page++) {
    const result: z.infer<typeof projectPage> = await mcp.call(
      't3_project_list',
      { environmentId, limit: 200, ...(cursor ? { cursor } : {}) },
      projectPage,
    );
    out.push(...result.projects);
    cursor = result.nextCursor;
  }
  return { list: out, complete: cursor === null || cursor === undefined };
}

/** Reads one T3 server: its environment, each linked one that is reachable, and their projects. */
export async function readT3Server(
  config: T3ServerConfig,
  token: T3Token,
  options: { fetcher?: Fetch; signal?: AbortSignal; now?: number } = {},
): Promise<T3Read> {
  const mcp = new T3Mcp(config.url, token.token, options.fetcher, options.signal);
  await mcp.connect();
  const own = await mcp.call('t3_environment_links', {}, links);
  const origin = config.public_url ?? config.url;
  const environments: T3Read['environments'] = [];
  const projects: T3Project[] = [];
  const read = async (environmentId: string, local: boolean, link?: (typeof own.links)[number]) => {
    const info = await mcp
      .call('t3_environment_read', local ? {} : { environmentId }, environment)
      .catch(() => undefined);
    const { list, complete } = await allProjects(mcp, environmentId);
    const live = list.filter((p) => !p.deletedAt);
    environments.push({
      server: config.id,
      environmentId,
      label: info?.label ?? link?.label ?? undefined,
      os: info?.platform?.os ?? undefined,
      local,
      // A list cut off at the page limit is not a complete inventory: T3State keeps the last complete one.
      status: complete ? (link?.status ?? undefined) : 'truncated',
      stale: complete ? undefined : true,
      expiresAt: link?.expiresAt ?? undefined,
      projects: live.length,
    });
    for (const p of live) {
      const repo = p.repositoryIdentity
        ? {
            canonicalKey: p.repositoryIdentity.canonicalKey,
            displayName: p.repositoryIdentity.displayName,
            rootPath: p.repositoryIdentity.rootPath,
          }
        : undefined;
      const key = logicalKey(
        environmentId,
        {
          workspaceRoot: p.workspaceRoot,
          repository: repo,
          repoKey: p.repositoryIdentity?.origin?.canonicalKey ?? undefined,
        },
        config.grouping,
      );
      projects.push({
        server: config.id,
        environmentId,
        projectId: p.id,
        title: p.title,
        workspaceRoot: p.workspaceRoot,
        repository: repo,
        archived: p.archivedAt ? true : undefined,
        key,
        ...t3Links(origin, key, environmentId, p.workspaceRoot),
      });
    }
  };
  await read(own.environmentId, true);
  for (const link of own.links) {
    if (link.status && link.status !== 'reachable') {
      environments.push({
        server: config.id,
        environmentId: link.environmentId,
        label: link.label ?? undefined,
        local: false,
        status: link.status,
        stale: true,
        expiresAt: link.expiresAt ?? undefined,
        projects: 0,
      });
      continue;
    }
    await read(link.environmentId, false, link).catch((error) => {
      if (error instanceof T3Error && error.auth) throw error;
      environments.push({
        server: config.id,
        environmentId: link.environmentId,
        label: link.label ?? undefined,
        local: false,
        status: 'unreadable',
        stale: true,
        projects: 0,
      });
    });
  }
  return {
    server: {
      id: config.id,
      origin,
      readAt: new Date(options.now ?? Date.now()).toISOString(),
      tokenExpiresAt: token.expiresAt ? new Date(token.expiresAt).toISOString() : undefined,
    },
    environments,
    projects,
  };
}

/* ---------------------------------------------------------------- state */

/** What the last reads found, per server. A failed read keeps the last good projects and records the error. */
export class T3State {
  private readonly reads = new Map<string, T3Read>();
  private readonly failures = new Map<string, { error: string; auth: boolean; at: number }>();
  /** Expiry from each token file, kept even when a read fails. */
  readonly tokenExpiry = new Map<string, number>();

  constructor(
    private readonly servers: T3ServerConfig[],
    /** Saves and restores the last good read per server (inventory.db), so a restart keeps the inventory. */
    private readonly persist?: { load(): T3Read[]; save(read: T3Read): void },
  ) {
    for (const read of persist?.load() ?? [])
      if (servers.some((s) => s.id === read.server.id)) this.reads.set(read.server.id, read);
  }

  /**
   * Takes a read. An environment it couldn't read in full (unreachable, expired, unreadable, or cut off at the page
   * limit) keeps the projects the last read had for it, marked stale, rather than losing them.
   */
  ok(fresh: T3Read) {
    const read = carryStale(fresh, this.reads.get(fresh.server.id));
    this.reads.set(read.server.id, read);
    this.failures.delete(read.server.id);
    this.persist?.save(read);
  }

  failed(server: string, error: unknown, now: number) {
    this.failures.set(server, {
      error: error instanceof CollectorError ? error.message : 'T3 Code read failed',
      auth: error instanceof T3Error && error.auth,
      at: now,
    });
  }

  serverStatus(): T3Server[] {
    return this.servers.map((config) => {
      const read = this.reads.get(config.id);
      const failure = this.failures.get(config.id);
      const expires = this.tokenExpiry.get(config.id);
      return {
        id: config.id,
        origin: config.public_url ?? config.url,
        readAt: read?.server.readAt,
        error: failure?.error,
        tokenExpiresAt: expires ? new Date(expires).toISOString() : read?.server.tokenExpiresAt,
      };
    });
  }

  /** Every environment, with the Keepwatch host it runs on when one matches. */
  environments(hosts: Pick<HostDetail, 'id' | 'name'>[] = []): T3Environment[] {
    return [...this.reads.values()].flatMap((read) => {
      const config = this.servers.find((s) => s.id === read.server.id);
      return read.environments.map((env) => ({ ...env, hostId: environmentHost(env, config?.hosts ?? {}, hosts) }));
    });
  }

  /** Every checkout, newest read first per server. */
  projects(): T3Project[] {
    return [...this.reads.values()].flatMap((read) => read.projects);
  }

  /** Logical projects, as T3 Code groups them. */
  logical(): T3LogicalProject[] {
    return groupProjects(this.projects());
  }

  /**
   * Token findings: expiring within 30 days (warn), expired or refused (crit); and, independently, a read that failed
   * for another reason (warn), so an expiry warning never hides a server that can't be read.
   */
  findings(now: number): Finding[] {
    return this.servers.flatMap((config): Finding[] => {
      const failure = this.failures.get(config.id);
      const expires = this.tokenExpiry.get(config.id);
      const base = { id: `t3code:token:${config.id}`, source: 'rule' as const };
      const out: Finding[] = [];
      if (failure?.auth || (expires !== undefined && expires <= now))
        out.push({ ...base, severity: 'crit', title: 'T3 Code token refused', basedOn: ['t3code', config.id] });
      else if (expires !== undefined && expires - now <= 30 * 86_400_000)
        out.push({
          ...base,
          severity: 'warn',
          title: 'T3 Code token expires soon',
          basedOn: ['t3code', config.id, `expires ${new Date(expires).toISOString().slice(0, 10)}`],
        });
      if (failure && !failure.auth)
        out.push({
          ...base,
          id: `t3code:read:${config.id}`,
          severity: 'warn',
          title: 'T3 Code unreadable',
          basedOn: ['t3code', failure.error],
        });
      return out;
    });
  }
}

/** `fresh`, with each stale environment's projects (and count) taken from `previous`, marked stale. */
export function carryStale(fresh: T3Read, previous?: T3Read): T3Read {
  const stale = new Set(fresh.environments.filter((e) => e.stale).map((e) => e.environmentId));
  if (!stale.size || !previous) return fresh;
  const kept = previous.projects.filter((p) => stale.has(p.environmentId)).map((p) => ({ ...p, stale: true }));
  const keptEnvs = new Set(kept.map((p) => p.environmentId));
  const before = new Map(previous.environments.map((e) => [e.environmentId, e]));
  return {
    ...fresh,
    environments: fresh.environments.map((e) => {
      if (!e.stale || !keptEnvs.has(e.environmentId)) return e;
      const old = before.get(e.environmentId);
      return {
        ...e,
        label: e.label ?? old?.label,
        os: e.os ?? old?.os,
        projects: kept.filter((p) => p.environmentId === e.environmentId).length,
      };
    }),
    projects: [...fresh.projects.filter((p) => !keptEnvs.has(p.environmentId)), ...kept],
  };
}

/** Groups checkouts by logical key; the title is the most common one. */
export function groupProjects(projects: T3Project[]): T3LogicalProject[] {
  const groups = new Map<string, T3Project[]>();
  for (const p of projects) groups.set(p.key, [...(groups.get(p.key) ?? []), p]);
  return [...groups.entries()]
    .map(([key, checkouts]) => {
      const titles = new Map<string, number>();
      for (const c of checkouts) titles.set(c.title, (titles.get(c.title) ?? 0) + 1);
      const title = [...titles.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? key;
      return { key, title, link: checkouts[0]?.link ?? '', checkouts };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

/** The Keepwatch host an environment runs on: the `hosts` map, else a host whose id or name is its label. */
export function environmentHost(
  env: Pick<T3Environment, 'environmentId' | 'label'>,
  map: Record<string, string>,
  hosts: Pick<HostDetail, 'id' | 'name'>[],
): string | undefined {
  const mapped = map[env.environmentId] ?? (env.label ? map[env.label] : undefined);
  if (mapped) return mapped;
  const label = env.label?.toLowerCase();
  if (!label) return;
  const matches = hosts.filter((h) => h.id.toLowerCase() === label || h.name.toLowerCase() === label);
  return matches.length === 1 ? matches[0]?.id : undefined;
}

/**
 * Folders to add to an agent's scan roots so it finds the T3 Code projects on its host: the parent of each workspace
 * root that no current root covers (a root is walked two levels down, so the parent finds its siblings too).
 */
export function suggestedRoots(roots: string[] | undefined, workspaceRoots: string[]): string[] {
  const covered = (path: string) =>
    (roots ?? []).some((root) => {
      if (path === root) return true;
      if (!path.startsWith(`${root.replace(/\/+$/, '')}/`)) return false;
      return path.slice(root.length).split('/').filter(Boolean).length <= 2;
    });
  const out = new Set<string>();
  for (const ws of workspaceRoots.map(normalize)) {
    if (covered(ws)) continue;
    const parent = ws.slice(0, ws.lastIndexOf('/')) || '/';
    if (parent !== '/') out.add(parent);
  }
  return [...out].sort();
}

/** One collector for every configured T3 server. Status shows how many projects and environments it found. */
export function t3codeCollector(
  servers: T3ServerConfig[],
  state: T3State,
  options: { intervalSeconds: number; fetcher?: Fetch; readToken?: (file: string) => Promise<T3Token> },
): Collector {
  return {
    id: 't3code',
    name: 'T3 Code',
    kind: 't3code',
    intervalSeconds: options.intervalSeconds,
    run: async (ctx) => {
      const now = ctx.now.getTime();
      const errors: string[] = [];
      for (const config of servers) {
        try {
          const token = await (options.readToken ?? readT3Token)(config.token_file);
          if (token.expiresAt) state.tokenExpiry.set(config.id, token.expiresAt);
          else state.tokenExpiry.delete(config.id);
          state.ok(await readT3Server(config, token, { fetcher: options.fetcher, signal: ctx.signal, now }));
        } catch (error) {
          state.failed(config.id, error, now);
          errors.push(error instanceof CollectorError ? error.message : 'T3 Code read failed');
        }
      }
      const projects = state.projects();
      const items = `${projects.length} projects in ${state.environments().length} environments`;
      if (errors.length === servers.length && servers.length) throw new CollectorError(errors[0]);
      const truncated = state.environments().some((e) => e.status === 'truncated');
      return {
        items,
        warning:
          errors[0] ?? (truncated ? 'T3 Code project list over the page limit; last complete list kept' : undefined),
      };
    },
  };
}
