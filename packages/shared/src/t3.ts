/**
 * T3 Code inventory (the optional `t3code` connector): the environments and projects one or more T3 Code servers
 * know, read over T3's MCP with a read-only token. Never threads or their content.
 */

export interface T3Repository {
  /** e.g. `github.com/owner/name`, the same on every machine. */
  canonicalKey: string;
  displayName?: string;
  /** The repo's root folder on that machine. */
  rootPath?: string;
}

/** One project (one checkout) on one T3 environment. Keyed by (environmentId, projectId). */
export interface T3Project {
  /** The Keepwatch `t3code.servers[].id` it was read through. */
  server: string;
  environmentId: string;
  projectId: string;
  title: string;
  workspaceRoot: string;
  repository?: T3Repository;
  archived?: boolean;
  /** The logical project it belongs to: the repo key, else `environmentId:workspaceRoot`. */
  key: string;
  /** Opens the logical project in T3 Code. */
  link: string;
  /** Opens this checkout; only works in a T3 client connected to its environment. */
  checkoutLink: string;
  /** From an earlier read: its environment couldn't be read in full this time. */
  stale?: boolean;
}

/** Projects T3 Code groups as one: the same repo on several machines, or one folder. */
export interface T3LogicalProject {
  key: string;
  title: string;
  link: string;
  checkouts: T3Project[];
}

export interface T3Environment {
  server: string;
  environmentId: string;
  label?: string;
  os?: string;
  /** The server's own environment, or one reached through its links. */
  local: boolean;
  /** For a linked environment: reachable, unreachable or expired; `truncated` past the page limit. */
  status?: string;
  /** Not read in full this time: its projects are the last read's. */
  stale?: boolean;
  /** ISO 8601, when the link expires. */
  expiresAt?: string;
  /** The Keepwatch host this environment runs on, when known. */
  hostId?: string;
  projects: number;
}

export interface T3Server {
  id: string;
  /** Where links point: `public_url`, else `url`. */
  origin: string;
  /** ISO 8601 of the last good read. */
  readAt?: string;
  /** Short, safe error of the last failed read. */
  error?: string;
  /** ISO 8601, from the token file when it holds `t3 auth session issue --json` output. */
  tokenExpiresAt?: string;
}

/** `GET /api/t3`. */
export interface T3View {
  servers: T3Server[];
  environments: T3Environment[];
  projects: T3LogicalProject[];
}
