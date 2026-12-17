import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Approval, Finding } from '@keepwatch/shared';
import { parseConfig } from '../src/config';
import { type Fetch, type Message, request, SIGNATURE_HEADER, send } from '../src/notify/channels';
import {
  createNotifier,
  inQuietHours,
  type Notifier,
  type NotifyConfig,
  notifySchema,
  type Subject,
} from '../src/notify/index';

/** Invented channels and secrets only. Nothing here contacts a real service: every send goes to `fakeFetch`. */
const TOKEN = 'tk_fake_ntfy_token_123';
const TOPIC = 'lab-alerts-secret-topic';
const DISCORD = 'https://discord.example.test/api/webhooks/1/fake-webhook-token';
const HMAC_KEY = 'fake-hmac-key';
const PUSH_TOKEN = 'afakepushoverapptoken000000000';
const PUSH_USER = 'ufakepushoveruserkey0000000000';

let dir = '';
const notifiers: Notifier[] = [];
afterEach(() => {
  for (const notifier of notifiers.splice(0)) notifier.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function secrets() {
  dir = mkdtempSync(join(tmpdir(), 'kw-notify-'));
  const file = (name: string, value: string) => {
    const path = join(dir, name);
    writeFileSync(path, `${value}\n`, { mode: 0o600 });
    return path;
  };
  return {
    token: file('ntfy', TOKEN),
    discord: file('discord', DISCORD),
    hmac: file('hmac', HMAC_KEY),
    pushToken: file('pushover-token', PUSH_TOKEN),
    pushUser: file('pushover-user', PUSH_USER),
  };
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  raw: string;
}

function fakeFetch(respond: (url: string) => Response | Promise<Response> = () => new Response('ok')) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const raw = String(init.body);
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(raw), raw });
    return respond(url);
  };
  return { calls, fetch };
}

function clock(start: string) {
  let at = new Date(start).getTime();
  let jump = 0;
  return {
    /** Each read returns the time, then moves it on by what `afterNextRead` asked for, once. */
    now: () => {
      const read = new Date(at);
      at += jump;
      jump = 0;
      return read;
    },
    advance: (ms: number) => (at += ms),
    /** A boundary that passes right after the next read, between two reads of one drain. */
    afterNextRead: (ms: number) => {
      jump = ms;
    },
  };
}

/** One pending wake at a time, like the notifier's. `fire` runs it and waits for the drain it starts. */
function fakeTimer() {
  const pending: { wake: () => void; ms: number }[] = [];
  return {
    pending,
    timer: (wake: () => void, ms: number) => {
      const entry = { wake, ms };
      pending.push(entry);
      return () => {
        pending.splice(pending.indexOf(entry) >>> 0, 1);
      };
    },
    async fire() {
      const entry = pending.shift();
      entry?.wake();
      await Bun.sleep(1);
    },
  };
}

const MIN = 60_000;
const ntfy = { kind: 'ntfy', url: 'https://ntfy.example.test', topic: TOPIC } as const;

function setup(
  overrides: Partial<Record<keyof NotifyConfig, unknown>> = {},
  options: {
    start?: string;
    publicUrl?: string;
    demo?: boolean;
    dataDir?: string;
    fetch?: Fetch;
    suppress?: (subject: Subject) => boolean;
    timer?: (wake: () => void, ms: number) => () => void;
  } = {},
) {
  const config = notifySchema.parse({ enabled: true, channels: [ntfy], ...overrides });
  const time = clock(options.start ?? '2026-12-11T12:00:00Z');
  const fake = fakeFetch();
  const logs: string[] = [];
  const notifier = createNotifier(config, {
    dataDir: options.dataDir ?? '',
    memory: !options.dataDir,
    timezone: 'UTC',
    publicUrl: options.publicUrl,
    demo: options.demo,
    fetch: options.fetch ?? fake.fetch,
    now: time.now,
    log: (line) => logs.push(line),
    suppress: options.suppress,
    timer: options.timer ?? fakeTimer().timer,
  });
  notifiers.push(notifier);
  return { notifier, time, calls: fake.calls, logs };
}

const finding = (id: string, severity: Finding['severity'] = 'warn', extra: Partial<Finding> = {}): Finding => ({
  id,
  severity,
  title: `Disk ${id} nearly full`,
  source: 'rule',
  basedOn: ['Disk 91%', 'Up 4% this week', 'Pool local-lvm', 'extra line'],
  link: { page: 'host', id: 'pve:qemu:101' },
  ...extra,
});

const approval = (id: string, status: Approval['status'] = 'pending'): Approval => ({
  id,
  kind: 'mcp-tool',
  status,
  requestedBy: { by: 'assistant', client: 'claude', at: '2026-12-11T12:00:00Z' },
  tool: 'actions.plan',
  expiresAt: '2026-12-11T12:30:00Z',
});

describe('notify config', () => {
  test('is off by default and lives under notify', () => {
    expect(parseConfig('').notify).toEqual({
      enabled: false,
      min_severity: 'warn',
      approvals: true,
      resolved: false,
      channels: [],
    });
    const config = parseConfig(
      'notify:\n  enabled: true\n  quiet_hours: "22:00-07:00"\n  channels:\n    - { kind: discord, webhook_file: /run/kw/discord }\n',
    );
    expect(config.notify.channels).toEqual([{ kind: 'discord', webhook_file: '/run/kw/discord' }]);
  });

  test('takes secrets from files only and checks quiet hours', () => {
    expect(notifySchema.safeParse({ channels: [{ kind: 'discord', webhook_file: 'env:HOOK' }] }).success).toBe(false);
    expect(
      notifySchema.safeParse({ channels: [{ kind: 'webhook', url: 'https://u:p@hook.example.test' }] }).success,
    ).toBe(false);
    for (const bad of ['22:00', '25:00-07:00', '07:00-07:00', '22:00-07:00-08:00']) {
      expect(notifySchema.safeParse({ quiet_hours: bad }).success).toBe(false);
    }
  });

  test('quiet hours wrap midnight in the lab timezone', () => {
    const at = (iso: string) => inQuietHours('22:00-07:00', new Date(iso), 'UTC');
    expect([at('2026-12-11T21:59:00Z'), at('2026-12-11T22:00:00Z'), at('2026-12-12T06:59:00Z')]).toEqual([
      false,
      true,
      true,
    ]);
    expect(at('2026-12-12T07:00:00Z')).toBe(false);
    // 09:00 UTC is 22:00 in Auckland (NZDT, +13).
    expect(inQuietHours('22:00-07:00', new Date('2026-12-11T09:00:00Z'), 'Pacific/Auckland')).toBe(true);
    expect(inQuietHours('01:00-05:00', new Date('2026-12-11T03:00:00Z'), 'UTC')).toBe(true);
  });
});

describe('notifier', () => {
  test('sends a new finding once per id, again only when its severity rises', async () => {
    const { notifier, calls, time } = setup();
    await notifier.onSnapshot([finding('a')], []);
    time.advance(MIN);
    await notifier.onSnapshot([finding('a')], []);
    await notifier.onSnapshot([finding('a')], []);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({
      title: 'Disk a nearly full',
      message: 'Disk 91%\nUp 4% this week\nPool local-lvm',
    });
    await notifier.onSnapshot([finding('a', 'crit')], []);
    await notifier.onSnapshot([finding('a', 'warn')], []);
    await notifier.onSnapshot([finding('a', 'crit')], []);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body.priority).toBe(5);
  });

  test('filters by min_severity', async () => {
    const { notifier, calls } = setup({ min_severity: 'crit' });
    await notifier.onSnapshot([finding('a', 'info'), finding('b', 'warn'), finding('c', 'crit')], []);
    expect(calls.map((call) => call.body.title)).toEqual(['Disk c nearly full']);
  });

  test('does nothing when off or without channels', async () => {
    for (const overrides of [{ enabled: false }, { channels: [] }]) {
      const { notifier, calls } = setup(overrides);
      await notifier.onSnapshot([finding('a', 'crit')], [approval('x')]);
      expect(calls).toHaveLength(0);
    }
  });

  test('tells about each waiting approval once, unless approvals is off', async () => {
    const { notifier, calls } = setup({}, { publicUrl: 'https://keepwatch.example.test/' });
    await notifier.onSnapshot([], [approval('x'), approval('y', 'approved')]);
    await notifier.onSnapshot([], [approval('x')]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({
      title: 'Approval waiting',
      message: 'actions.plan\nAsked by assistant (claude)',
      click: 'https://keepwatch.example.test/assistant',
    });
    const off = setup({ approvals: false });
    await off.notifier.onSnapshot([], [approval('x')]);
    expect(off.calls).toHaveLength(0);
  });

  test('holds non-crit messages in quiet hours and sends one digest afterwards', async () => {
    const { notifier, calls, time } = setup({ quiet_hours: '22:00-07:00' }, { start: '2026-12-11T23:00:00Z' });
    await notifier.onSnapshot([finding('a'), finding('b'), finding('c', 'crit')], [approval('x')]);
    expect(calls.map((call) => call.body.title)).toEqual(['Disk c nearly full']);
    time.advance(8 * 60 * MIN);
    await notifier.onSnapshot([finding('a'), finding('b'), finding('c', 'crit')], []);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toMatchObject({
      title: '3 alerts during quiet hours',
      message: 'Approval waiting\nDisk a nearly full\nDisk b nearly full',
      priority: 4,
    });
    await notifier.onSnapshot([finding('a'), finding('b')], []);
    expect(calls).toHaveLength(2);
  });

  test('sends at most 10 per 10 minutes; the overflow becomes one summary', async () => {
    const { notifier, calls, time } = setup();
    const many = Array.from({ length: 15 }, (_, i) => finding(`f${i}`));
    await notifier.onSnapshot(many, []);
    expect(calls).toHaveLength(10);
    expect(calls[9]?.body).toMatchObject({
      title: '6 more alerts',
      message: 'Disk f9 nearly full\nDisk f10 nearly full\n+4 more',
    });
    // The window is full: the next new finding waits for room, then goes out on its own.
    time.advance(MIN);
    await notifier.onSnapshot([...many, finding('late')], []);
    expect(calls).toHaveLength(10);
    time.advance(10 * MIN);
    await notifier.onSnapshot([...many, finding('late')], []);
    expect(calls.map((call) => call.body.title).slice(10)).toEqual(['Disk late nearly full']);
  });

  test('sends resolved messages after 15 minutes gone, when asked', async () => {
    const { notifier, calls, time } = setup({ resolved: true });
    await notifier.onSnapshot([finding('a')], []);
    time.advance(10 * MIN);
    await notifier.onSnapshot([], []);
    expect(calls).toHaveLength(1);
    time.advance(6 * MIN);
    await notifier.onSnapshot([], []);
    expect(calls[1]?.body).toMatchObject({ title: 'Resolved: Disk a nearly full', priority: 3 });
    expect(calls[1]?.body.tags).toContain('white_check_mark');
  });

  test('remembers sent ids across a restart, even after downtime', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-db-'));
    try {
      const first = setup({ resolved: true }, { dataDir });
      await first.notifier.onSnapshot([finding('a')], [approval('x')]);
      first.notifier.close();
      const second = setup({ resolved: true }, { dataDir, start: '2026-12-11T14:00:00Z' });
      await second.notifier.onSnapshot([], []);
      await second.notifier.onSnapshot([finding('a')], [approval('x')]);
      expect(first.calls).toHaveLength(2);
      expect(second.calls).toHaveLength(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a digest lists approvals first, so many held findings never hide one', async () => {
    const { notifier, calls, time } = setup({ quiet_hours: '22:00-07:00' }, { start: '2026-12-11T23:00:00Z' });
    const many = Array.from({ length: 250 }, (_, i) => finding(`f${i}`));
    await notifier.onSnapshot(many, []);
    time.advance(MIN);
    await notifier.onSnapshot(many, [approval('x')]);
    time.advance(8 * 60 * MIN);
    await notifier.onSnapshot(many, [approval('x')]);
    expect(calls.map((call) => [call.body.title, call.body.message])).toEqual([
      ['251 alerts during quiet hours', 'Approval waiting\nDisk f0 nearly full\n+249 more'],
    ]);
  });

  test('a rate-limited message held back by quiet hours that start meanwhile joins the digest', async () => {
    const { notifier, calls, time } = setup({ quiet_hours: '22:00-07:00' }, { start: '2026-12-11T21:50:00Z' });
    const ten = Array.from({ length: 10 }, (_, i) => finding(`f${i}`));
    await notifier.onSnapshot(ten, []);
    expect(calls).toHaveLength(10);
    time.advance(5 * MIN); // 21:55: the window is full, so it waits.
    await notifier.onSnapshot([...ten, finding('late')], []);
    time.advance(11 * MIN); // 22:06: room again, but quiet hours have begun.
    await notifier.onSnapshot([...ten, finding('late')], []);
    expect(calls).toHaveLength(10);
    time.advance(9 * 60 * MIN);
    await notifier.onSnapshot([...ten, finding('late')], []);
    expect(calls.slice(10).map((call) => [call.body.title, call.body.message])).toEqual([
      ['1 alert during quiet hours', 'Disk late nearly full'],
    ]);
  });

  test('quiet hours that begin while the window is full hold what waits, even with no room yet', async () => {
    const { notifier, calls, time } = setup({ quiet_hours: '22:00-22:05' }, { start: '2026-12-11T21:50:00Z' });
    const ten = Array.from({ length: 10 }, (_, i) => finding(`f${i}`));
    await notifier.onSnapshot(ten, []);
    time.advance(9 * MIN); // 21:59: no room, so both wait.
    const all = [...ten, finding('x'), finding('y')];
    await notifier.onSnapshot(all, []);
    time.advance(2 * MIN); // 22:01: still no room, but quiet hours have begun.
    await notifier.onSnapshot(all, []);
    time.advance(9 * MIN); // 22:10: room, and quiet hours are over.
    await notifier.onSnapshot(all, []);
    expect(calls.slice(10).map((call) => [call.body.title, call.body.message])).toEqual([
      ['2 alerts during quiet hours', 'Disk x nearly full\nDisk y nearly full'],
    ]);
  });

  test('fresh messages go before the morning digest, as before the outbox', async () => {
    const { notifier, calls, time } = setup({ quiet_hours: '22:00-07:00' }, { start: '2026-12-11T23:00:00Z' });
    const warnings = Array.from({ length: 4 }, (_, i) => finding(`w${i}`));
    await notifier.onSnapshot(warnings, []);
    time.advance(8 * 60 * MIN);
    const crits = Array.from({ length: 10 }, (_, i) => finding(`c${i}`, 'crit'));
    await notifier.onSnapshot([...warnings, ...crits], []);
    // Nine crits on their own; the tenth and the digest's four share the last slot, as upstream sends them.
    expect(calls.map((call) => call.body.title)).toEqual([
      ...crits.slice(0, 9).map((f) => `Disk ${f.id} nearly full`),
      '5 more alerts',
    ]);
    expect(calls[9]?.body).toMatchObject({ message: 'Disk c9 nearly full\nDisk w0 nearly full\n+3 more', priority: 5 });
  });

  test('a timer sends what waits once the window frees or quiet hours end; close cancels it', async () => {
    const wake = fakeTimer();
    const { notifier, calls, time } = setup(
      { quiet_hours: '22:00-07:00' },
      { start: '2026-12-11T21:00:00Z', timer: wake.timer },
    );
    const ten = Array.from({ length: 10 }, (_, i) => finding(`f${i}`, 'crit'));
    await notifier.onSnapshot(ten, []);
    time.advance(MIN);
    await notifier.onSnapshot([...ten, finding('late', 'crit')], []);
    expect(calls).toHaveLength(10);
    expect(wake.pending.map(({ ms }) => ms)).toEqual([9 * MIN]);
    time.advance(9 * MIN);
    await wake.fire();
    expect(calls.map((call) => call.body.title).slice(10)).toEqual(['Disk late nearly full']);
    expect(wake.pending).toEqual([]);

    time.advance(60 * MIN); // 22:10: a warning is held; the timer is set for 07:00.
    await notifier.onSnapshot([...ten, finding('late', 'crit'), finding('w')], []);
    expect(wake.pending.map(({ ms }) => ms)).toEqual([(8 * 60 + 50) * MIN]);
    time.advance((8 * 60 + 50) * MIN);
    await wake.fire();
    expect(calls.at(-1)?.body.title).toBe('1 alert during quiet hours');
    expect(wake.pending).toEqual([]);

    time.advance(MIN);
    const more = Array.from({ length: 10 }, (_, i) => finding(`m${i}`, 'crit'));
    const all = [...ten, finding('late', 'crit'), finding('w'), ...more];
    await notifier.onSnapshot(all, []);
    await notifier.onSnapshot([...all, finding('last', 'crit')], []);
    expect(wake.pending).toHaveLength(1);
    notifier.close();
    expect(wake.pending).toEqual([]);
  });

  test('a waiting message wakes the timer when quiet hours begin, so it joins the digest', async () => {
    const wake = fakeTimer();
    const { notifier, calls, time } = setup(
      { quiet_hours: '22:00-07:00' },
      { start: '2026-12-11T21:55:00Z', timer: wake.timer },
    );
    const ten = Array.from({ length: 10 }, (_, i) => finding(`f${i}`));
    await notifier.onSnapshot(ten, []);
    time.advance(MIN);
    await notifier.onSnapshot([...ten, finding('late')], []);
    // 21:56: the edge at 22:00 comes before the room at 22:05.
    expect(wake.pending.map(({ ms }) => ms)).toEqual([4 * MIN]);
    time.advance(4 * MIN);
    await wake.fire();
    expect(wake.pending.map(({ ms }) => ms)).toEqual([9 * 60 * MIN]);
    time.advance(9 * 60 * MIN);
    await wake.fire();
    expect(calls.slice(10).map((call) => call.body.title)).toEqual(['1 alert during quiet hours']);
  });

  test('the rate window opening between two reads of one drain still sends what waits', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-race-'));
    try {
      const first = setup({}, { dataDir });
      const eleven = Array.from({ length: 11 }, (_, i) => finding(`f${i}`));
      await first.notifier.onSnapshot(eleven.slice(0, 10), []);
      await first.notifier.onSnapshot(eleven, []);
      first.notifier.close();
      // The drain finds no room a millisecond before the window frees; the window frees before it plans a wake.
      const wake = fakeTimer();
      const second = setup({}, { dataDir, start: '2026-12-11T12:09:59.999Z', timer: wake.timer });
      second.time.afterNextRead(1);
      second.notifier.start();
      await Bun.sleep(1);
      expect(second.calls.map((call) => call.body.title)).toEqual(['Disk f10 nearly full']);
      expect(wake.pending).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('quiet hours ending between two reads of one drain still send the digest', async () => {
    const wake = fakeTimer();
    const { notifier, calls, time } = setup(
      { quiet_hours: '22:00-07:00' },
      { start: '2026-12-11T23:00:00Z', timer: wake.timer },
    );
    await notifier.onSnapshot([finding('a')], []);
    expect(calls).toHaveLength(0);
    time.advance(8 * 60 * MIN - 1); // 06:59:59.999: still quiet when the drain looks, over when it plans.
    time.afterNextRead(1);
    await wake.fire();
    expect(calls.map((call) => call.body.title)).toEqual(['1 alert during quiet hours']);
    expect(wake.pending).toEqual([]);
  });

  test('quiet hours beginning between two reads of one drain, window full, still hold what waits', async () => {
    const wake = fakeTimer();
    const { notifier, calls, time } = setup(
      { quiet_hours: '22:00-07:00' },
      { start: '2026-12-11T21:52:00Z', timer: wake.timer },
    );
    const ten = Array.from({ length: 10 }, (_, i) => finding(`f${i}`));
    await notifier.onSnapshot(ten, []);
    time.advance(3 * MIN); // 21:55: no room, so it waits.
    await notifier.onSnapshot([...ten, finding('late')], []);
    expect(wake.pending.map(({ ms }) => ms)).toEqual([5 * MIN]);
    time.advance(5 * MIN - 1); // 21:59:59.999: not quiet yet when the drain looks, quiet when it plans.
    time.afterNextRead(1);
    await wake.fire();
    // Held for the digest, with a wake set for the end of quiet hours.
    expect(wake.pending.map(({ ms }) => ms)).toEqual([9 * 60 * MIN]);
    time.advance(9 * 60 * MIN);
    await wake.fire();
    expect(calls.slice(10).map((call) => [call.body.title, call.body.message])).toEqual([
      ['1 alert during quiet hours', 'Disk late nearly full'],
    ]);
  });

  test('start sends what an earlier run left waiting, with no snapshot needed', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-start-'));
    try {
      const first = setup({}, { dataDir });
      const eleven = Array.from({ length: 11 }, (_, i) => finding(`f${i}`));
      await first.notifier.onSnapshot(eleven.slice(0, 10), []);
      await first.notifier.onSnapshot(eleven, []);
      first.notifier.close();
      const wake = fakeTimer();
      const second = setup({}, { dataDir, start: '2026-12-11T12:05:00Z', timer: wake.timer });
      second.notifier.start();
      await Bun.sleep(1);
      expect(second.calls).toHaveLength(0);
      expect(wake.pending.map(({ ms }) => ms)).toEqual([5 * MIN]);
      second.time.advance(5 * MIN);
      await wake.fire();
      expect(second.calls.map((call) => call.body.title)).toEqual(['Disk f10 nearly full']);
      const off = setup({ enabled: false }, { dataDir, timer: wake.timer });
      off.notifier.start();
      await Bun.sleep(1);
      expect(wake.pending).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('the rate limit holds across a restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-rate-'));
    try {
      const first = setup({}, { dataDir });
      const ten = Array.from({ length: 10 }, (_, i) => finding(`f${i}`));
      await first.notifier.onSnapshot(ten, []);
      expect(first.calls).toHaveLength(10);
      first.notifier.close();
      const second = setup({}, { dataDir, start: '2026-12-11T12:05:00Z' });
      await second.notifier.onSnapshot([...ten, finding('late')], []);
      expect(second.calls).toHaveLength(0);
      second.time.advance(5 * MIN);
      await second.notifier.onSnapshot([...ten, finding('late')], []);
      expect(second.calls.map((call) => call.body.title)).toEqual(['Disk late nearly full']);
      const db = new Database(join(dataDir, 'notify.db'));
      expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM sent').get()?.n).toBe(1);
      db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a change is recorded and queued together: a failed queue write loses nothing', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-fault-'));
    try {
      const { notifier, calls } = setup({ quiet_hours: '22:00-07:00' }, { dataDir, start: '2026-12-11T23:00:00Z' });
      await notifier.onSnapshot([], []);
      const db = new Database(join(dataDir, 'notify.db'));
      db.exec("CREATE TRIGGER fail BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
      await expect(notifier.onSnapshot([finding('a')], [approval('x')])).rejects.toThrow('disk full');
      expect(db.query('SELECT 1 FROM findings').all()).toEqual([]);
      expect(db.query('SELECT 1 FROM approvals').all()).toEqual([]);
      db.exec('DROP TRIGGER fail');
      db.close();
      await notifier.onSnapshot([finding('a')], [approval('x')]);
      notifier.close();
      const next = setup({ quiet_hours: '22:00-07:00' }, { dataDir, start: '2026-12-12T07:05:00Z' });
      await next.notifier.onSnapshot([finding('a')], []);
      expect([...calls, ...next.calls].map((call) => [call.body.title, call.body.message])).toEqual([
        ['2 alerts during quiet hours', 'Approval waiting\nDisk a nearly full'],
      ]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a send cut short by a restart goes again; nothing is lost', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-restart-'));
    try {
      const hung = setup(
        { quiet_hours: '22:00-07:00' },
        { dataDir, start: '2026-12-11T06:00:00Z', fetch: () => new Promise<Response>(() => {}) },
      );
      await hung.notifier.onSnapshot([finding('a')], []);
      hung.time.advance(65 * MIN);
      void hung.notifier.onSnapshot([finding('a')], []);
      await Bun.sleep(0);
      hung.notifier.close();
      const next = setup({ quiet_hours: '22:00-07:00' }, { dataDir, start: '2026-12-11T07:06:00Z' });
      await next.notifier.onSnapshot([finding('a')], []);
      expect(next.calls.map((call) => call.body.title)).toEqual(['1 alert during quiet hours']);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a failed channel is logged and not retried', async () => {
    const { fetch, calls } = fakeFetch(() => new Response('no', { status: 500 }));
    const { notifier, logs } = setup({}, { fetch });
    await notifier.onSnapshot([finding('a')], []);
    await notifier.onSnapshot([finding('a')], []);
    expect(calls).toHaveLength(1);
    expect(logs).toEqual(['notify: ntfy ntfy.example.test failed (HTTP 500)']);
  });

  test('snapshots during a send are queued behind it and each message goes once', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const { fetch, calls } = fakeFetch(async () => {
      if (first) {
        first = false;
        await gate;
      }
      return new Response('ok');
    });
    const { notifier } = setup({}, { fetch });
    const sending = notifier.onSnapshot([finding('a')], []);
    await Bun.sleep(0);
    const more = notifier.onSnapshot([finding('a'), finding('b')], []);
    const again = notifier.onSnapshot([finding('a'), finding('b')], [approval('x')]);
    release();
    await Promise.all([sending, more, again]);
    expect(calls.map((call) => call.body.title)).toEqual([
      'Disk a nearly full',
      'Disk b nearly full',
      'Approval waiting',
    ]);
  });

  test('suppress is asked right before each send; a dropped message takes no rate slot', async () => {
    const dropped = new Set<string>();
    const seen: Subject[] = [];
    const { fetch, calls } = fakeFetch(() => {
      dropped.add('b'); // Decided while the first message is out.
      return new Response('ok');
    });
    const { notifier } = setup(
      {},
      {
        fetch,
        suppress: (subject) => {
          seen.push(subject);
          return subject.findingId !== undefined && dropped.has(subject.findingId);
        },
      },
    );
    const eleven = Array.from({ length: 11 }, (_, i) => finding(`f${i}`, 'warn', { hostId: 'nas' }));
    await notifier.onSnapshot([finding('a'), finding('b'), ...eleven], [approval('x')]);
    expect(seen[0]).toEqual({ type: 'finding', findingId: 'a', hostId: undefined, hostKnown: true });
    expect(seen).toContainEqual({ type: 'finding', findingId: 'f0', hostId: 'nas', hostKnown: true });
    expect(seen).toContainEqual({ type: 'approval', findingId: undefined, hostId: undefined, hostKnown: true });
    // a, then nine more alone; b was dropped, so the last slot sums up the remaining three.
    expect(calls.map((call) => call.body.title)).toEqual([
      'Disk a nearly full',
      ...eleven.slice(0, 8).map((f) => `Disk ${f.id} nearly full`),
      '4 more alerts',
    ]);
    expect(calls.at(-1)?.body.message).toBe('Approval waiting\nDisk f8 nearly full\n+2 more');
  });

  test('a digest is built from what suppress leaves; nothing goes when it leaves nothing', async () => {
    const dropped = new Set(['a']);
    const suppress = ({ findingId }: Subject) => findingId !== undefined && dropped.has(findingId);
    const { notifier, calls, time } = setup(
      { quiet_hours: '22:00-07:00' },
      { start: '2026-12-11T06:00:00Z', suppress },
    );
    await notifier.onSnapshot([finding('a'), finding('b')], []);
    time.advance(65 * MIN);
    await notifier.onSnapshot([finding('a'), finding('b')], []);
    expect(calls.map((call) => [call.body.title, call.body.message])).toEqual([
      ['1 alert during quiet hours', 'Disk b nearly full'],
    ]);
    dropped.add('c');
    time.advance(-61 * MIN);
    await notifier.onSnapshot([finding('a'), finding('b'), finding('c')], []);
    time.advance(61 * MIN);
    await notifier.onSnapshot([finding('a'), finding('b'), finding('c')], []);
    expect(calls).toHaveLength(1);
  });

  test('upgrading a v2 notify.db keeps held messages and sent ids, and marks old findings host-unknown', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-v2-'));
    try {
      // The schema and rows exactly as v2 wrote them.
      const old = new Database(join(dataDir, 'notify.db'));
      old.exec(`CREATE TABLE findings (id TEXT PRIMARY KEY, severity TEXT NOT NULL, title TEXT NOT NULL, seen INTEGER NOT NULL);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE held (id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL);
        ALTER TABLE findings ADD COLUMN revision TEXT;
        PRAGMA user_version = 2;`);
      const seen = Date.parse('2026-12-11T23:00:00Z');
      old.query('INSERT INTO findings VALUES (?, ?, ?, ?, ?)').run('nas:full', 'warn', 'NAS full', seen, null);
      old.query('INSERT INTO findings VALUES (?, ?, ?, ?, ?)').run('a', 'warn', 'Disk a nearly full', seen, null);
      old.query('INSERT INTO approvals VALUES (?, ?)').run('x', seen);
      const held = (type: string, title: string) =>
        old
          .query('INSERT INTO held (message) VALUES (?)')
          .run(JSON.stringify({ type, severity: 'warn', title, basedOn: [], at: '2026-12-11T23:00:00.000Z' }));
      held('finding', 'NAS full');
      held('approval', 'Approval waiting');
      old.close();

      const subjects: Subject[] = [];
      const { notifier, calls, time } = setup(
        { quiet_hours: '22:00-07:00', resolved: true },
        {
          dataDir,
          start: '2026-12-12T07:05:00Z',
          suppress: (subject) => {
            subjects.push(subject);
            return false;
          },
        },
      );
      // `a` is still there and now has a host; `nas:full` cleared during the upgrade.
      await notifier.onSnapshot([finding('a', 'warn', { hostId: 'pve' })], [approval('x')]);
      expect(calls.map((call) => [call.body.title, call.body.message])).toEqual([
        ['2 alerts during quiet hours', 'Approval waiting\nNAS full'],
      ]);
      expect(subjects).toEqual([
        { type: 'finding', findingId: undefined, hostId: undefined, hostKnown: false },
        { type: 'approval', findingId: undefined, hostId: undefined, hostKnown: true },
      ]);
      subjects.length = 0;
      time.advance(16 * MIN);
      await notifier.onSnapshot([], []);
      // Each waiting message is asked about again before every send: compare what was asked, once each.
      expect([...new Set(subjects.map((subject) => JSON.stringify(subject)))].map((json) => JSON.parse(json))).toEqual([
        { type: 'resolved', findingId: 'nas:full', hostId: undefined, hostKnown: false },
        { type: 'resolved', findingId: 'a', hostId: 'pve', hostKnown: true },
      ]);
      expect(calls.slice(1).map((call) => call.body.title)).toEqual([
        'Resolved: NAS full',
        'Resolved: Disk a nearly full',
      ]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('an older release still runs on the upgraded notify.db, and what it held is picked up again', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-notify-down-'));
    try {
      const first = setup({ quiet_hours: '22:00-07:00' }, { dataDir, start: '2026-12-11T23:00:00Z' });
      await first.notifier.onSnapshot([finding('a')], []);
      first.notifier.close();
      // What v2 does with this file: skip its migrations (user_version is past them) and hold into `held`.
      const old = new Database(join(dataDir, 'notify.db'));
      expect(old.query('SELECT * FROM held').all()).toEqual([]);
      old.query('INSERT INTO held (message) VALUES (?)').run(
        JSON.stringify({
          type: 'finding',
          severity: 'warn',
          title: 'NAS full',
          basedOn: [],
          at: '2026-12-11T23:30:00Z',
        }),
      );
      old.close();
      const next = setup({ quiet_hours: '22:00-07:00' }, { dataDir, start: '2026-12-12T07:05:00Z' });
      await next.notifier.onSnapshot([finding('a')], []);
      expect(next.calls.map((call) => [call.body.title, call.body.message])).toEqual([
        ['2 alerts during quiet hours', 'Disk a nearly full\nNAS full'],
      ]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('demo mode never calls fetch', async () => {
    const { notifier, calls } = setup({}, { demo: true });
    await notifier.onSnapshot([finding('a', 'crit')], []);
    const result = await notifier.test();
    expect(calls).toHaveLength(0);
    expect(result.ok).toBe(true);
    expect(notifier.view().last?.test).toBe(true);
  });
});

describe('channels', () => {
  const message = {
    type: 'finding' as const,
    severity: 'crit' as const,
    title: 'Disk 2 wearing out',
    basedOn: ['12 bad sectors'],
    link: 'https://keepwatch.example.test/hosts/nas',
    at: '2026-12-11T12:00:00.000Z',
  };

  test('ntfy: JSON publish with priority, tags, click and bearer token', async () => {
    const { token } = secrets();
    const [url, init] = await request({ ...ntfy, url: 'https://ntfy.example.test/', token_file: token }, message);
    expect(url).toBe('https://ntfy.example.test/');
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    expect(JSON.parse(String(init.body))).toEqual({
      topic: TOPIC,
      title: 'Disk 2 wearing out',
      message: '12 bad sectors',
      priority: 5,
      tags: ['rotating_light', 'keepwatch'],
      click: message.link,
    });
    const [, plain] = await request(ntfy, { ...message, severity: 'warn', link: undefined });
    expect(plain.headers).not.toHaveProperty('Authorization');
    expect(JSON.parse(String(plain.body))).not.toHaveProperty('click');
  });

  test('discord: one embed from the webhook file, no mentions', async () => {
    const { discord } = secrets();
    const [url, init] = await request({ kind: 'discord', webhook_file: discord }, message);
    expect(url).toBe(DISCORD);
    expect(JSON.parse(String(init.body))).toEqual({
      embeds: [
        {
          title: 'Disk 2 wearing out',
          description: '12 bad sectors',
          color: 0xd64545,
          timestamp: message.at,
          url: message.link,
        },
      ],
      allowed_mentions: { parse: [] },
    });
  });

  test('webhook: JSON body signed with HMAC-SHA256 when a secret is set', async () => {
    const { hmac } = secrets();
    const [url, init] = await request(
      { kind: 'webhook', url: 'https://hook.example.test/in', secret_file: hmac },
      message,
    );
    const body = String(init.body);
    expect(url).toBe('https://hook.example.test/in');
    expect(JSON.parse(body)).toEqual({
      type: 'finding',
      severity: 'crit',
      title: 'Disk 2 wearing out',
      basedOn: ['12 bad sectors'],
      link: message.link,
      at: message.at,
    });
    const headers = init.headers as Record<string, string>;
    expect(headers[SIGNATURE_HEADER]).toBe(`sha256=${createHmac('sha256', HMAC_KEY).update(body).digest('hex')}`);
    const [, unsigned] = await request({ kind: 'webhook', url: 'https://hook.example.test/in' }, message);
    expect(unsigned.headers).not.toHaveProperty(SIGNATURE_HEADER);
  });

  test('pushover: form post with mapped priority, link and options from config', async () => {
    const { pushToken, pushUser } = secrets();
    const channel = notifySchema.parse({
      channels: [{ kind: 'pushover', token_file: pushToken, user_file: pushUser, device: 'phone', sound: 'siren' }],
    }).channels[0];
    if (channel?.kind !== 'pushover') throw new Error('expected pushover');
    const [url, init] = await request(channel, message);
    expect(url).toBe('https://api.pushover.net/1/messages.json');
    expect(init.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      token: PUSH_TOKEN,
      user: PUSH_USER,
      title: 'Disk 2 wearing out',
      message: '12 bad sectors',
      priority: '1',
      timestamp: String(Date.parse(message.at) / 1000),
      url: message.link,
      url_title: 'Open Keepwatch',
      device: 'phone',
      sound: 'siren',
    });
    const priority = async (extra: Partial<Message>) =>
      new URLSearchParams(String((await request(channel, { ...message, ...extra }))[1].body)).get('priority');
    expect([
      await priority({ severity: 'warn' }),
      await priority({ severity: 'info' }),
      await priority({ type: 'resolved' }),
    ]).toEqual(['0', '-1', '-1']);
    const [, plain] = await request(
      { ...channel, device: undefined, sound: undefined },
      { ...message, link: undefined },
    );
    const form = new URLSearchParams(String(plain.body));
    for (const key of ['url', 'url_title', 'device', 'sound', 'retry', 'expire']) expect(form.has(key)).toBe(false);
  });

  test('pushover: emergency priority only when opted in, with retry and expire', async () => {
    const { pushToken, pushUser } = secrets();
    const parse = (extra: Record<string, unknown>) =>
      notifySchema.safeParse({
        channels: [{ kind: 'pushover', token_file: pushToken, user_file: pushUser, ...extra }],
      });
    expect(parse({ crit_priority: 3 }).success).toBe(false);
    expect(parse({ retry: 10 }).success).toBe(false);
    expect(parse({ user_file: 'env:PUSHOVER_USER' }).success).toBe(false);
    expect(parse({ device: 'a phone' }).success).toBe(false);
    const channel = parse({ crit_priority: 2, retry: 60, expire: 1800 }).data?.channels[0];
    if (channel?.kind !== 'pushover') throw new Error('expected pushover');
    const form = new URLSearchParams(String((await request(channel, message))[1].body));
    expect([form.get('priority'), form.get('retry'), form.get('expire')]).toEqual(['2', '60', '1800']);
    const warn = new URLSearchParams(String((await request(channel, { ...message, severity: 'warn' }))[1].body));
    expect([warn.get('priority'), warn.has('retry')]).toEqual(['0', false]);
  });

  test('pushover: Settings shows kind and api.pushover.net; a rejected key is reduced to its status', async () => {
    const { pushToken, pushUser } = secrets();
    const channel = { kind: 'pushover', token_file: pushToken, user_file: pushUser } as const;
    const { notifier, logs } = setup(
      { channels: [channel] },
      { fetch: async () => new Response(`{"user":"invalid","token":"${PUSH_TOKEN}"}`, { status: 400 }) },
    );
    const result = await notifier.test();
    expect(result.channels).toEqual([{ kind: 'pushover', host: 'api.pushover.net', ok: false, error: 'HTTP 400' }]);
    expect(notifier.view().channels).toEqual([{ kind: 'pushover', host: 'api.pushover.net' }]);
    expect(logs).toEqual(['notify: pushover api.pushover.net failed (HTTP 400)']);
    const parsed = notifySchema.parse({ channels: [channel] }).channels[0];
    if (!parsed) throw new Error('expected a channel');
    const ok = await send(parsed, message, async () => new Response('{"status":1}'));
    expect(ok).toEqual({ kind: 'pushover', host: 'api.pushover.net', ok: true });
  });

  test('secrets never reach logs, the view or a test result', async () => {
    const files = secrets();
    const channels = [
      { ...ntfy, token_file: files.token },
      { kind: 'discord', webhook_file: files.discord },
      { kind: 'webhook', url: 'https://hook.example.test/in', secret_file: files.hmac },
      { kind: 'discord', webhook_file: join(dir, 'missing') },
      { kind: 'pushover', token_file: files.pushToken, user_file: files.pushUser },
    ];
    // Failures carry the URL in their own text; none of it may leak.
    let n = 0;
    const failing: Fetch = async (url) => {
      n += 1;
      if (n % 3 === 0) throw new Error(`connect failed ${url} ${TOKEN}`);
      if (n % 3 === 1) throw new DOMException(`timeout ${url}`, 'TimeoutError');
      return new Response(`bad ${url}`, { status: 403 });
    };
    const { notifier, logs } = setup({ channels }, { fetch: failing });
    await notifier.onSnapshot([finding('a', 'crit')], []);
    const result = await notifier.test();
    const output = JSON.stringify([logs, notifier.view(), result]);
    for (const secret of [TOKEN, TOPIC, DISCORD, 'fake-webhook-token', HMAC_KEY, PUSH_TOKEN, PUSH_USER, '/in', dir]) {
      expect(output).not.toContain(secret);
    }
    expect(result.ok).toBe(false);
    expect(result.channels.map(({ error }) => error).sort()).toEqual([
      'HTTP 403',
      'HTTP 403',
      'Network error',
      'Secret file unreadable',
      'Timed out',
    ]);
    expect(notifier.view().channels).toEqual([
      { kind: 'ntfy', host: 'ntfy.example.test' },
      { kind: 'discord', host: undefined },
      { kind: 'webhook', host: 'hook.example.test' },
      { kind: 'discord', host: undefined },
      { kind: 'pushover', host: 'api.pushover.net' },
    ]);
    expect(logs[0]).toMatch(/^notify: ntfy ntfy\.example\.test failed \(/);
  });
});

test('a new advisory on an open security finding sends once and keeps its host link', async () => {
  const { notifier, calls, time } = setup({ resolved: true }, { publicUrl: 'https://lab.example.test' });
  const item = finding('security:host:advisories', 'crit', {
    notificationRevision: 'a',
    link: { page: 'security', id: 'pve:qemu:100' },
  });
  await notifier.onSnapshot([item], []);
  await notifier.onSnapshot([item], []);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.raw).toContain('https://lab.example.test/security?host=pve%3Aqemu%3A100');
  item.notificationRevision = 'b';
  await notifier.onSnapshot([item], []);
  time.advance(16 * MIN);
  await notifier.onSnapshot([item], []);
  expect(calls).toHaveLength(2);
});
