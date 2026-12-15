import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Approval, Finding } from '@keepwatch/shared';
import { parseConfig } from '../src/config';
import { type Fetch, type Message, PUSHOVER_URL, request, SIGNATURE_HEADER, send } from '../src/notify/channels';
import { createNotifier, inQuietHours, type Notifier, type NotifyConfig, notifySchema } from '../src/notify/index';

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
  return { now: () => new Date(at), advance: (ms: number) => (at += ms) };
}

const MIN = 60_000;
const ntfy = { kind: 'ntfy', url: 'https://ntfy.example.test', topic: TOPIC } as const;

function setup(
  overrides: Partial<Record<keyof NotifyConfig, unknown>> = {},
  options: { start?: string; publicUrl?: string; demo?: boolean; dataDir?: string; fetch?: Fetch } = {},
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
      message: 'Disk a nearly full\nDisk b nearly full\nApproval waiting',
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
    expect(url).toBe(PUSHOVER_URL);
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
