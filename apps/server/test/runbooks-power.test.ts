import { describe, expect, test } from 'bun:test';
import type { HostDetail } from '@keepwatch/shared';
import { ActionError } from '../src/actions/engine';
import { powerRunbooks } from '../src/actions/runbooks/power';
import type { ActionContext, ExecStep, GuestTarget, ProxmoxWriter, RunbookImpl } from '../src/actions/types';

const GIB = 1024 ** 3;
const NOW = new Date('2026-03-04T05:06:00Z');

const hosts: HostDetail[] = [
  { id: 'pve:node:alpha', name: 'alpha', kind: 'hypervisor', status: 'ok' },
  {
    id: 'pve:qemu:101',
    name: 'web',
    kind: 'vm',
    status: 'ok',
    parentId: 'pve:node:alpha',
    vmid: 101,
    memory: { used: 2 * GIB, total: 8 * GIB },
    pending: [{ hostId: 'pve:qemu:101', key: 'memory', from: '8192', to: '12288', label: 'Memory 8 → 12 GB' }],
  },
  {
    id: 'pve:qemu:102',
    name: 'media',
    kind: 'vm',
    status: 'down',
    reason: 'Guest stopped',
    parentId: 'pve:node:alpha',
    vmid: 102,
  },
  {
    id: 'pve:lxc:201',
    name: 'tools',
    kind: 'lxc',
    status: 'ok',
    parentId: 'pve:node:alpha',
    vmid: 201,
    snapshots: [{ name: 'kw-20260304-0506', time: '2026-03-04T05:06:00Z' }],
  },
  {
    id: 'pve:qemu:103',
    name: 'paused',
    kind: 'vm',
    status: 'down',
    reason: 'Guest paused',
    parentId: 'pve:node:alpha',
    vmid: 103,
  },
  { id: 'nas:box', name: 'box', kind: 'nas', status: 'ok' },
];

function target(hostId: string): GuestTarget | undefined {
  const m = /^pve:(qemu|lxc):(\d+)$/.exec(hostId);
  const host = hosts.find((h) => h.id === hostId);
  if (!m || !host) return;
  return { node: 'alpha', kind: m[1] === 'qemu' ? 'qemu' : 'lxc', vmid: Number(m[2]), hostId, name: host.name };
}

/** Records every writer call; `fail` names task kinds whose waitTask reports failure. */
function fakeCtx(fail: string[] = []) {
  const calls: string[] = [];
  const logs: string[] = [];
  const task = (what: string) => async () => {
    calls.push(what);
    return `UPID:${what}`;
  };
  const proxmox: ProxmoxWriter = {
    isRunning: async () => true,
    start: (t) => task(`start ${t.vmid}`)(),
    shutdown: (t, s) => task(`shutdown ${t.vmid} ${s}`)(),
    stop: (t) => task(`stop ${t.vmid}`)(),
    snapshot: (t, n, d) => task(`snapshot ${t.vmid} ${n} ${d}`)(),
    rollback: (t, n) => task(`rollback ${t.vmid} ${n}`)(),
    deleteSnapshot: (t, n) => task(`delete ${t.vmid} ${n}`)(),
    resizeDisk: async () => {
      calls.push('resize');
    },
    setConfig: async (t, changes) => {
      calls.push(`config ${t.vmid} ${JSON.stringify(changes)}`);
    },
    waitTask: async (_node, upid) => {
      const kind = upid.slice('UPID:'.length).split(' ')[0] ?? '';
      return fail.includes(kind) ? { ok: false, exit: 'fake error' } : { ok: true, exit: 'OK' };
    },
  };
  const ctx: ActionContext = {
    proxmox,
    guest: {
      available: async () => {
        throw new Error('power runbooks never exec in guests');
      },
      run: async () => {
        throw new Error('power runbooks never exec in guests');
      },
    },
    ssh: {
      resolve: async () => {
        throw new Error('these runbooks never use SSH');
      },
      run: async () => {
        throw new Error('these runbooks never use SSH');
      },
    },
    sshTarget: () => undefined,
    hosts: () => hosts,
    services: () => [],
    target,
    now: () => NOW,
    signal: new AbortController().signal,
    log: (line) => logs.push(line),
  };
  return { ctx, calls, logs };
}

/** Minimal engine: steps in order, undo finished ones in reverse on failure. */
async function execute(ctx: ActionContext, steps: ExecStep[]) {
  const done: ExecStep[] = [];
  try {
    for (const step of steps) {
      await step.run(ctx);
      done.push(step);
    }
    return 'done';
  } catch {
    for (const step of done.reverse()) await step.undo?.(ctx).catch(() => undefined);
    return 'failed';
  }
}

const book = (id: string): RunbookImpl => {
  const found = powerRunbooks.find((r) => r.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
};

test('exports the four fixed power runbooks (power-schedule needs the schedules store)', () => {
  expect(powerRunbooks.map((r) => r.id)).toEqual(['start-guest', 'stop-guest', 'snapshot', 'apply-pending']);
});

test('describe picks Proxmox guests by power state and pending changes', () => {
  const { ctx } = fakeCtx();
  const targets = Object.fromEntries(powerRunbooks.map((r) => [r.id, r.describe(ctx).targets]));
  expect(targets['start-guest']).toEqual(['pve:qemu:102']);
  expect(targets['stop-guest']).toEqual(['pve:qemu:101', 'pve:lxc:201']);
  expect(targets.snapshot).toEqual(['pve:qemu:101', 'pve:qemu:102', 'pve:lxc:201']);
  expect(targets['apply-pending']).toEqual(['pve:qemu:101']);
  expect(book('stop-guest').describe(ctx).risk).toBe('downtime');
  expect(book('apply-pending').describe(ctx).risk).toBe('downtime');
  expect(book('snapshot').describe(ctx).risk).toBe('none');
});

/** Snapshot names end in a random suffix: compare them as `kw-NAME`. */
const named = (text: string) => text.replace(/kw-20260304-050600-[0-9a-f]{4}/g, 'kw-NAME');

describe('planning is read-only', () => {
  const cases: [string, string, Record<string, string | number>][] = [
    ['start-guest', 'pve:qemu:102', { memory: 12 }],
    ['stop-guest', 'pve:qemu:101', { force: 'yes' }],
    ['snapshot', 'pve:qemu:101', {}],
    ['apply-pending', 'pve:qemu:101', {}],
  ];
  for (const [id, hostId, params] of cases) {
    test(id, async () => {
      const { ctx, calls } = fakeCtx();
      await book(id).plan(ctx, hostId, params);
      expect(calls).toEqual([]);
    });
  }
});

test('start-guest without memory just starts', async () => {
  const { ctx, calls } = fakeCtx();
  const p = await book('start-guest').plan(ctx, 'pve:qemu:102', {});
  expect(p.plan.blockers).toBeUndefined();
  expect(p.plan.steps.map((s) => s.command)).toEqual(['qm start 102']);
  expect(await execute(ctx, p.steps)).toBe('done');
  expect(calls).toEqual(['start 102']);
  expect(await p.result?.(ctx)).toBe('Started');
});

test('start-guest with memory sets config then starts', async () => {
  const { ctx, calls } = fakeCtx();
  const p = await book('start-guest').plan(ctx, 'pve:qemu:102', { memory: '12' });
  expect(p.plan.steps.map((s) => s.command)).toEqual(['qm set 102 --memory 12288', 'qm start 102']);
  expect(await execute(ctx, p.steps)).toBe('done');
  expect(calls).toEqual(['config 102 {"memory":12288}', 'start 102']);
  expect(await p.result?.(ctx)).toBe('Started · 12 GB');
});

test('start-guest shows before → after when current memory is known', async () => {
  const { ctx } = fakeCtx();
  const stoppedWithMemory: HostDetail = { ...(hosts[2] as HostDetail), memory: { used: 0, total: 8 * GIB } };
  const p = await book('start-guest').plan({ ...ctx, hosts: () => [stoppedWithMemory] }, 'pve:qemu:102', {
    memory: 12,
  });
  expect(await p.result?.(ctx)).toBe('Started · 8 → 12 GB');
  const lower = await book('start-guest').plan({ ...ctx, hosts: () => [stoppedWithMemory] }, 'pve:qemu:102', {
    memory: 4,
  });
  expect(lower.plan.blockers).toEqual(['Memory below current']);
  expect(lower.steps).toEqual([]);
});

test('start-guest blocks a running guest and rejects bad params', async () => {
  const { ctx } = fakeCtx();
  const p = await book('start-guest').plan(ctx, 'pve:qemu:101', {});
  expect(p.plan.blockers).toEqual(['Guest is not stopped']);
  expect(p.steps).toEqual([]);
  await expect(book('start-guest').plan(ctx, 'pve:qemu:102', { memory: 'lots' })).rejects.toBeInstanceOf(ActionError);
  await expect(book('start-guest').plan(ctx, 'nas:box', {})).rejects.toMatchObject({ status: 404 });
});

test('stop-guest shuts down with the default timeout and no force step', async () => {
  const { ctx, calls } = fakeCtx();
  const p = await book('stop-guest').plan(ctx, 'pve:lxc:201', {});
  expect(p.plan.risk).toBe('downtime');
  expect(p.plan.steps.map((s) => s.command)).toEqual(['pct shutdown 201 --timeout 120']);
  expect(await execute(ctx, p.steps)).toBe('done');
  expect(calls).toEqual(['shutdown 201 120']);
  expect(await p.result?.(ctx)).toBe('Stopped');
});

test('stop-guest without force fails when shutdown fails', async () => {
  const { ctx, calls } = fakeCtx(['shutdown']);
  const p = await book('stop-guest').plan(ctx, 'pve:qemu:101', { timeout: 30 });
  expect(await execute(ctx, p.steps)).toBe('failed');
  expect(calls).toEqual(['shutdown 101 30']);
});

test('stop-guest with force falls back to stop only when shutdown fails', async () => {
  const clean = fakeCtx();
  const p1 = await book('stop-guest').plan(clean.ctx, 'pve:qemu:101', { force: 'yes' });
  expect(p1.plan.steps.map((s) => s.command)).toEqual(['qm shutdown 101 --timeout 120', 'qm stop 101']);
  expect(await execute(clean.ctx, p1.steps)).toBe('done');
  expect(clean.calls).toEqual(['shutdown 101 120']);

  const stuck = fakeCtx(['shutdown']);
  const p2 = await book('stop-guest').plan(stuck.ctx, 'pve:qemu:101', { force: 'yes', timeout: 60 });
  expect(await execute(stuck.ctx, p2.steps)).toBe('done');
  expect(stuck.calls).toEqual(['shutdown 101 60', 'stop 101']);
  expect(await p2.result?.(stuck.ctx)).toBe('Stopped (forced)');
});

test('stop-guest validates its params and blocks stopped guests', async () => {
  const { ctx } = fakeCtx();
  await expect(book('stop-guest').plan(ctx, 'pve:qemu:101', { force: 'maybe' })).rejects.toBeInstanceOf(ActionError);
  await expect(book('stop-guest').plan(ctx, 'pve:qemu:101', { timeout: 5 })).rejects.toBeInstanceOf(ActionError);
  const p = await book('stop-guest').plan(ctx, 'pve:qemu:102', {});
  expect(p.plan.blockers).toEqual(['Guest is not running']);
});

test('snapshot takes a kw- snapshot and reports its name', async () => {
  const { ctx, calls } = fakeCtx();
  const p = await book('snapshot').plan(ctx, 'pve:qemu:101', {});
  expect(p.plan.risk).toBe('none');
  expect(named(p.plan.steps[0]?.command ?? '')).toBe(
    'qm snapshot 101 kw-NAME --description "Keepwatch manual snapshot"',
  );
  expect(await execute(ctx, p.steps)).toBe('done');
  expect(calls.map(named)).toEqual(['snapshot 101 kw-NAME Keepwatch manual snapshot']);
  expect(named((await p.result?.(ctx)) ?? '')).toBe('kw-NAME');
});

test('two snapshots in the same second get different names', async () => {
  const { ctx } = fakeCtx();
  const a = await book('snapshot').plan(ctx, 'pve:lxc:201', {});
  const b = await book('snapshot').plan(ctx, 'pve:lxc:201', {});
  expect(a.plan.blockers).toBeUndefined();
  expect(a.plan.steps[0]?.command).not.toBe(b.plan.steps[0]?.command);
});

test('apply-pending snapshots, stops, starts and reports', async () => {
  const { ctx, calls, logs } = fakeCtx();
  const p = await book('apply-pending').plan(ctx, 'pve:qemu:101', {});
  expect(p.plan.snapshot).toBe(true);
  expect(p.plan.risk).toBe('downtime');
  expect(p.plan.steps.map((s) => s.where)).toEqual(['hypervisor', 'hypervisor', 'hypervisor', 'keepwatch']);
  expect(await execute(ctx, p.steps)).toBe('done');
  expect(calls.map(named)).toEqual(['snapshot 101 kw-NAME Keepwatch manual snapshot', 'shutdown 101 120', 'start 101']);
  expect(logs).toEqual(['Applied: Memory 8 → 12 GB']);
  expect(await p.result?.(ctx)).toBe('Applied 1 change');
});

test('apply-pending starts the guest again when the start step fails', async () => {
  const { ctx, calls } = fakeCtx(['start']);
  const p = await book('apply-pending').plan(ctx, 'pve:qemu:101', {});
  expect(await execute(ctx, p.steps)).toBe('failed');
  expect(calls.map(named)).toEqual([
    'snapshot 101 kw-NAME Keepwatch manual snapshot',
    'shutdown 101 120',
    'start 101',
    'start 101',
  ]);
});

test('apply-pending does not start a guest it never stopped', async () => {
  const { ctx, calls } = fakeCtx(['shutdown']);
  const p = await book('apply-pending').plan(ctx, 'pve:qemu:101', {});
  expect(await execute(ctx, p.steps)).toBe('failed');
  expect(calls.map(named)).toEqual(['snapshot 101 kw-NAME Keepwatch manual snapshot', 'shutdown 101 120']);
});

test('apply-pending blocks guests without pending changes', async () => {
  const { ctx } = fakeCtx();
  const p = await book('apply-pending').plan(ctx, 'pve:lxc:201', {});
  expect(p.plan.blockers).toContain('No pending changes');
  expect(p.steps).toEqual([]);
});
