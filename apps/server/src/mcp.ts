import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import metadata from '../package.json';
import { type ActionEngine, ActionError } from './actions/engine';
import { runbookIdSchema } from './actions/types';
import { matchApps, whereApp } from './app-where';
import { type Assistant, type McpToolName, mcpTools } from './assistant';
import type { Config } from './config';
import { inventorySchema, validateInventory } from './fleet';
import { inventoryDocument, planDiff } from './inventory-reviews';
import { maxInventoryBytes } from './store/inventory';
import type { Keepwatch } from './store/snapshot';

/** What MCP reads from the store. The `Keepwatch` store satisfies it; tests pass a fake action engine. */
export type McpLab = Pick<Keepwatch, 'read' | 'host' | 'metrics' | 'drifts'> & {
  inventory?: Keepwatch['inventory'];
  t3?: Keepwatch['t3'];
  /** For absolute Keepwatch links and the editor URL in `apps.where`. */
  config?: { server: Pick<Config['server'], 'public_url'>; fleet: Pick<Config['fleet'], 'editor_url'> };
  actions: Pick<ActionEngine, 'view' | 'plan' | 'run'>;
};

export interface McpOptions {
  /** Switches and call log. Without one, read tools run unlogged and write tools stay off. */
  assistant?: Assistant;
  /** Bearer token label for HTTP, "stdio" for stdio. */
  client?: string;
  /** The passive stdio transport exposes inventory reads only. */
  inventoryReadOnly?: boolean;
  /** Called after each logged call (the web refreshes its call log). */
  onCall?: () => void;
}

const id = z.string().min(1).max(200);
const none = z.object({}).strict();
const params = z
  .record(z.string(), z.union([z.string().max(2000), z.number(), z.array(z.string().max(200)).max(50)]))
  .default({});
const result = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const failure = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });
const waiting = 'Waiting for the owner to approve it in Keepwatch. Nothing has changed yet.';

/** Write tools: start/snapshot only add; anything that can stop a guest or run a runbook is destructive. */
const destructive: Partial<Record<McpToolName, boolean>> = {
  'inventory.propose': false,
  'actions.request': true,
  'vm.stop': true,
  'vm.start': false,
  'vm.snapshot': false,
};

function annotations(name: McpToolName): ToolAnnotations {
  if (name === 'notes.add') return { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  if (mcpTools[name] === 'read') return { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  return {
    readOnlyHint: false,
    destructiveHint: destructive[name] ?? true,
    idempotentHint: false,
    openWorldHint: false,
  };
}

export function createMcp(watch: McpLab, options: McpOptions = {}) {
  const { assistant } = options;
  const client = options.client ?? 'stdio';
  const server = new McpServer({ name: 'keepwatch', version: metadata.version });

  /** Refuse switched-off tools and log every call (args redacted by the assistant). */
  const guard =
    <T>(name: McpToolName, handler: (args: T) => CallToolResult | Promise<CallToolResult>) =>
    async (args: T): Promise<CallToolResult> => {
      const started = performance.now();
      const enabled = assistant ? assistant.enabled(name) : mcpTools[name] === 'read';
      let outcome: CallToolResult;
      try {
        outcome = enabled ? await handler(args) : failure('Tool is switched off in Keepwatch');
      } catch (error) {
        outcome = failure(error instanceof ActionError ? error.message : 'Tool failed');
      }
      assistant?.log({
        client,
        tool: name,
        args,
        durationMs: performance.now() - started,
        result: !enabled ? 'denied' : outcome.isError ? 'error' : mcpTools[name] === 'write' ? 'waiting' : 'ok',
      });
      if (assistant) options.onCall?.();
      return outcome;
    };

  /** Every runbook write ends here: the engine records an assistant run that waits for the owner's approval. */
  const request = async (planId: string) => {
    const run = await watch.actions.run(planId, 'assistant', client);
    return { run, message: waiting };
  };
  const planAndRequest = async (input: Parameters<McpLab['actions']['plan']>[0]) => {
    const plan = await watch.actions.plan(input);
    if (plan.blockers?.length) return failure(`Plan blocked: ${plan.blockers.join('; ')}`);
    return result({ plan, ...(await request(plan.id)) });
  };

  server.registerTool(
    'inventory.list',
    {
      description:
        'Read the fleet map inventory document and its revision. Set observations to also get what discovery saw on the network (names, addresses, MACs). Device IDs are Keepwatch host IDs. A device claims an observation by listing its ID in device.sources. Preserve existing fields when proposing a change.',
      inputSchema: z.strictObject({ observations: z.boolean().default(false) }),
      annotations: annotations('inventory.list'),
    },
    guard('inventory.list', async ({ observations }) => {
      if (!watch.inventory) return failure('Inventory unavailable');
      if (!observations) {
        const { revision, inventory, warnings } = await watch.inventory.current();
        return result({ revision, inventory: inventoryDocument(inventory), warnings });
      }
      const state = await watch.inventory.state(false);
      return result({
        revision: state.revision,
        inventory: inventoryDocument(state),
        observations: state.observations,
        warnings: state.warnings,
      });
    }),
  );
  server.registerTool(
    'plans.diff',
    {
      description:
        'Preview proposed device, application and connection changes in the current inventory. No changes are applied.',
      inputSchema: none,
      annotations: annotations('plans.diff'),
    },
    guard('plans.diff', async () => {
      if (!watch.inventory) return failure('Inventory unavailable');
      const { revision, inventory, warnings } = await watch.inventory.current();
      return result({ revision, ...planDiff(inventory), warnings });
    }),
  );
  server.registerTool(
    'inventory.propose',
    {
      description:
        'Submit an entire edited inventory.list document for owner review. Reuse the current revision and all unchanged fields. To merge devices, move their source IDs, update references and remove the duplicate. Use applications for service groups and locations for rooms. This changes no infrastructure.',
      inputSchema: z.strictObject({
        revision: z.number().int().positive(),
        message: z.string().trim().min(1).max(160),
        inventory: inventorySchema.extend({
          devices: inventorySchema.shape.devices.removeDefault(),
          applications: inventorySchema.shape.applications.removeDefault(),
        }),
      }),
      annotations: annotations('inventory.propose'),
    },
    guard('inventory.propose', async ({ revision, message, inventory }) => {
      if (options.inventoryReadOnly) return failure('Submit inventory proposals over authenticated HTTP MCP.');
      if (!assistant || !watch.inventory) return failure('Inventory unavailable');
      // The stored revision only: a proposal check never reads the feeds.
      if ((await watch.inventory.current()).revision !== revision)
        return failure('Inventory changed. Read inventory.list again.');
      try {
        validateInventory(inventory);
      } catch {
        return failure('Invalid inventory. Check IDs, references, associations and uplinks.');
      }
      if (Buffer.byteLength(JSON.stringify(inventory)) > maxInventoryBytes) return failure('Inventory too large');
      const proposalId = assistant.queueInventory({ client, revision, message, inventory });
      return proposalId
        ? result({ proposalId, message: waiting })
        : failure('Review queue full. Ask the owner to review pending changes.');
    }),
  );
  server.registerTool(
    'hosts.list',
    {
      description: 'List hosts and virtual guests with their current status.',
      inputSchema: none,
      annotations: annotations('hosts.list'),
    },
    guard('hosts.list', () => result(watch.read().hosts)),
  );

  server.registerTool(
    'hosts.get',
    {
      description: 'Get one host, including storage, pending changes and history.',
      inputSchema: z.object({ id }),
      annotations: annotations('hosts.get'),
    },
    guard('hosts.get', ({ id }) => {
      const host = watch.host(id);
      return host ? result(host) : failure('Host not found');
    }),
  );

  server.registerTool(
    'metrics.query',
    {
      description: 'Read recent samples for a host (cpu, memoryPct, diskPct), a monitor (latencyMs), or lab (hostsUp).',
      inputSchema: z
        .object({
          hostId: id,
          metric: z.enum(['cpu', 'memoryPct', 'diskPct', 'latencyMs', 'hostsUp']),
          resolution: z.enum(['minute', 'hour', 'day']).default('hour'),
          samples: z.number().int().min(1).max(2880).default(24),
        })
        .refine(
          ({ resolution, samples }) => samples <= (resolution === 'day' ? 730 : resolution === 'hour' ? 2160 : 2880),
        ),
      annotations: annotations('metrics.query'),
    },
    guard('metrics.query', ({ hostId, metric, resolution, samples }) => {
      const steps = { minute: 60, hour: 3600, day: 86400 } as const;
      return result(watch.metrics(hostId, metric, steps[resolution], samples));
    }),
  );

  server.registerTool(
    'apps.search',
    {
      description:
        'Search launcher apps by name, group, host, port or URL. With applications: true, also search Fleet map apps by name, alias, unit or container, code folder or T3 Code title: launcher apps then carry the Fleet map app they belong to, and the Fleet map apps that matched follow with kind "application" (ids and hosts, never folders; use apps.where for one app\'s details).',
      inputSchema: z.object({
        query: z.string().trim().max(200).default(''),
        applications: z.boolean().default(false),
      }),
      annotations: annotations('apps.search'),
    },
    guard('apps.search', ({ query, applications }) => {
      const term = query.toLowerCase();
      const snapshot = watch.read();
      const named = (app: (typeof snapshot.apps.apps)[number]) =>
        [
          app.name,
          app.group,
          app.hostId,
          snapshot.hosts.find(({ id }) => id === app.hostId)?.name,
          app.port?.toString(),
          ...app.urls.map(({ url }) => url),
        ].some((value) => value?.toLowerCase().includes(term));
      // The original shape, for existing clients: launcher apps only, as they are.
      if (!applications) return result(snapshot.apps.apps.filter(named));
      const fleet = snapshot.fleetApps?.apps ?? [];
      const matched = matchApps(fleet, query);
      const linked = new Set(matched.flatMap((a) => (a.appId ? [a.appId] : [])));
      const launchers = snapshot.apps.apps
        .filter((app) => linked.has(app.id) || named(app))
        .map((app) => {
          const owner = fleet.find((a) => a.appId === app.id);
          return owner ? { ...app, application: owner.id } : app;
        });
      return result([
        ...launchers,
        // No folders here: paths come only from apps.where and t3.projects.
        ...matched.map((a) => ({
          kind: 'application' as const,
          id: a.id,
          name: a.name,
          aliases: a.aliases,
          appId: a.appId,
          hosts: [...new Set(a.deployments.flatMap((d) => d.hosts.map((h) => h.hostId)))],
          code: a.code.map((c) => ({ role: c.role, state: c.state })),
        })),
      ]);
    }),
  );

  server.registerTool(
    'apps.where',
    {
      description:
        'Where a Fleet map app lives: its code (each copy with host, path, branch, last commit, uncommitted changes, and links to open it in T3 Code, an editor or over SSH), its deployments with components and endpoints on each host, the monitors that watch it, log commands and Keepwatch log pages, and recent moves. Give its id, name, alias, a unit, folder or T3 title. Read-only.',
      inputSchema: z.strictObject({ app: z.string().trim().min(1).max(200) }),
      annotations: annotations('apps.where'),
    },
    guard('apps.where', ({ app }) => {
      const snapshot = watch.read();
      const fleet = snapshot.fleetApps?.apps ?? [];
      const term = app.toLowerCase();
      const exact = fleet.filter((a) => [a.id, a.name, ...a.aliases].some((n) => n.toLowerCase() === term));
      const found = exact.length ? exact : matchApps(fleet, app);
      if (!found.length) return failure('No Fleet map app matches');
      const options = {
        publicUrl: watch.config?.server.public_url,
        editorUrl: watch.config?.fleet.editor_url ?? snapshot.fleetApps?.editorUrl,
      };
      return result(
        found.slice(0, 5).map((a) =>
          whereApp(
            a,
            snapshot.apps.apps.find((l) => l.id === a.appId),
            options,
          ),
        ),
      );
    }),
  );

  server.registerTool(
    'code.unversioned',
    {
      description:
        'Projects that are not safely in version control: T3 Code projects and Fleet map apps\' source code whose folder is not a git repo (reason "not-git") or is a repo with no remote (reason "no-remote"), each with host, path, T3 Code title and link, app id and when it was last seen. Folders no agent scan covers are listed apart under "unknown"; folders the owner marked as intentionally unversioned are left out (their count is given). Deploy and data folders are never listed. Read-only: this tool changes nothing. To fix one, first check with the owner that it should be versioned, then on that host: `git init` (for not-git), add a `.gitignore` that leaves out secrets, build output and dependencies, commit, create a remote repository and push to it. If it should stay unversioned, the owner can add it to the Fleet map\'s unversionedIgnore.',
      inputSchema: z.strictObject({
        host: z.string().trim().max(200).optional(),
        unknown: z.boolean().default(false),
      }),
      annotations: annotations('code.unversioned'),
    },
    guard('code.unversioned', ({ host, unknown }) => {
      const state = watch.read().fleetApps?.unversioned ?? { items: [], unknown: [], ignored: [] };
      const here = <T extends { hostId?: string; environmentId?: string }>(list: T[]) =>
        host ? list.filter((i) => (i.hostId ?? i.environmentId) === host) : list;
      return result({
        items: here(state.items),
        ...(unknown ? { unknown: here(state.unknown) } : { unknownCount: here(state.unknown).length }),
        ignoredCount: here(state.ignored).length,
      });
    }),
  );

  server.registerTool(
    't3.environments',
    {
      description:
        'T3 Code servers and environments Keepwatch reads (the t3code connector): id, label, OS, link status and the Keepwatch host each runs on. No threads.',
      inputSchema: none,
      annotations: annotations('t3.environments'),
    },
    guard('t3.environments', () => {
      if (!watch.t3) return failure('T3 Code inventory unavailable');
      return result({ servers: watch.t3.serverStatus(), environments: watch.t3.environments(watch.read().details) });
    }),
  );
  server.registerTool(
    't3.projects',
    {
      description:
        'T3 Code projects grouped as T3 groups them (by repo, else folder), each with its checkouts (environment, project id, workspace root, repo) and an "Open in T3 Code" link. Filter by a title, repo or path substring. No threads.',
      inputSchema: z.strictObject({ query: z.string().trim().max(200).default('') }),
      annotations: annotations('t3.projects'),
    },
    guard('t3.projects', ({ query }) => {
      if (!watch.t3) return failure('T3 Code inventory unavailable');
      const term = query.toLowerCase();
      return result(
        watch.t3
          .logical()
          .filter((p) =>
            [p.key, p.title, ...p.checkouts.flatMap((c) => [c.title, c.workspaceRoot])].some((v) =>
              v.toLowerCase().includes(term),
            ),
          ),
      );
    }),
  );

  server.registerTool(
    'monitors.list',
    {
      description: 'List uptime monitors and recent drifts.',
      inputSchema: none,
      annotations: annotations('monitors.list'),
    },
    guard('monitors.list', () => result(watch.read().monitors)),
  );

  server.registerTool(
    'backups.list',
    {
      description: 'List backup coverage, recent job runs and destinations.',
      inputSchema: none,
      annotations: annotations('backups.list'),
    },
    guard('backups.list', () => result(watch.read().backups)),
  );

  server.registerTool(
    'findings.list',
    {
      description:
        'List current findings and their evidence. With muted: true, list the mutes and the findings they hide instead.',
      inputSchema: z.object({ severity: z.enum(['info', 'warn', 'crit']).optional(), muted: z.boolean().optional() }),
      annotations: annotations('findings.list'),
    },
    guard('findings.list', ({ severity, muted }) => {
      const bySeverity = <T extends { severity: string }>(list: T[]) =>
        list.filter((finding) => !severity || finding.severity === severity);
      const { findings, mutes } = watch.read();
      return result(muted ? { mutes: mutes.mutes, findings: bySeverity(mutes.findings) } : bySeverity(findings));
    }),
  );

  server.registerTool(
    'findings.drifts',
    {
      description: 'List disk, volume, pool and memory trends: value now, change per day and days to the threshold.',
      inputSchema: none,
      annotations: annotations('findings.drifts'),
    },
    guard('findings.drifts', () => result(watch.drifts())),
  );

  server.registerTool(
    'collectors.status',
    {
      description: 'Report collector health and the last collection result.',
      inputSchema: none,
      annotations: annotations('collectors.status'),
    },
    guard('collectors.status', () => result(watch.read().collectors)),
  );

  server.registerTool(
    'actions.list',
    {
      description: 'List runbooks Keepwatch can run, pending changes, recent runs and whether actions are enabled.',
      inputSchema: none,
      annotations: annotations('actions.list'),
    },
    guard('actions.list', () => result(watch.actions.view())),
  );

  server.registerTool(
    'actions.plan',
    {
      description: 'Preview a runbook on one host: the exact steps, risk and blockers. Changes nothing.',
      inputSchema: z.object({ runbookId: runbookIdSchema, hostId: id, params }),
      annotations: annotations('actions.plan'),
    },
    guard('actions.plan', async (input) => result(await watch.actions.plan(input))),
  );

  server.registerTool(
    'notes.add',
    {
      description: 'Leave a short note for the owner on the Assistant page. Changes nothing in the lab.',
      inputSchema: z.object({
        text: z.string().trim().min(1).max(120),
        basedOn: z.array(z.string().min(1).max(200)).max(10).default([]),
      }),
      annotations: annotations('notes.add'),
    },
    guard('notes.add', ({ text, basedOn }) =>
      assistant ? result(assistant.addNote({ text, basedOn, client })) : failure('Notes are not available here'),
    ),
  );

  server.registerTool(
    'actions.request',
    {
      description:
        'Ask the owner to run a plan from actions.plan. Nothing runs until the owner approves it in Keepwatch.',
      inputSchema: z.object({ planId: id }),
      annotations: annotations('actions.request'),
    },
    guard('actions.request', async ({ planId }) => result(await request(planId))),
  );

  server.registerTool(
    'vm.start',
    {
      description: 'Plan starting a stopped guest and ask the owner to approve it.',
      inputSchema: z.object({ hostId: id }),
      annotations: annotations('vm.start'),
    },
    guard('vm.start', ({ hostId }) => planAndRequest({ runbookId: 'start-guest', hostId, params: {} })),
  );

  server.registerTool(
    'vm.stop',
    {
      description: 'Plan shutting down a running guest and ask the owner to approve it. force adds a hard stop.',
      inputSchema: z.object({ hostId: id, force: z.boolean().default(false) }),
      annotations: annotations('vm.stop'),
    },
    guard('vm.stop', ({ hostId, force }) =>
      planAndRequest({ runbookId: 'stop-guest', hostId, params: { force: force ? 'yes' : 'no' } }),
    ),
  );

  server.registerTool(
    'vm.snapshot',
    {
      description: 'Plan a Keepwatch snapshot of a guest and ask the owner to approve it.',
      inputSchema: z.object({ hostId: id }),
      annotations: annotations('vm.snapshot'),
    },
    guard('vm.snapshot', ({ hostId }) => planAndRequest({ runbookId: 'snapshot', hostId, params: {} })),
  );

  return server;
}

export async function handleMcpHttp(watch: McpLab, request: Request, options: McpOptions = {}) {
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const server = createMcp(watch, { client: 'http', ...options });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
