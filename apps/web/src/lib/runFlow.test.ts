import { describe, expect, it } from 'bun:test';
import type { ActionPlan, ActionRun, Runbook } from '@keepwatch/shared';
import {
  canRelease,
  canRollBack,
  cantBeUndone,
  currentStepIndex,
  DEMO_STEP_MS,
  forHost,
  formatCountdown,
  holdLabel,
  liveLine,
  paramDefaults,
  paramError,
  paramOptions,
  planHost,
  planParams,
  RUN_POLL_MAX,
  RUN_POLL_MS,
  runBlockedReason,
  runbookIcon,
  runbooksForHost,
  runPollInterval,
  secondsLeft,
  simulateRun,
} from './runFlow';

it('plans only for the selected hosts, even after deselecting the original target', () => {
  expect(planHost(runCmd, 'devbox', { hosts: ['media'] })).toBe('media');
  expect(planHost(runCmd, 'devbox', { hosts: [] })).toBeUndefined();
  expect(planHost(runCmd, 'devbox', { hosts: ['media', 'unavailable'] })).toBeUndefined();
});
const NOW = Date.parse('2026-12-11T10:00:00Z');
const inMs = (ms: number) => new Date(NOW + ms).toISOString();

const grow: Runbook = {
  id: 'grow-disk',
  name: 'Grow disk',
  icon: 'disk',
  why: 'Inside the guest too',
  risk: 'none',
  targets: ['devbox'],
  snapshot: true,
  params: [{ key: 'size', label: 'New size', kind: 'size', unit: 'GB', default: 1000, min: 750, required: true }],
};
const runCmd: Runbook = {
  ...grow,
  id: 'run-command',
  targets: ['devbox', 'media'],
  snapshot: false,
  params: [
    { key: 'hosts', label: 'Hosts', kind: 'hosts', required: true },
    { key: 'command', label: 'Command', kind: 'text', required: true },
  ],
};
const plan: ActionPlan = {
  id: 'p1',
  runbookId: 'grow-disk',
  hostId: 'devbox',
  params: { size: 1000 },
  steps: [
    { label: 'Snapshot', where: 'hypervisor', command: 'qm snapshot 122 kw-x' },
    { label: 'Resize', where: 'hypervisor' },
    { label: 'Grow filesystem', where: 'guest', command: 'resize2fs /dev/vg/root' },
  ],
  risk: 'none',
  snapshot: true,
  expiresAt: inMs(5 * 60_000),
};
const baseRun: ActionRun = {
  id: 'r1',
  planId: 'p1',
  runbookId: 'grow-disk',
  hostId: 'devbox',
  status: 'running',
  requestedBy: 'owner',
  createdAt: inMs(0),
  steps: [],
  progress: 0,
};

describe('params', () => {
  it('starts from defaults and the picked host', () => {
    expect(paramDefaults(grow)).toEqual({ size: 1000 });
    expect(paramDefaults(runCmd, 'media')).toEqual({ hosts: ['media'], command: '' });
  });

  it('offers each host only its own services, and starts over when the host changes', () => {
    const restart: Runbook = {
      id: 'restart-unit',
      name: 'Restart a service',
      icon: 'restart',
      why: 'Checks it comes back',
      risk: 'low',
      targets: ['web1', 'db1'],
      snapshot: false,
      params: [
        {
          key: 'unit',
          label: 'Service',
          kind: 'select',
          required: true,
          hostOptions: {
            web1: [{ value: 'nginx.service', label: 'nginx.service' }],
            db1: [{ value: 'postgresql.service', label: 'postgresql.service' }],
          },
        },
        { key: 'note', label: 'Note', kind: 'text' },
      ],
    };
    const unit = restart.params[0];
    if (!unit) throw new Error('no param');
    expect(paramOptions(unit, 'db1')).toEqual([{ value: 'postgresql.service', label: 'postgresql.service' }]);
    expect(paramOptions(unit, 'other')).toEqual([]);
    expect(paramDefaults(restart, 'web1')).toEqual({ unit: 'nginx.service', note: '' });
    expect(forHost(restart, { unit: 'nginx.service', note: 'keep' }, 'db1')).toEqual({
      unit: 'postgresql.service',
      note: 'keep',
    });
  });

  it('reports the first problem in a few words', () => {
    expect(paramError(grow.params, { size: 1000 })).toBeNull();
    expect(paramError(grow.params, { size: '' })).toBe('New size needed');
    expect(paramError(grow.params, { size: 500 })).toBe('New size: at least 750 GB');
    expect(paramError(grow.params, { size: 'big' })).toBe('New size: a number');
    expect(paramError(runCmd.params, { hosts: [], command: 'uptime' })).toBe('Hosts needed');
  });

  it('sends numbers as numbers and drops blanks', () => {
    expect(planParams(grow.params, { size: '1200' })).toEqual({ size: 1200 });
    expect(planParams(runCmd.params, { hosts: ['devbox'], command: '' })).toEqual({ hosts: ['devbox'] });
  });
});

describe('plan preview', () => {
  it('counts down to expiry', () => {
    expect(secondsLeft(plan, NOW)).toBe(300);
    expect(secondsLeft(plan, NOW + 400_000)).toBe(0);
    expect(formatCountdown(65)).toBe('1:05');
  });

  it('only lets the owner run an enabled, unblocked, unexpired plan', () => {
    expect(runBlockedReason(true, plan, NOW)).toBeNull();
    expect(runBlockedReason(false, plan, NOW)).toBe('Actions are off');
    expect(runBlockedReason(true, { ...plan, blockers: ['Guest agent off'] }, NOW)).toBe('Guest agent off');
    expect(runBlockedReason(true, plan, NOW + 600_000)).toBe('Plan expired');
  });

  it('warns when a step cannot be undone, in the runbook preview and an assistant request alike', () => {
    expect(cantBeUndone(plan)).toBe(false);
    const steps = plan.steps.map((step, i) => (i === 1 ? { ...step, irreversible: true } : step));
    expect(cantBeUndone({ steps })).toBe(true);
  });
});

describe('run progress', () => {
  it('polls every 2 s while active, stops when finished or capped', () => {
    expect(runPollInterval(baseRun, 0)).toBe(RUN_POLL_MS);
    expect(runPollInterval({ status: 'awaiting-approval' }, 3)).toBe(RUN_POLL_MS);
    expect(runPollInterval({ status: 'done' }, 3)).toBe(false);
    expect(runPollInterval(baseRun, RUN_POLL_MAX)).toBe(false);
    expect(runPollInterval(undefined, 0)).toBe(false);
  });

  it('finds the current step and its last output line', () => {
    const run: ActionRun = {
      ...baseRun,
      steps: [
        { label: 'Snapshot', state: 'done', output: ['ok'] },
        { label: 'Resize', state: 'running', output: ['resizing', 'scsi0 1000G'] },
        { label: 'Grow', state: 'pending' },
      ],
    };
    expect(currentStepIndex(run.steps)).toBe(1);
    expect(liveLine(run)).toBe('scsi0 1000G');
    expect(liveLine({ steps: [{ label: 'Grow', state: 'running' }] })).toBe('Grow …');
  });

  it('allows roll back only after a done run while the snapshot is kept', () => {
    const done: ActionRun = { ...baseRun, status: 'done', rollback: { available: true, until: inMs(60_000) } };
    expect(canRollBack(done, NOW)).toBe(true);
    expect(canRollBack(done, NOW + 120_000)).toBe(false);
    expect(canRollBack({ ...done, status: 'failed' }, NOW)).toBe(false);
    expect(canRollBack({ ...done, rollback: { available: false } }, NOW)).toBe(false);
  });

  it('offers release only once Keepwatch stopped checking the host', () => {
    const failed: ActionRun = { ...baseRun, status: 'failed' };
    expect(canRelease({ ...failed, held: 'checking' })).toBe(false);
    expect(holdLabel({ ...failed, held: 'checking' })).toBe('Checking host');
    expect(canRelease({ ...failed, held: 'awaiting-release' })).toBe(true);
    expect(holdLabel({ ...failed, held: 'awaiting-release' })).toBe('Host held');
    expect(canRelease(failed)).toBe(false);
    expect(holdLabel(failed)).toBeUndefined();
  });
});

describe('demo simulation', () => {
  it('advances one step per DEMO_STEP_MS and finishes with a rollback window', () => {
    const mid = simulateRun(baseRun, plan, NOW, NOW + DEMO_STEP_MS * 1.5);
    expect(mid.status).toBe('running');
    expect(mid.steps.map((s) => s.state)).toEqual(['done', 'running', 'pending']);
    expect(mid.steps[0]?.output).toEqual(['qm snapshot 122 kw-x']);
    expect(mid.progress).toBeCloseTo(0.5, 2);

    const end = simulateRun(baseRun, plan, NOW, NOW + DEMO_STEP_MS * 3);
    expect(end.status).toBe('done');
    expect(end.progress).toBe(1);
    expect(end.rollback?.available).toBe(true);
    expect(canRollBack(end, NOW + DEMO_STEP_MS * 3)).toBe(true);
  });

  it('leaves finished or cancelled runs alone', () => {
    const cancelled = { ...baseRun, status: 'cancelled' as const };
    expect(simulateRun(cancelled, plan, NOW, NOW + 99_000)).toBe(cancelled);
  });
});

describe('mapping', () => {
  it('maps runbook glyphs and filters runbooks per host', () => {
    expect(runbookIcon('terminal')).toBe('term');
    expect(runbookIcon('unknown')).toBe('bolt');
    expect(runbooksForHost([grow, runCmd], 'media').map((r) => r.id)).toEqual(['run-command']);
  });
});
