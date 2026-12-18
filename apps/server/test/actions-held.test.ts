/** Held runs: an unknown outcome on an SSH host keeps it locked, through history limits, restarts and failed saves. */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionRun } from '@keepwatch/shared';
import { ActionEngine, ActionError } from '../src/actions/engine';
import { ActionStore } from '../src/actions/store';
import { type Reconciled, type RunbookImpl, UnknownStateError } from '../src/actions/types';
import { parseConfig } from '../src/config';
import { resolved } from './runbooks-disk.fakes';

const root = mkdtempSync(join(tmpdir(), 'kw-held-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const freshDir = () => join(root, `db${++dirs}`);

const sshConfig = parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
    identity_file: /srv/kw/id_ed25519
    known_hosts_file: /srv/kw/known_hosts
    hosts:
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
`);
/** The same lab after the owner removed the host from `actions.ssh`: recovery must not depend on it. */
const noSshConfig = parseConfig('mode: live\nactions:\n  enabled: true\n');

/** A one-step SSH runbook whose command ends in an unknown state; `reconcile` decides what the probes find. */
function unknownRunbook(reconcile: () => Promise<Reconciled>): RunbookImpl {
  return {
    id: 'run-command',
    describe: () => ({
      id: 'run-command',
      name: 'Restart a service',
      icon: 'restart',
      why: 'Test',
      risk: 'low',
      targets: ['web1'],
      params: [],
      snapshot: false,
    }),
    async plan(_ctx, hostId) {
      return {
        plan: { runbookId: 'run-command', hostId, params: {}, steps: [], risk: 'low', snapshot: false },
        steps: [
          {
            label: 'Restart',
            where: 'host',
            effect: 'change',
            run: async () => {
              throw new UnknownStateError(Promise.resolve(), 'State unknown: check the host');
            },
            reconcile,
          },
        ],
      };
    },
  };
}

const notSettled = async (): Promise<Reconciled> => ({ settled: false, note: 'cannot read the service' });

function engine(dataDir: string, reconcile = notSettled, config = sshConfig, now?: () => Date) {
  return new ActionEngine(
    config,
    {
      dataDir,
      demoSet: () => 'typical',
      details: () => [{ id: 'web1', name: 'web1', kind: 'device', status: 'ok' }],
      services: () => [],
      changed: () => {},
    },
    {
      runbooks: [unknownRunbook(reconcile)],
      ownerLogin: true,
      ssh: { resolve: resolved, run: () => Promise.reject(new Error('steps here are fakes')) },
      reconcileTries: 1,
      reconcileMs: 1,
      now,
    },
  );
}

const start = async (e: ActionEngine) =>
  e.run((await e.plan({ runbookId: 'run-command', hostId: 'web1', params: {} }, 'owner')).id);

async function refused(promise: Promise<unknown>, status: ActionError['status'], text?: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ActionError);
  expect((error as ActionError).status).toBe(status);
  if (text) expect((error as Error).message).toContain(text);
}

const doneRun = (i: number): ActionRun => ({
  id: `newer-${i}`,
  planId: `plan-${i}`,
  runbookId: 'snapshot',
  hostId: 'other',
  status: 'done',
  requestedBy: 'owner',
  createdAt: new Date(Date.UTC(2030, 0, 1, 0, 0, i)).toISOString(),
  steps: [],
  progress: 1,
});

/** 500 newer finished runs: as many as history keeps. */
function fillHistory(dataDir: string) {
  const store = new ActionStore(dataDir);
  for (let i = 0; i < 500; i++) store.saveRun(doneRun(i));
  store.close();
}

test('a held run outlives the history limit, shows first and still locks its host after a reopen', async () => {
  const dataDir = freshDir();
  const first = engine(dataDir);
  const run = await start(first);
  await first.idle();
  expect(first.get(run.id)?.held).toBe('awaiting-release');
  await first.close();

  fillHistory(dataDir);

  const again = engine(dataDir);
  try {
    expect(again.get(run.id)?.held).toBe('awaiting-release');
    const runs = again.view().runs;
    expect(runs[0]?.id).toBe(run.id);
    expect(runs).toHaveLength(51);
    await refused(start(again), 409, 'Host held after an unknown result');
    const released = await again.release(run.id);
    expect(released.held).toBeUndefined();
    expect((await start(again)).status).toBe('running');
    await again.idle();
  } finally {
    await again.close();
  }
});

test('a run cut off by a restart is recovered and held even when 500 newer runs came after it', async () => {
  const dataDir = freshDir();
  const store = new ActionStore(dataDir);
  const cut: ActionRun = {
    ...doneRun(-1),
    id: 'cut',
    runbookId: 'run-command',
    hostId: 'web1',
    status: 'running',
    via: 'ssh',
    createdAt: '2029-01-01T00:00:00.000Z',
  };
  store.saveRun(cut);
  store.close();
  fillHistory(dataDir);

  const restarted = engine(dataDir);
  try {
    const run = restarted.get('cut');
    expect(run?.status).toBe('failed');
    expect(run?.held).toBe('awaiting-release');
    await refused(start(restarted), 409, 'Host held after an unknown result');
  } finally {
    await restarted.close();
  }
});

test('recovery saves the interrupted status and the hold in one transaction', async () => {
  const dataDir = freshDir();
  const store = new ActionStore(dataDir);
  const base = { ...doneRun(0), runbookId: 'run-command' as const, hostId: 'web1', status: 'running' as const };
  store.saveRun({ ...base, id: 'ssh-a', via: 'ssh', createdAt: '2030-01-01T00:00:00.000Z' });
  store.saveRun({ ...base, id: 'ssh-b', via: 'ssh', createdAt: '2030-01-01T00:00:01.000Z' });
  // Reconciling when Keepwatch stopped: its probes are gone, so the owner has to check.
  store.saveRun({
    ...base,
    id: 'checking',
    status: 'failed',
    held: 'checking',
    createdAt: '2030-01-01T00:00:02.000Z',
  });
  store.saveRun({ ...base, id: 'guest', hostId: 'pve:qemu:101', createdAt: '2030-01-01T00:00:03.000Z' });
  store.close();

  // A crash part-way through recovery: the second write fails.
  const crashing = new ActionStore(dataDir);
  const save = crashing.saveRun.bind(crashing);
  let writes = 0;
  crashing.saveRun = (run) => {
    if (++writes === 2) throw new Error('disk gone');
    save(run);
  };
  expect(() => crashing.recover('2030-01-02T00:00:00.000Z')).toThrow('disk gone');
  crashing.close();

  // Nothing was half-written: no run is failed without its hold.
  const after = new ActionStore(dataDir);
  const byId = new Map(after.liveRuns().map((run) => [run.id, run]));
  expect(byId.get('ssh-a')?.status).toBe('running');
  expect(byId.get('ssh-b')?.status).toBe('running');
  expect(byId.get('checking')?.held).toBe('checking');
  after.close();

  // The next start recovers them by what each run recorded, even with the host gone from `actions.ssh`.
  const restarted = engine(dataDir, notSettled, noSshConfig);
  try {
    for (const id of ['ssh-a', 'ssh-b']) {
      expect(restarted.get(id)).toMatchObject({
        status: 'failed',
        held: 'awaiting-release',
        result: 'Interrupted by restart: check the host',
      });
    }
    expect(restarted.get('checking')).toMatchObject({
      held: 'awaiting-release',
      result: 'State unknown: check the host',
    });
    expect(restarted.get('guest')).toMatchObject({ status: 'failed', result: 'Interrupted by restart' });
    expect(restarted.get('guest')?.held).toBeUndefined();
    expect((await restarted.release('ssh-a')).held).toBeUndefined();
  } finally {
    await restarted.close();
  }
});

test('runs record that they go over SSH when they are created', async () => {
  const e = engine(freshDir());
  try {
    const run = await start(e);
    expect(run.via).toBe('ssh');
    await e.idle();
  } finally {
    await e.close();
  }
});

test('release is refused while the host is being checked, and offered once it awaits the owner', async () => {
  let probed!: () => void;
  const probing = new Promise<void>((resolve) => (probed = resolve));
  let answer!: (found: Reconciled) => void;
  const found = new Promise<Reconciled>((resolve) => (answer = resolve));
  const e = engine(freshDir(), () => {
    probed();
    return found;
  });
  try {
    const run = await start(e);
    await probing;
    expect(e.get(run.id)?.held).toBe('checking');
    expect(e.view().runs[0]?.held).toBe('checking');
    await refused(e.release(run.id), 409, 'Still checking the host');
    await refused(start(e), 409);
    answer({ settled: false, note: 'nginx.service is still activating' });
    await e.idle();
    expect(e.get(run.id)).toMatchObject({
      held: 'awaiting-release',
      result: 'State unknown: nginx.service is still activating',
    });
    expect((await e.release(run.id)).held).toBeUndefined();
    await refused(e.release(run.id), 409, 'Nothing is held');
  } finally {
    await e.close();
  }
});

test('release saves the decision before it frees the host', async () => {
  const dataDir = freshDir();
  const e = engine(dataDir);
  try {
    const run = await start(e);
    await e.idle();
    const store = (e as unknown as { store: ActionStore }).store;
    const save = store.saveRun.bind(store);
    store.saveRun = () => {
      throw new Error('disk full');
    };
    await expect(e.release(run.id)).rejects.toThrow('disk full');
    store.saveRun = save;
    // Still held, in memory and on disk.
    expect(e.get(run.id)?.held).toBe('awaiting-release');
    await refused(start(e), 409, 'Host held after an unknown result');
    expect((await e.release(run.id)).held).toBeUndefined();
    expect((await start(e)).status).toBe('running');
    await e.idle();
  } finally {
    await e.close();
  }
});

/**
 * Fails every save of what reconciling decided (a finished run no longer `checking`) while `failing` is set. `failed`
 * resolves at the first such failure.
 */
function failDecisions(e: ActionEngine) {
  const store = (e as unknown as { store: ActionStore }).store;
  const save = store.saveRun.bind(store);
  let first!: () => void;
  const control = { failing: true, failed: new Promise<void>((resolve) => (first = resolve)) };
  store.saveRun = (run) => {
    if (control.failing && run.status === 'failed' && run.held !== 'checking') {
      first();
      throw new Error('disk full');
    }
    save(run);
  };
  return control;
}

test('a host that settled stays locked until that is saved, and the save is tried again', async () => {
  const e = engine(freshDir(), async () => ({ settled: true, note: 'nginx.service is active' }));
  try {
    const disk = failDecisions(e);
    const run = await start(e);
    await disk.failed;
    // Not saved: still checking on disk, and the host stays locked.
    expect(e.get(run.id)?.held).toBe('checking');
    await refused(e.release(run.id), 409, 'Still checking the host');
    await refused(start(e), 409, 'Another action is running');
    disk.failing = false;
    await e.idle();
    expect(e.get(run.id)).toMatchObject({ result: 'State unknown, now nginx.service is active' });
    expect(e.get(run.id)?.held).toBeUndefined();
    expect((await start(e)).status).toBe('running');
    await e.idle();
  } finally {
    await e.close();
  }
});

test('a host that did not settle is offered for release only once that is saved', async () => {
  const e = engine(freshDir());
  try {
    const disk = failDecisions(e);
    const run = await start(e);
    await disk.failed;
    expect(e.get(run.id)?.held).toBe('checking');
    await refused(e.release(run.id), 409, 'Still checking the host');
    await refused(start(e), 409, 'Another action is running');
    disk.failing = false;
    await e.idle();
    expect(e.get(run.id)).toMatchObject({
      held: 'awaiting-release',
      result: 'State unknown: cannot read the service',
    });
    await refused(start(e), 409, 'Host held after an unknown result');
    expect((await e.release(run.id)).held).toBeUndefined();
    expect((await start(e)).status).toBe('running');
    await e.idle();
  } finally {
    await e.close();
  }
});

test('a decision that cannot be saved before shutdown is held for the owner after a restart', async () => {
  const dataDir = freshDir();
  const e = engine(dataDir, async () => ({ settled: true, note: 'nginx.service is active' }));
  const disk = failDecisions(e);
  const run = await start(e);
  await disk.failed;
  await e.close();

  const restarted = engine(dataDir);
  try {
    expect(restarted.get(run.id)).toMatchObject({ held: 'awaiting-release', result: 'State unknown: check the host' });
    await refused(start(restarted), 409, 'Host held after an unknown result');
  } finally {
    await restarted.close();
  }
});

test('pending approvals outlive the history limit: the oldest can still be approved, and all of them expire', async () => {
  let clock = Date.parse('2030-01-01T00:00:00.000Z');
  const e = engine(freshDir(), notSettled, sshConfig, () => new Date(clock));
  try {
    const runs: ActionRun[] = [];
    for (let i = 0; i < 501; i++) {
      clock += 1000;
      const plan = await e.plan({ runbookId: 'run-command', hostId: 'web1', params: {} });
      runs.push(await e.run(plan.id, 'assistant', 'test'));
    }
    const first = runs[0];
    if (!first) throw new Error('no runs');
    const pending = e.approvals().filter((a) => a.status === 'pending');
    expect(pending).toHaveLength(501);
    const oldest = pending.find((a) => a.runId === first.id);
    if (!oldest) throw new Error('the oldest approval was pruned');

    expect((await e.decide(oldest.id, 'approve')).status).toBe('approved');
    await e.idle();
    expect(e.get(first.id)?.held).toBe('awaiting-release');

    clock += sshConfig.actions.plan_ttl * 1000;
    expect(e.approvals().filter((a) => a.status === 'pending')).toEqual([]);
    const store = (e as unknown as { store: ActionStore }).store;
    expect(store.pendingApprovals()).toEqual([]);
    expect(store.liveRuns().map((run) => run.id)).toEqual([first.id]);
  } finally {
    await e.close();
  }
});
