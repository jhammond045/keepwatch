/**
 * Assistant: MCP tool switches, call log, notes and clients, kept in `assistant.db` in the data dir. Owner: Builder J.
 * Read tools start on and write tools start off. Inventory proposals await review in the map. Other writes ask the action
 * engine for a run that waits for the owner's approval. Demo mode serves the fixtures (with the owner's switches).
 */

import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DemoSet } from '@keepwatch/fixtures';
import { assistant as demoAssistant } from '@keepwatch/fixtures/actions';
import type {
  Approval,
  AssistantNote,
  AssistantView,
  FleetInventory,
  InventoryProposal,
  McpCall,
  McpClient,
  McpTool,
} from '@keepwatch/shared';
import { listTokens } from './auth';
import type { Config } from './config';
import { DAY } from './time';

/** Every MCP tool and its mode. `notes.add` only writes a note in Keepwatch, so it counts as read. */
export const mcpTools = {
  'inventory.list': 'read',
  'plans.diff': 'read',
  'inventory.propose': 'write',
  'hosts.list': 'read',
  'hosts.get': 'read',
  'metrics.query': 'read',
  'apps.search': 'read',
  'apps.where': 'read',
  'code.unversioned': 'read',
  't3.environments': 'read',
  't3.projects': 'read',
  'monitors.list': 'read',
  'backups.list': 'read',
  'findings.list': 'read',
  'findings.drifts': 'read',
  'collectors.status': 'read',
  'actions.list': 'read',
  'actions.plan': 'read',
  'notes.add': 'read',
  'actions.request': 'write',
  'vm.start': 'write',
  'vm.stop': 'write',
  'vm.snapshot': 'write',
} as const satisfies Record<string, McpTool['mode']>;

export type McpToolName = keyof typeof mcpTools;

const KEEP_CALLS_MS = 7 * DAY * 1000;
const KEEP_NOTES = 200;
const SHOWN = 100;
const secretKey = /pass|secret|token|key|auth|cred|cookie/i;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function short(value: unknown): string {
  if (typeof value === 'string') return clip(value, 40);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return clip(value.map(short).join(', '), 40);
  return value == null ? '' : '{…}';
}

/** Short, redacted summary of tool arguments for the call log: secret-looking keys hidden, long values clipped. */
export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const parts = Object.entries(args).map(([key, value]) => `${key}: ${secretKey.test(key) ? '•••' : short(value)}`);
  return clip(parts.join(' · '), 120);
}

type CallRow = {
  id: string;
  ts: number;
  client: string;
  tool: string;
  args: string;
  duration_ms: number | null;
  result: McpCall['result'];
};
type NoteRow = { id: string; ts: number; text: string; based_on: string; client: string | null };

export class Assistant {
  private readonly db: Database;

  constructor(
    private readonly config: Config,
    options: { dataDir: string; memory?: boolean },
  ) {
    if (!options.memory) mkdirSync(options.dataDir, { recursive: true });
    this.db = new Database(options.memory ? ':memory:' : join(options.dataDir, 'assistant.db'), { strict: true });
    this.db.exec(`
      PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS inventory_queue (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tools (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS calls (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, client TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL,
        duration_ms INTEGER, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS calls_by_ts ON calls(ts);
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, text TEXT NOT NULL, based_on TEXT NOT NULL, client TEXT
      );
    `);
  }

  /** Inventory proposals waiting for review, newest first. */
  inventoryProposals(): InventoryProposal[] {
    return this.db
      .query<{ id: string; at: number; body: string }, []>('SELECT id,at,body FROM inventory_queue ORDER BY at DESC')
      .all()
      .map((r) => {
        const body = JSON.parse(r.body) as Omit<InventoryProposal, 'id' | 'at'>;
        return { ...body, id: r.id, at: new Date(r.at).toISOString() };
      });
  }

  /** Queues a proposal; undefined when 20 already wait, so one client can't fill the database. */
  queueInventory(input: { client: string; message: string; revision: number; inventory: FleetInventory }) {
    const id = randomUUID();
    return this.db
      .transaction(() => {
        const count = this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM inventory_queue').get();
        if (count && count.n >= 20) return;
        this.db.run('INSERT INTO inventory_queue VALUES (?,?,?)', [id, Date.now(), JSON.stringify(input)]);
        return id;
      })
      .immediate();
  }

  /** Demo mode: drop proposals left from an earlier run, since the demo inventory they were made against is gone. */
  clearInventoryProposals() {
    this.db.run('DELETE FROM inventory_queue');
  }

  dismissInventory(id: string) {
    return this.db.run('DELETE FROM inventory_queue WHERE id=?', [id]).changes > 0;
  }

  close() {
    this.db.close();
  }

  private toolNames(set: DemoSet = 'typical'): string[] {
    return this.config.mode === 'demo' ? demoAssistant(set).tools.map(({ name }) => name) : Object.keys(mcpTools);
  }

  private switches() {
    const rows = this.db.query<{ name: string; enabled: number }, []>('SELECT name, enabled FROM tools').all();
    return new Map(rows.map(({ name, enabled }) => [name, enabled === 1]));
  }

  /** Read from the database each time, so a switch flipped in the web reaches a separate stdio process at once. */
  enabled(name: McpToolName): boolean {
    return this.switches().get(name) ?? mcpTools[name] === 'read';
  }

  /** Owner switch. Returns undefined for an unknown tool. */
  setTool(name: string, enabled: boolean, set?: DemoSet, now = Date.now()): McpTool | undefined {
    if (!this.toolNames(set).includes(name)) return;
    this.db
      .query('INSERT INTO tools VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled')
      .run(name, enabled ? 1 : 0);
    return this.view(set, [], now).tools.find((tool) => tool.name === name);
  }

  log(call: Omit<McpCall, 'id' | 'at' | 'args'> & { args: unknown }, now = Date.now()) {
    const insert = this.db.query('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.db.transaction(() => {
      insert.run(
        randomUUID(),
        now,
        clip(call.client, 64),
        call.tool,
        summarizeArgs(call.args),
        call.durationMs === undefined ? null : Math.round(call.durationMs),
        call.result,
      );
      this.db.query('DELETE FROM calls WHERE ts < ?').run(now - KEEP_CALLS_MS);
    })();
  }

  addNote(note: { text: string; basedOn: string[]; client?: string }, now = Date.now()): AssistantNote {
    const saved: AssistantNote = {
      id: randomUUID(),
      at: new Date(now).toISOString(),
      text: note.text,
      basedOn: note.basedOn,
      client: note.client,
    };
    this.db.transaction(() => {
      this.db
        .query('INSERT INTO notes VALUES (?, ?, ?, ?, ?)')
        .run(saved.id, now, saved.text, JSON.stringify(saved.basedOn), saved.client ?? null);
      this.db
        .query('DELETE FROM notes WHERE id IN (SELECT id FROM notes ORDER BY ts DESC LIMIT -1 OFFSET ?)')
        .run(KEEP_NOTES);
    })();
    return saved;
  }

  private clients(since: number): McpClient[] {
    let names: string[] = [];
    try {
      names = this.config.mcp.tokens_file ? listTokens(this.config.mcp.tokens_file) : [];
    } catch {
      // An unreadable tokens file shows no token clients; the HTTP endpoint refuses them anyway.
    }
    const byName = new Map<string, McpClient>(names.map((name) => [name, { name, transport: 'http', calls24h: 0 }]));
    const rows = this.db
      .query<{ client: string; first: number; last: number; day: number }, [number]>(
        'SELECT client, MIN(ts) AS first, MAX(ts) AS last, SUM(ts >= ?) AS day FROM calls GROUP BY client',
      )
      .all(since);
    for (const row of rows) {
      byName.set(row.client, {
        name: row.client,
        transport: row.client === 'stdio' ? 'stdio' : 'http',
        connectedSince: new Date(row.first).toISOString(),
        lastCallAt: new Date(row.last).toISOString(),
        calls24h: row.day,
      });
    }
    return [...byName.values()];
  }

  view(set: DemoSet = 'typical', approvals: Approval[] = [], now = Date.now()): AssistantView {
    const switches = this.switches();
    if (this.config.mode === 'demo') {
      const demo = demoAssistant(set);
      const tools = demo.tools.map((tool) => ({ ...tool, enabled: switches.get(tool.name) ?? tool.enabled }));
      return { ...demo, tools, approvals };
    }
    const since = now - DAY * 1000;
    const counts = new Map(
      this.db
        .query<{ tool: string; n: number }, [number]>(
          'SELECT tool, COUNT(*) AS n FROM calls WHERE ts >= ? GROUP BY tool',
        )
        .all(since)
        .map(({ tool, n }) => [tool, n]),
    );
    const calls = this.db
      .query<CallRow, [number, number]>('SELECT * FROM calls WHERE ts >= ? ORDER BY ts DESC LIMIT ?')
      .all(now - KEEP_CALLS_MS, SHOWN);
    const notes = this.db
      .query<NoteRow, [number]>('SELECT * FROM notes ORDER BY ts DESC LIMIT ?')
      .all(SHOWN)
      .map(
        (row): AssistantNote => ({
          id: row.id,
          at: new Date(row.ts).toISOString(),
          text: row.text,
          basedOn: JSON.parse(row.based_on) as string[],
          client: row.client ?? undefined,
        }),
      );
    return {
      notes,
      clients: this.clients(since),
      tools: Object.entries(mcpTools).map(([name, mode]) => ({
        name,
        mode,
        enabled: switches.get(name) ?? mode === 'read',
        needsApproval: mode === 'write',
        calls24h: counts.get(name) ?? 0,
      })),
      calls: calls.map((row) => ({
        id: row.id,
        at: new Date(row.ts).toISOString(),
        client: row.client,
        tool: row.tool,
        args: row.args,
        durationMs: row.duration_ms ?? undefined,
        result: row.result,
      })),
      approvals,
    };
  }
}
