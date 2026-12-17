/**
 * Lead wiring for notifications and power schedules: routes, owner gating, the store's notifier hook and the engine's
 * combined pre-approval. Invented hosts and example.test URLs only; demo deliveries contact nothing.
 */
import { expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ActionPlan,
  ActionRun,
  ActionsView,
  Approval,
  Finding,
  NotifyResult,
  NotifyView,
  PowerSchedule,
} from '@keepwatch/shared';
import { createApi } from '../src/api';
import { newCredential, writePrivate } from '../src/auth';
import { parseConfig } from '../src/config';
import { Keepwatch } from '../src/store/snapshot';

const send = (method: string, data: unknown, cookie = ''): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(data),
});
const post = (data: unknown, cookie = '') => send('POST', data, cookie);

const schedule = { hostId: 'media', off: '23:30', on: '07:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] };
const ownerOnly: [string, RequestInit][] = [
  ['/api/schedules', post(schedule)],
  ['/api/schedules/sched-x', send('PATCH', { active: false })],
  ['/api/schedules/sched-x', { method: 'DELETE' }],
  ['/api/notify/test', post({})],
];
const notifyDemo = `notify:
  enabled: true
  quiet_hours: '22:00-07:00'
  channels:
    - {kind: ntfy, url: 'https://ntfy.example.test', topic: lab-alerts}`;

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

test('live without an owner password: schedule changes and notify tests are refused, reads work', async () => {
  const watch = new Keepwatch(
    parseConfig('mode: live\nactions: {enabled: true}\ncollectors: {checks: {enabled: false}}'),
    { memory: true },
  );
  const api = createApi(watch);
  try {
    for (const [path, init] of ownerOnly) {
      const response = await api.request(path, init);
      expect(response.status).toBe(403);
    }
    expect(await (await api.request('/api/notify/test', post({}))).json()).toEqual({
      error: 'Set an owner password before sending tests',
    });
    expect(await (await api.request('/api/schedules')).json()).toEqual([]);
    const actions = (await (await api.request('/api/actions')).json()) as ActionsView;
    expect(actions.schedules).toEqual([]);
    const notify = (await (await api.request('/api/notify')).json()) as NotifyView;
    expect(notify).toMatchObject({ enabled: false, minSeverity: 'warn', channels: [] });
  } finally {
    await watch.close();
  }
});

test('with an owner password: signed out gets 401, the owner reaches schedules and notify', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-wiring-'));
  const password = newCredential();
  writePrivate(
    join(dir, 'password.hash'),
    await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const watch = new Keepwatch(
    parseConfig(`mode: live
server: {data_dir: ${dir}}
auth: {password_hash_file: ${join(dir, 'password.hash')}}
actions: {enabled: true}
collectors: {checks: {enabled: false}}`),
    { memory: true },
  );
  const api = createApi(watch);
  try {
    for (const path of ['/api/schedules', '/api/notify']) expect((await api.request(path)).status).toBe(401);
    for (const [path, init] of ownerOnly) expect((await api.request(path, init)).status).toBe(401);

    const login = await api.request('/api/auth/login', post({ password }));
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    // Unknown schedules are 404, past the owner check.
    expect((await api.request('/api/schedules/sched-x', send('PATCH', { active: false }, cookie))).status).toBe(404);
    expect((await api.request('/api/schedules/sched-x', { method: 'DELETE', headers: { cookie } })).status).toBe(404);
    expect((await api.request('/api/schedules', post({ ...schedule, days: [] }, cookie))).status).toBe(400);
    expect((await api.request('/api/schedules/sched-x', send('PATCH', { active: 'no' }, cookie))).status).toBe(400);
    // No channels configured: the test reports that instead of sending anything.
    const result = (await (await api.request('/api/notify/test', post({}, cookie))).json()) as NotifyResult;
    expect(result).toMatchObject({ test: true, ok: false, channels: [] });
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

test('demo: schedules are seeded per set, shown in /api/actions, and can be paused, deleted and created', async () => {
  const watch = new Keepwatch(parseConfig('mode: demo'), { memory: true });
  const api = createApi(watch);
  const list = async () => (await (await api.request('/api/schedules')).json()) as PowerSchedule[];
  try {
    const actions = (await (await api.request('/api/actions')).json()) as ActionsView;
    expect(actions.schedules?.map((s) => [s.id, s.hostId, s.active, s.lastRun?.status])).toEqual([
      ['sched-games', 'games', true, 'done'],
    ]);
    expect(actions.schedules?.[0]?.nextOff).toBeString();
    expect((await api.request('/api/demo', post({ set: 'incident' }))).status).toBe(200);
    expect((await list())[0]?.lastRun).toMatchObject({ action: 'off', status: 'failed', note: 'Shutdown failed' });

    const paused = await api.request('/api/schedules/sched-games', send('PATCH', { active: false }));
    expect(await paused.json()).toMatchObject({ id: 'sched-games', active: false });
    const [stopped] = await list();
    expect(stopped?.active).toBe(false);
    expect(stopped?.nextOff).toBeUndefined();
    expect(await (await api.request('/api/schedules/sched-games', { method: 'DELETE' })).json()).toEqual({ ok: true });
    expect(await list()).toEqual([]);

    // Saving is a plan the owner approves; the simulated run stores the schedule.
    const plan = (await (await api.request('/api/schedules', post(schedule))).json()) as ActionPlan;
    expect(plan).toMatchObject({ runbookId: 'power-schedule', hostId: 'media', params: { off: '23:30', on: '07:00' } });
    expect(plan.steps).toEqual([
      { label: 'Save power schedule', where: 'keepwatch', command: 'Stop media at 23:30, start at 07:00, Mon–Fri' },
    ]);
    expect(await list()).toEqual([]);
    expect((await api.request('/api/actions/run', post({ planId: plan.id }))).status).toBe(200);
    const saved = await until(list, (items) => items.length > 0);
    expect(saved.map((s) => [s.hostId, s.off, s.on, s.days.join(',')])).toEqual([
      ['media', '23:30', '07:00', 'mon,tue,wed,thu,fri'],
    ]);
    // Switching sets reseeds the fixtures.
    await api.request('/api/demo', post({ set: 'typical' }));
    expect((await list()).map((s) => s.id)).toEqual(['sched-games']);
  } finally {
    await watch.close();
  }
});

test('demo notify: view shows kind and host only; tests are simulated', async () => {
  const watch = new Keepwatch(parseConfig(`mode: demo\n${notifyDemo}`), { memory: true });
  const api = createApi(watch);
  try {
    const view = (await (await api.request('/api/notify')).json()) as NotifyView;
    expect(view).toEqual({
      enabled: true,
      minSeverity: 'warn',
      approvals: true,
      resolved: false,
      quietHours: '22:00-07:00',
      channels: [{ kind: 'ntfy', host: 'ntfy.example.test' }],
    });
    expect(JSON.stringify(view)).not.toContain('lab-alerts');
    const result = (await (await api.request('/api/notify/test', post({}))).json()) as NotifyResult;
    expect(result).toMatchObject({
      test: true,
      ok: true,
      channels: [{ kind: 'ntfy', host: 'ntfy.example.test', ok: true }],
    });
    expect(((await (await api.request('/api/notify')).json()) as NotifyView).last).toEqual(result);
  } finally {
    await watch.close();
  }
});

test('the server process tells the notifier about every publish; the stdio process never does', async () => {
  for (const actionsPassive of [false, true]) {
    const watch = new Keepwatch(parseConfig(`mode: demo\n${notifyDemo}`), { memory: true, actionsPassive });
    const onSnapshot = mock(
      async (_findings: readonly Finding[], _approvals: readonly Approval[], _muted?: readonly Finding[]) => {},
    );
    const start = mock(() => {});
    watch.notifier.onSnapshot = onSnapshot;
    watch.notifier.start = start;
    try {
      watch.start();
      // Only the server drains what an earlier run left waiting.
      expect(start).toHaveBeenCalledTimes(actionsPassive ? 0 : 1);
      watch.switchDemo('incident');
      if (actionsPassive) expect(onSnapshot).not.toHaveBeenCalled();
      else {
        expect(onSnapshot).toHaveBeenCalledTimes(1);
        expect(onSnapshot.mock.calls[0]).toEqual([watch.read().findings, watch.actions.approvals(), []]);
      }
    } finally {
      await watch.close();
    }
  }
});

test('a schedule request starts at once when cloud or schedule pre-approves it, and waits otherwise', async () => {
  const cases: [boolean, boolean, ActionRun['status']][] = [
    [false, false, 'awaiting-approval'],
    [true, false, 'running'],
    [false, true, 'running'],
  ];
  for (const [cloud, schedules, status] of cases) {
    const watch = new Keepwatch(parseConfig('mode: demo'), { memory: true });
    watch.cloud.preApproved = () => cloud;
    watch.schedules.preApproved = () => schedules;
    try {
      const plan = await watch.actions.plan({ runbookId: 'stop-guest', hostId: 'media', params: {} });
      const run = await watch.actions.run(plan.id, 'schedule');
      expect([cloud, schedules, run.status]).toEqual([cloud, schedules, status]);
    } finally {
      await watch.close();
    }
  }
});
