import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApi } from '../src/api';
import {
  checkoutKey,
  environmentHost,
  groupProjects,
  logicalKey,
  maxProjectPages,
  readT3Server,
  readT3Token,
  suggestedRoots,
  T3Error,
  T3State,
  t3codeCollector,
  t3Links,
} from '../src/collectors/t3code';
import { parseConfig, t3ServerSchema } from '../src/config';
import { createMcp } from '../src/mcp';
import { InventoryStore } from '../src/store/inventory';
import { Keepwatch } from '../src/store/snapshot';

const dir = mkdtempSync(join(tmpdir(), 'kw-t3-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const token = 'kw-test-token-0123456789abcdef';
const local = 'env-local-0001';
const linked = 'env-linked-0002';
const expired = 'env-expired-0003';

/** Projects per environment, shaped like T3 Code 0.1's `t3_project_list`. */
const projects: Record<string, object[]> = {
  [local]: [
    {
      id: 'p-tasks',
      title: 'tasks',
      workspaceRoot: '/home/dev/src/tasks/',
      repositoryIdentity: {
        canonicalKey: 'git.example.test/lab/tasks',
        displayName: 'lab/tasks',
        rootPath: '/home/dev/src/tasks',
        locator: { source: 'git-remote', remoteUrl: 'https://git.example.test/lab/tasks.git' },
      },
      scripts: [{ name: 'secret-ish', command: 'never stored' }],
      archivedAt: null,
      deletedAt: null,
    },
    { id: 'mcp:p-notes', title: 'notes', workspaceRoot: '/home/dev/.t3/projects/notes', repositoryIdentity: null },
    { id: 'p-gone', title: 'gone', workspaceRoot: '/home/dev/gone', deletedAt: '2026-01-01T00:00:00Z' },
  ],
  [linked]: [
    {
      id: 'p-tasks-2',
      title: 'tasks-copy',
      workspaceRoot: '/Users/dev/work/tasks',
      repositoryIdentity: { canonicalKey: 'git.example.test/lab/tasks', rootPath: '/Users/dev/work/tasks' },
    },
  ],
};

interface Seen {
  tools: string[];
  origins: (string | null)[];
  sessions: (string | null)[];
}

/** A fake T3 Code MCP server: bearer auth, a session header, JSON or SSE replies, and pages of projects. */
function fakeT3(options: { sse?: boolean; status?: number; linkedStatus?: string; endless?: boolean } = {}) {
  const seen: Seen = { tools: [], origins: [], sessions: [] };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      seen.origins.push(request.headers.get('origin'));
      if (options.status) return new Response('{"error":"nope"}', { status: options.status });
      if (new URL(request.url).pathname !== '/mcp') return new Response('', { status: 404 });
      if (request.headers.get('authorization') !== `Bearer ${token}`)
        return Response.json({ error: 'invalid_mcp_credential' }, { status: 401 });
      const message = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> };
      seen.sessions.push(request.headers.get('mcp-session-id'));
      if (message.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
        return options.sse
          ? new Response(`event: message\ndata: ${body}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
          : new Response(body, { headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } });
      };
      if (message.method === 'initialize')
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-06-18', capabilities: {} },
          }),
          { headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } },
        );
      const name = String(message.params?.name);
      const args = (message.params?.arguments ?? {}) as { environmentId?: string; cursor?: number };
      seen.tools.push(`${name}:${args.environmentId ?? ''}:${args.cursor ?? 0}`);
      const tool = (value: unknown) => reply({ content: [{ type: 'text', text: JSON.stringify(value) }] });
      if (name === 't3_environment_links')
        return reply({
          structuredContent: {
            environmentId: local,
            links: [
              {
                environmentId: linked,
                label: 'laptop',
                status: options.linkedStatus ?? 'reachable',
                access: 'full-access',
              },
              { environmentId: expired, label: 'old', status: 'expired' },
            ],
          },
        });
      if (name === 't3_environment_read')
        return tool({
          environmentId: args.environmentId ?? local,
          label: args.environmentId ? 'laptop' : 'studio',
          platform: { os: 'linux' },
        });
      if (name === 't3_project_list') {
        const list = projects[args.environmentId ?? local] ?? [];
        // A linked environment whose list never ends: past the page limit.
        if (options.endless && args.environmentId === linked)
          return tool({ projects: list, nextCursor: (args.cursor ?? 0) + 1 });
        // Two pages for the local environment, to cover the cursor.
        if (args.environmentId === local && !args.cursor) return tool({ projects: list.slice(0, 1), nextCursor: 1 });
        return tool({ projects: args.environmentId === local ? list.slice(1) : list, nextCursor: null });
      }
      return reply({ isError: true, content: [{ type: 'text', text: 'capability_denied' }] });
    },
  });
  return { server, seen, url: `http://127.0.0.1:${server.port}` };
}

const config = (url: string, patch: object = {}) =>
  t3ServerSchema.parse({
    id: 'home',
    url,
    token_file: join(dir, 't3.token'),
    public_url: 'https://t3.example.test',
    ...patch,
  });

let fake: ReturnType<typeof fakeT3>;
beforeAll(() => {
  fake = fakeT3();
});
afterAll(() => fake.server.stop(true));

test('reads every environment over MCP, never sends an Origin, and never calls a thread tool', async () => {
  const read = await readT3Server(config(fake.url), { token });
  expect(fake.seen.origins.every((o) => o === null)).toBe(true);
  expect(fake.seen.sessions.slice(1).every((s) => s === 'sess-1')).toBe(true);
  expect(fake.seen.tools.some((t) => t.includes('thread'))).toBe(false);
  expect(fake.seen.tools).toContain(`t3_project_list:${local}:1`);
  expect(read.environments).toEqual([
    {
      server: 'home',
      environmentId: local,
      label: 'studio',
      os: 'linux',
      local: true,
      status: undefined,
      expiresAt: undefined,
      projects: 2,
    },
    {
      server: 'home',
      environmentId: linked,
      label: 'laptop',
      os: 'linux',
      local: false,
      status: 'reachable',
      expiresAt: undefined,
      projects: 1,
    },
    {
      server: 'home',
      environmentId: expired,
      label: 'old',
      local: false,
      status: 'expired',
      stale: true,
      expiresAt: undefined,
      projects: 0,
    },
  ]);
  expect(read.projects.map((p) => [p.environmentId, p.projectId, p.key])).toEqual([
    [local, 'p-tasks', 'git.example.test/lab/tasks'],
    [local, 'mcp:p-notes', `${local}:/home/dev/.t3/projects/notes`],
    [linked, 'p-tasks-2', 'git.example.test/lab/tasks'],
  ]);
  expect(read.projects[0]?.link).toBe('https://t3.example.test/projects/git.example.test%2Flab%2Ftasks');
  expect(JSON.stringify(read)).not.toContain('never stored');
  expect(JSON.stringify(read)).not.toContain(token);
});

test('SSE replies work the same', async () => {
  const sse = fakeT3({ sse: true });
  try {
    const read = await readT3Server(config(sse.url), { token });
    expect(read.projects).toHaveLength(3);
  } finally {
    sse.server.stop(true);
  }
});

test('a refused token is an auth error with a short message; other failures stay generic', async () => {
  await expect(readT3Server(config(fake.url), { token: 'wrong-token-0123456789' })).rejects.toMatchObject({
    auth: true,
    message: 'T3 Code refused the token (HTTP 401)',
  });
  const broken = fakeT3({ status: 500 });
  try {
    await expect(readT3Server(config(broken.url), { token })).rejects.toThrow('T3 Code returned HTTP 500');
  } finally {
    broken.server.stop(true);
  }
  await expect(readT3Server(config('http://127.0.0.1:1'), { token })).rejects.toThrow(/^T3 Code /);
});

test('the token file must be 0600; it holds a bare token or the issue JSON with its expiry', async () => {
  const file = join(dir, 't3.token');
  writeFileSync(file, `${token}\n`);
  chmodSync(file, 0o644);
  await expect(readT3Token(file)).rejects.toThrow('mode 0600');
  chmodSync(file, 0o600);
  expect(await readT3Token(file)).toEqual({ token });
  writeFileSync(file, JSON.stringify({ sessionId: 's', token, expiresAt: '2027-01-01T00:00:00.000Z', scopes: [] }));
  expect(await readT3Token(file)).toEqual({ token, expiresAt: Date.parse('2027-01-01T00:00:00.000Z') });
  writeFileSync(file, '{"nothing": true}');
  await expect(readT3Token(file)).rejects.toThrow('has no token');
  await expect(readT3Token(join(dir, 'missing'))).rejects.toThrow('Cannot read the T3 Code token file');
  await expect(readT3Token(dir)).rejects.toThrow('not a file');
  // 0400 is owner-only too.
  writeFileSync(file, `${token}\n`);
  chmodSync(file, 0o400);
  expect(await readT3Token(file)).toEqual({ token });
  chmodSync(file, 0o600);
  // One open, no symlink: the mode checked is the file read.
  symlinkSync(file, join(dir, 't3.link'));
  await expect(readT3Token(join(dir, 't3.link'))).rejects.toThrow('Cannot read the T3 Code token file');
  writeFileSync(file, 'x'.repeat(10_000));
  await expect(readT3Token(file)).rejects.toThrow('has no token');
});

test('an unreachable linked environment keeps its last projects, marked stale', async () => {
  const good = fakeT3();
  const down = fakeT3({ linkedStatus: 'unreachable' });
  try {
    const state = new T3State([config(good.url)]);
    state.ok(await readT3Server(config(good.url), { token }));
    expect(state.projects().filter((p) => p.environmentId === linked)).toHaveLength(1);
    state.ok(await readT3Server(config(down.url), { token }));
    const kept = state.projects().filter((p) => p.environmentId === linked);
    expect(kept).toMatchObject([{ projectId: 'p-tasks-2', stale: true }]);
    expect(state.environments().find((e) => e.environmentId === linked)).toMatchObject({
      status: 'unreachable',
      stale: true,
      projects: 1,
      label: 'laptop',
    });
    // Back online: fresh again.
    state.ok(await readT3Server(config(good.url), { token }));
    expect(state.projects().find((p) => p.environmentId === linked)?.stale).toBeUndefined();
  } finally {
    good.server.stop(true);
    down.server.stop(true);
  }
});

test('a project list past the page limit is reported, and the last complete one kept', async () => {
  const good = fakeT3();
  const endless = fakeT3({ endless: true });
  try {
    const servers = [config(good.url)];
    const state = new T3State(servers);
    state.ok(await readT3Server(config(good.url), { token }));
    const read = await readT3Server(config(endless.url), { token });
    expect(read.environments.find((e) => e.environmentId === linked)).toMatchObject({
      status: 'truncated',
      stale: true,
    });
    expect(endless.seen.tools.filter((t) => t.startsWith(`t3_project_list:${linked}`))).toHaveLength(maxProjectPages);
    state.ok(read);
    expect(state.projects().filter((p) => p.environmentId === linked)).toMatchObject([{ stale: true }]);
    const collector = t3codeCollector([config(endless.url)], state, {
      intervalSeconds: 600,
      readToken: async () => ({ token }),
    });
    const ctx = { now: new Date(), signal: new AbortController().signal, hosts: () => [], apps: () => [] };
    expect((await collector.run(ctx)).warning).toContain('page limit');
  } finally {
    good.server.stop(true);
    endless.server.stop(true);
  }
});

test('an expiry warning never hides a server that cannot be read', () => {
  const servers = [config('http://127.0.0.1:1')];
  const state = new T3State(servers);
  const now = Date.parse('2026-12-01T00:00:00Z');
  state.tokenExpiry.set('home', now + 5 * 86_400_000);
  state.failed('home', new T3Error('T3 Code returned HTTP 500'), now);
  expect(state.findings(now).map((f) => f.title)).toEqual(['T3 Code token expires soon', 'T3 Code unreadable']);
});

test('logical keys follow the grouping setting, and links encode them', () => {
  const p = {
    workspaceRoot: '/src/mono/web/',
    repository: { canonicalKey: 'git.example.test/lab/mono', rootPath: '/src/mono' },
  };
  expect(checkoutKey('e1', '/src/mono/web/')).toBe('e1:/src/mono/web');
  expect(logicalKey('e1', p)).toBe('git.example.test/lab/mono');
  expect(logicalKey('e1', p, 'repository_path')).toBe('git.example.test/lab/mono::web');
  expect(logicalKey('e1', p, 'separate')).toBe('e1:/src/mono/web');
  expect(logicalKey('e1', { ...p, repoKey: 'git.example.test/up/mono' })).toBe('git.example.test/up/mono');
  expect(logicalKey('e1', { workspaceRoot: '/x' })).toBe('e1:/x');
  expect(t3Links('https://t3.example.test/', 'e1:/x', 'e1', '/x')).toEqual({
    link: 'https://t3.example.test/projects/e1%3A%2Fx',
    checkoutLink: 'https://t3.example.test/settings/projects?project=e1%3A%2Fx&machine=e1&checkout=e1%3A%2Fx',
  });
});

test('projects group by key; environments match hosts by map, id or name', async () => {
  const read = await readT3Server(config(fake.url), { token });
  const groups = groupProjects(read.projects);
  expect(groups.map((g) => [g.key, g.checkouts.length])).toEqual([
    [`${local}:/home/dev/.t3/projects/notes`, 1],
    ['git.example.test/lab/tasks', 2],
  ]);
  const hosts = [
    { id: 'studio', name: 'Studio' },
    { id: 'lap', name: 'Laptop' },
  ];
  expect(environmentHost({ environmentId: local, label: 'studio' }, {}, hosts)).toBe('studio');
  expect(environmentHost({ environmentId: linked, label: 'laptop' }, {}, hosts)).toBe('lap');
  expect(environmentHost({ environmentId: linked, label: 'laptop' }, { [linked]: 'other' }, hosts)).toBe('other');
  expect(environmentHost({ environmentId: 'x', label: 'nobody' }, {}, hosts)).toBeUndefined();
});

test('suggested roots: the parent of each project folder the current roots miss', () => {
  expect(
    suggestedRoots(
      ['/home/dev/src'],
      ['/home/dev/src/tasks', '/home/dev/.t3/projects/notes', '/home/dev/.t3/projects/x'],
    ),
  ).toEqual(['/home/dev/.t3/projects']);
  // Roots are walked two levels down.
  expect(suggestedRoots(['/home'], ['/home/dev/src', '/home/dev/src/tasks'])).toEqual(['/home/dev/src']);
  expect(suggestedRoots(undefined, ['/srv/app'])).toEqual(['/srv']);
});

test('token findings: 30 days ahead, on expiry and on refusal; the last good read stays', async () => {
  const store = new InventoryStore(dir, true);
  const servers = [config(fake.url)];
  const state = new T3State(servers, { load: () => store.t3Reads(), save: (read) => store.saveT3Read(read) });
  const now = Date.parse('2026-12-01T00:00:00Z');
  const collector = t3codeCollector(servers, state, {
    intervalSeconds: 600,
    readToken: async () => ({ token, expiresAt: now + 20 * 86_400_000 }),
  });
  const ctx = { now: new Date(now), signal: new AbortController().signal, hosts: () => [], apps: () => [] };
  expect(await collector.run(ctx)).toEqual({ items: '3 projects in 3 environments', warning: undefined });
  expect(state.findings(now)).toMatchObject([
    { id: 't3code:token:home', severity: 'warn', title: 'T3 Code token expires soon' },
  ]);
  expect(state.findings(now + 21 * 86_400_000)).toMatchObject([{ severity: 'crit', title: 'T3 Code token refused' }]);
  const refused = t3codeCollector(servers, state, {
    intervalSeconds: 600,
    readToken: async () => ({ token: 'wrong-0123456789abcdef' }),
  });
  await expect(refused.run(ctx)).rejects.toThrow('refused the token');
  expect(state.findings(now)).toMatchObject([{ severity: 'crit' }]);
  expect(state.projects()).toHaveLength(3);
  expect(state.serverStatus()[0]).toMatchObject({
    id: 'home',
    origin: 'https://t3.example.test',
    error: 'T3 Code refused the token (HTTP 401)',
  });
  // A restart restores the last good read from inventory.db.
  expect(new T3State(servers, { load: () => store.t3Reads(), save: () => {} }).projects()).toHaveLength(3);
  store.close();
});

test('config: servers need distinct ids, a URL without credentials and a token file', () => {
  expect(
    parseConfig('t3code: {servers: [{url: "http://127.0.0.1:3773", token_file: /x}]}').t3code.servers[0],
  ).toMatchObject({
    id: 't3',
    grouping: 'repository',
  });
  expect(() => parseConfig('t3code: {servers: [{url: "http://u:p@127.0.0.1:3773", token_file: /x}]}')).toThrow();
  expect(() =>
    parseConfig('t3code: {servers: [{url: "http://a.test", token_file: /x}, {url: "http://b.test", token_file: /y}]}'),
  ).toThrow();
  expect(() => parseConfig('t3code: {servers: [{url: "http://a.test", token: abc}]}')).toThrow();
});

test('the demo serves environments and projects over the API and MCP, and suggests scan roots', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  try {
    const api = createApi(watch);
    const get = async <T>(path: string) => (await (await api.request(path)).json()) as T;
    const envs = await get<{ environments: { label: string; hostId?: string }[] }>('/api/t3/environments');
    expect(envs.environments.map((e) => [e.label, e.hostId])).toEqual([
      ['devbox', 'devbox'],
      ['edge', 'edge'],
    ]);
    const all = await get<{ projects: { title: string }[] }>('/api/t3/projects');
    expect(all.projects.length).toBe(6);
    const edge = await get<{ projects: { title: string }[] }>(
      '/api/t3/projects?environment=env-edge-0000-0000-000000000002',
    );
    expect(edge.projects.map((p) => p.title).sort()).toEqual(['edge-config', 'status-feed']);
    const devbox = await get<{ suggestedRoots?: string[] }>('/api/hosts/devbox/inventory');
    expect(devbox.suggestedRoots).toEqual(['/home/dev/.t3/projects']);
    const server = createMcp(watch);
    const client = new Client({ name: 'test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const found = await client.callTool({ name: 't3.projects', arguments: { query: 'site' } });
    const text = (found.content as { text: string }[])[0]?.text ?? '';
    expect(JSON.parse(text).map((p: { key: string }) => p.key)).toEqual(['git.example.test/lab/site-builder']);
    const environments = await client.callTool({ name: 't3.environments', arguments: {} });
    expect((environments.content as { text: string }[])[0]?.text).toContain('env-edge');
    await client.close();
  } finally {
    await watch.close();
  }
});

test('a recorded, scrubbed T3 Code read parses: every environment and project, grouped by repository', async () => {
  const recorded = (await Bun.file(join(import.meta.dir, 'fixtures/t3code-recorded.json')).json()) as {
    calls: { tool: string; arguments: { environmentId?: string }; result: unknown }[];
  };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const message = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: message.id, result });
      if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: {} });
      const args = (message.params?.arguments ?? {}) as { environmentId?: string };
      const call = recorded.calls.find(
        (c) => c.tool === message.params?.name && c.arguments.environmentId === args.environmentId,
      );
      if (!call) return reply({ isError: true, content: [{ type: 'text', text: 'capability_denied' }] });
      return reply({ content: [{ type: 'text', text: JSON.stringify(call.result) }], structuredContent: call.result });
    },
  });
  try {
    const read = await readT3Server(config(`http://127.0.0.1:${server.port}`), { token });
    const listed = recorded.calls.filter((c) => c.tool === 't3_project_list');
    expect(read.environments).toHaveLength(listed.length);
    expect(read.environments.every((e) => !e.stale && e.label && e.os)).toBe(true);
    expect(read.projects).toHaveLength(
      listed.reduce((n, c) => n + (c.result as { projects: unknown[] }).projects.length, 0),
    );
    for (const p of read.projects) {
      expect(p.workspaceRoot.startsWith('/')).toBe(true);
      expect(p.link.startsWith('https://t3.example.test/')).toBe(true);
    }
    // Clones of one repository in different environments group as one logical project.
    const repos = read.projects.filter((p) => p.key.startsWith('git.example.test/lab/'));
    expect(repos.length).toBeGreaterThan(0);
    expect(groupProjects(read.projects).length).toBeLessThanOrEqual(read.projects.length);
  } finally {
    server.stop(true);
  }
});
