import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApi } from '../src/api';
import { parseConfig } from '../src/config';
import { inventoryReviews } from '../src/inventory-reviews';
import { createMcp } from '../src/mcp';
import { Keepwatch } from '../src/store/snapshot';

test('exposes the MCP tools with honest annotations and calls hosts.get', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const server = createMcp(watch);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      'actions.list',
      'actions.plan',
      'actions.request',
      'apps.search',
      'apps.where',
      'backups.list',
      'code.unversioned',
      'collectors.status',
      'findings.drifts',
      'findings.list',
      'hosts.get',
      'hosts.list',
      'inventory.list',
      'inventory.propose',
      'metrics.query',
      'monitors.list',
      'notes.add',
      'plans.diff',
      't3.environments',
      't3.projects',
      'vm.snapshot',
      'vm.start',
      'vm.stop',
    ]);
    const hints = Object.fromEntries(
      tools.map(({ name, annotations }) => [name, [annotations?.readOnlyHint, annotations?.destructiveHint]]),
    );
    for (const name of ['hosts.list', 'hosts.get', 'metrics.query', 'actions.list', 'actions.plan']) {
      expect(hints[name]).toEqual([true, false]);
    }
    expect(hints['inventory.propose']).toEqual([false, false]);
    expect(hints['notes.add']).toEqual([false, false]);
    expect(hints['vm.start']).toEqual([false, false]);
    expect(hints['vm.snapshot']).toEqual([false, false]);
    expect(hints['vm.stop']).toEqual([false, true]);
    expect(hints['actions.request']).toEqual([false, true]);
    const host = watch.read().hosts.find(({ kind }) => kind === 'hypervisor');
    if (!host) throw new Error('Missing synthetic hypervisor');
    const result = await client.callTool({ name: 'hosts.get', arguments: { id: host.id } });
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(watch.host(host.id)) }]);
    const metric = await client.callTool({
      name: 'metrics.query',
      arguments: {
        hostId: host.id,
        metric: 'cpu',
        resolution: 'hour',
        samples: 2,
      },
    });
    expect(metric.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({
          stepSeconds: 3600,
          values: host.cpu24h?.values.slice(-2),
        }),
      },
    ]);
  } finally {
    await client.close();
    await server.close();
    await watch.close();
  }
});

test('serves MCP via streamable HTTP at the configured path', async () => {
  const watch = new Keepwatch(parseConfig('mcp: {http_path: /tools}'), { memory: true });
  const api = createApi(watch);
  try {
    const request = () => ({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hosts.list', arguments: {} },
      }),
    });
    expect((await api.request('/mcp', request())).status).toBe(404);
    const response = await api.request('/tools', request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: JSON.stringify(watch.read().hosts) }] },
    });
  } finally {
    await watch.close();
  }
});

test('inventory proposals are opt-in and reviewed against the exact revision', async () => {
  const watch = new Keepwatch(parseConfig('mode: live'), { memory: true });
  const assistant = watch.assistantStore;
  const server = createMcp(watch, { assistant, client: 'operator' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    const inventory = { devices: [{ id: 'a', plan: { name: 'New' } }], applications: [] };
    watch.inventory.save(0, inventory, 'initial', 'owner');
    const args = {
      inventory: { ...inventory, devices: [...inventory.devices, { id: 'b', via: 'a' }] },
      revision: 1,
      message: 'add workstation',
    };
    const call = async (name: string, params: Record<string, unknown> = {}) => {
      const answer = await client.callTool({ name, arguments: params });
      const text = (answer.content as { text: string }[])[0]?.text ?? '';
      return answer.isError ? text : JSON.parse(text);
    };
    expect(await call('inventory.list')).toMatchObject({ revision: 1, inventory });
    expect(JSON.stringify(await call('inventory.list'))).not.toContain('history');
    watch.inventory.observe([{ id: 'mdns:tv', source: 'mdns', ip: '192.0.2.9', seen: Date.now() }]);
    // Observations hold local names, addresses and MACs: only on request.
    expect((await call('inventory.list')).observations).toBeUndefined();
    expect(JSON.stringify(await call('inventory.list'))).not.toContain('192.0.2.9');
    expect((await call('inventory.list', { observations: true })).observations).toHaveLength(1);
    expect(await call('plans.diff')).toMatchObject({ devices: [{ id: 'a', after: { name: 'New' } }] });
    expect(await call('inventory.propose', args)).toContain('switched off');
    assistant.setTool('inventory.propose', true);
    expect(
      await call('inventory.propose', {
        ...args,
        inventory: { devices: [{ id: 'broken', via: 'missing' }], applications: [] },
      }),
    ).toContain('Invalid inventory');
    const { proposalId } = await call('inventory.propose', args);
    expect(proposalId).toBeString();
    expect(watch.inventory.version(2)).toBeUndefined();
    const reviews = inventoryReviews(watch, true);
    expect((await inventoryReviews(watch, false).request('/')).status).toBe(403);
    expect(await (await reviews.request('/')).json()).toMatchObject({
      proposals: [{ id: proposalId, client: 'operator', at: expect.stringMatching(/^\d{4}-/) }],
    });
    const stale = await call('inventory.propose', args);
    const post = (id: string, action = 'approve') => reviews.request(`/${id}/${action}`, { method: 'POST' });
    expect((await post(proposalId)).status).toBe(200);
    expect(watch.inventory.version(2)?.devices).toHaveLength(2);
    expect((await post(proposalId)).status).toBe(404);
    expect((await post(stale.proposalId)).status).toBe(409);
    expect((await post(stale.proposalId, 'dismiss')).status).toBe(200);
    expect(assistant.inventoryProposals()).toEqual([]);
  } finally {
    await client.close();
    await server.close();
    await watch.close();
  }
});

test('stdio and ownerless HTTP MCP read the inventory but cannot propose', async () => {
  const watch = new Keepwatch(parseConfig('mode: live'), { memory: true });
  const assistant = watch.assistantStore;
  assistant.setTool('inventory.propose', true);
  const server = createMcp(watch, { assistant, client: 'stdio', inventoryReadOnly: true });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    watch.inventory.save(0, { devices: [{ id: 'a' }] }, 'initial', 'owner');
    const answer = await client.callTool({
      name: 'inventory.propose',
      arguments: { revision: 1, message: 'x', inventory: { devices: [], applications: [] } },
    });
    expect(answer.isError).toBe(true);
    expect(assistant.inventoryProposals()).toEqual([]);
  } finally {
    await client.close();
    await server.close();
    await watch.close();
  }
});

test('a seeded inventory is proposed against and approved as revision 1, never revision 0', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-mcp-seed-'));
  const seed = join(dir, 'inventory.yaml');
  await writeFile(seed, 'devices: [{id: seeded}]');
  const watch = new Keepwatch(parseConfig(`mode: live\nfleet: {inventory: ${seed}}`), { memory: true });
  const assistant = watch.assistantStore;
  assistant.setTool('inventory.propose', true);
  const server = createMcp(watch, { assistant, client: 'operator' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    // A proposal queued against the unread seed (revision 0) must not replace it after the seed changes.
    const blind = assistant.queueInventory({
      client: 'old',
      message: 'blind',
      revision: 0,
      inventory: { devices: [], applications: [] },
    });
    const listed = await client.callTool({ name: 'inventory.list', arguments: {} });
    expect(JSON.parse((listed.content as { text: string }[])[0]?.text ?? '')).toMatchObject({ revision: 1 });
    const reviews = inventoryReviews(watch, true);
    expect((await reviews.request(`/${blind}/approve`, { method: 'POST' })).status).toBe(409);
    expect(watch.inventory.version(1)?.devices[0]?.id).toBe('seeded');
  } finally {
    await client.close();
    await server.close();
    await watch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('demo proposals last for the process, like the demo inventory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kw-mcp-demo-'));
  try {
    for (let run = 0; run < 2; run++) {
      const watch = new Keepwatch(parseConfig(`server: {data_dir: ${dir}}`));
      try {
        const proposals = watch.assistantStore.inventoryProposals();
        expect(proposals).toHaveLength(1);
        expect(proposals[0]?.revision).toBe((await watch.inventory.state(true)).revision);
      } finally {
        await watch.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
