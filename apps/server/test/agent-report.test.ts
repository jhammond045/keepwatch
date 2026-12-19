import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../../agent/src/collect';
import { darwinOutputs, fakeMetrics, fakeRun, fullOutputs } from '../../agent/test/fakes';
import { addAgentToken, agentHost, listAgentTokens, revokeAgentToken } from '../src/agent-tokens';
import {
  AgentInbox,
  type AgentReport,
  agentCollector,
  agentMetricId,
  agentReport,
  handleAgentReport,
  mapAgentReports,
} from '../src/collectors/agent';
import { agentHistoryIds, agentsByHost, aliasesByHost, withAgent } from '../src/store/live-hosts';

const dir = mkdtempSync(join(tmpdir(), 'kw-agent-'));
const tokensFile = join(dir, 'agent-tokens.json');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const now = Date.parse('2026-10-15T11:00:00Z');
const options = {
  hostId: 'web-01',
  hostname: 'web-01.example.test',
  intervalSeconds: 60,
  since: new Date(now - 3600_000),
  now: new Date(now),
};
const sample = () => {
  const run = fakeRun(fullOutputs);
  return collect(run, { ...options, metrics: fakeMetrics(run) });
};

const post = (body: string, token?: string, headers: Record<string, string> = {}) =>
  new Request('http://keepwatch.example.test/api/agent/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body,
  });

test('agent tokens: per host, stored hashed, revocable', () => {
  const token = addAgentToken(tokensFile, 'web-01');
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(readFileSync(tokensFile, 'utf8')).not.toContain(token);
  expect(() => addAgentToken(tokensFile, 'web-01')).toThrow('already');
  expect(() => addAgentToken(tokensFile, '../etc')).toThrow();
  const other = addAgentToken(tokensFile, 'nas-01');
  expect(listAgentTokens(tokensFile)).toEqual(['web-01', 'nas-01']);
  expect(agentHost(tokensFile, `Bearer ${token}`)).toBe('web-01');
  revokeAgentToken(tokensFile, 'nas-01');
  expect(agentHost(tokensFile, `Bearer ${other}`)).toBeUndefined();
  expect(() => revokeAgentToken(tokensFile, 'nas-01')).toThrow();
});

test('the agent report validates against the server contract and unknown fields are dropped', async () => {
  const report = await sample();
  const parsed = agentReport.parse({ ...report, env: { SECRET: 'x' }, containers: report.containers });
  expect('env' in parsed).toBe(false);
  expect(parsed.journal).toHaveLength(3);
});

test('a macOS report validates too: pf and Application Firewall rules map like nft rules', async () => {
  const report = agentReport.parse(await collect(fakeRun(darwinOutputs), { ...options, platform: 'darwin' }));
  expect(report.firewall?.backend).toBe('pf');
  const part = mapAgentReports([{ report, receivedAt: now }], [{ id: 'web-01', ip: '192.0.2.20' }], now);
  const rules = part.network?.firewall ?? [];
  expect(rules[2]).toMatchObject({
    id: 'agent:web-01:pf:2',
    direction: 'in',
    from: '192.0.2.0/24',
    to: 'web-01',
    port: '22/tcp',
  });
  expect(rules.at(-1)).toMatchObject({
    direction: 'in',
    action: 'deny',
    note: 'alf · application firewall, allowed apps only · stealth',
  });
  expect(part.hosts?.[0]?.disks?.map((d) => [d.id, d.status])).toEqual([
    ['disk0', 'ok'],
    ['disk4', 'crit'],
  ]);
});

test('POST /api/agent/report: 401 without or with an unknown token, 403 for another host, 413 over 256 KB', async () => {
  const token = addAgentToken(tokensFile, 'edge-01');
  // No rate limit here: every call below is refused for its own reason.
  const inbox = new AgentInbox(0);
  const body = JSON.stringify(await sample());
  const call = (request: Request) => handleAgentReport(request, { inbox, tokensFile, now });

  expect((await call(post(body))).status).toBe(401);
  const unknown = await call(post(body, 'B'.repeat(43)));
  expect(unknown.status).toBe(401);
  expect(unknown.headers.get('www-authenticate')).toBe('Bearer');
  expect((await handleAgentReport(post(body, token), { inbox })).status).toBe(401);
  expect((await call(post(body, token))).status).toBe(403);

  const big = JSON.stringify({ ...(await sample()), hostId: 'edge-01', hostname: 'x'.repeat(300 * 1024) });
  expect((await call(post(big, token))).status).toBe(413);
  expect((await call(post(big, token, { 'content-length': String(300 * 1024) }))).status).toBe(413);
  expect((await call(post('{', token))).status).toBe(400);
  expect((await call(post('{"hostId":"edge-01"}', token))).status).toBe(400);
  expect((await call(post(body, token, { 'content-type': 'text/plain' }))).status).toBe(415);
  expect(inbox.latest()).toEqual([]);
});

test('accepted reports are kept per host and rate limited', async () => {
  const token = addAgentToken(tokensFile, 'app-01');
  const inbox = new AgentInbox(10_000);
  const body = JSON.stringify({ ...(await sample()), hostId: 'app-01' });
  expect((await handleAgentReport(post(body, token), { inbox, tokensFile, now })).status).toBe(204);
  const limited = await handleAgentReport(post(body, token), { inbox, tokensFile, now: now + 5000 });
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('5');
  expect((await handleAgentReport(post(body, token), { inbox, tokensFile, now: now + 11_000 })).status).toBe(204);
  expect(inbox.latest().map(({ report, receivedAt }) => [report.hostId, receivedAt])).toEqual([
    ['app-01', now + 11_000],
  ]);
});

test('mapping: services, host firewall, logs, SMART disks and edges from known peers', async () => {
  const report = agentReport.parse(await sample());
  const known = [
    { id: 'web-01', ip: '192.0.2.20' },
    { id: 'desk', ip: '192.0.2.10' },
  ];
  const lines = (report.journal ?? []).map((line) => ({ hostId: report.hostId, line }));
  const part = mapAgentReports([{ report, receivedAt: now }], known, now, lines);

  expect(part.services?.map((s) => [s.name, s.state, s.ports.map((p) => `${p.port}/${p.protocol}`).join(' ')])).toEqual(
    [
      ['tasks-web', 'running', '8080/tcp'],
      ['tasks-db', 'running', ''],
      ['metrics', 'exited', ''],
      ['relay', 'restarting', '6000/udp 6001/udp 6002/udp'],
      ['sshd', 'running', '22/tcp'],
      ['unknown', 'running', '5353/udp'],
      ['panel', 'running', '9443/tcp'],
    ],
  );
  expect(part.services?.every((s) => s.source === 'agent' && s.hostId === 'web-01')).toBe(true);

  const firewall = part.network?.firewall ?? [];
  expect(firewall).toHaveLength(4);
  expect(firewall[1]).toEqual({
    id: 'agent:web-01:nft:1',
    where: 'host',
    hostId: 'web-01',
    direction: 'in',
    action: 'allow',
    from: '192.0.2.0/24',
    to: 'web-01',
    port: '22/tcp',
    note: 'filter/input',
  });

  expect(part.network?.edges).toEqual([
    { id: 'agent:desk>web-01:tcp/22', from: 'desk', to: 'web-01', ports: '22', allowed: true, via: 'agent' },
  ]);

  expect(part.logs?.map((l) => [l.level, l.source, l.message])).toEqual([
    ['warn', 'agent/tasks.service', 'disk usage above 80%'],
    ['error', 'agent/panel.service', 'login failed: password=••• for user demo'],
    ['error', 'agent/kernel', 'ext4 err'],
  ]);
  expect(part.logs?.[0]?.id).toStartWith('agent:web-01:');

  expect(part.hosts?.[0]).toMatchObject({ id: 'web-01', name: 'web-01.example.test', status: 'ok' });
  expect(part.hosts?.[0]?.agentReport).toMatchObject({
    fresh: true,
    receivedAt: new Date(now).toISOString(),
    disks: 2,
    containers: report.containers?.length,
  });
  expect(part.hosts?.[0]?.agentReport).not.toHaveProperty('journal');
  expect(part.hosts?.[0]?.disks).toEqual([
    {
      id: 'sda',
      model: 'Example HDD 8TB',
      sizeBytes: 8_001_563_222_016,
      status: 'warn',
      tempC: 38,
      powerOnHours: 21_000,
      badSectors: 10,
      pendingSectors: 2,
    },
    {
      id: 'nvme0',
      model: 'Example NVMe 1TB',
      sizeBytes: 1_000_204_886_016,
      status: 'ok',
      tempC: 44,
      powerOnHours: 3_200,
      badSectors: 0,
    },
  ]);
  expect(part.warning).toBeUndefined();
});

test('usage: the root file system is the disk, the others are pools, history goes under the agent id', async () => {
  const report = agentReport.parse(await sample());
  const part = mapAgentReports([{ report, receivedAt: now }], [], now);
  const GiB = 1024 ** 3;
  expect(part.hosts?.[0]).toMatchObject({
    status: 'ok',
    cpuPct: 40,
    uptimeSeconds: 123456,
    memory: { used: 2_000_000 * 1024, total: 8_000_000 * 1024 },
    disk: { used: 45_000_000 * 1024, total: 58_126_208 * 1024 },
  });
  expect(part.hosts?.[0]?.pools?.map((p) => [p.id, p.name, p.type, p.status])).toEqual([
    ['fs:/boot/efi', '/boot/efi', 'vfat', 'ok'],
    ['fs:/srv/media library', '/srv/media library', 'xfs', 'ok'],
  ]);
  const id = agentMetricId('web-01');
  // `/` is outside the host id grammar, so no enrolled host (even one named `agent:web-01`) can own this id.
  expect(id).toBe('agent/web-01');
  const metrics = Object.fromEntries((part.metrics ?? []).map((m) => [m.metric, m]));
  expect(Object.keys(metrics).sort()).toEqual([
    'cpu',
    'diskPct',
    'load1',
    'memoryPct',
    'poolPct:fs:/boot/efi',
    'poolPct:fs:/srv/media library',
    'uptime',
  ]);
  expect(metrics.cpu).toEqual({ hostId: id, metric: 'cpu', ts: now / 1000, value: 40 });
  expect(metrics.memoryPct?.value).toBe(25);
  expect(metrics.load1?.value).toBe(0.52);

  // A file system over 90% marks the host, like Beszel does.
  const full = agentReport.parse({
    ...report,
    metrics: { filesystems: [{ mount: '/data', type: 'ext4', used: 97 * GiB, total: 100 * GiB }] },
  });
  expect(mapAgentReports([{ report: full, receivedAt: now }], [], now).hosts?.[0]).toMatchObject({
    status: 'crit',
    reason: '/data 97%',
    disk: undefined,
  });
  // A stale report sends no usage and records nothing.
  const stale = mapAgentReports([{ report, receivedAt: now - 10 * 60_000 }], [], now);
  expect(stale.hosts?.[0]?.cpuPct).toBeUndefined();
  expect(stale.metrics).toEqual([]);
});

test('usage is validated: percentages, counts and list sizes', async () => {
  const report = await sample();
  const bad = (metrics: unknown) => agentReport.safeParse({ ...report, metrics }).success;
  expect(bad({ cpuPct: 101 })).toBe(false);
  expect(bad({ memory: { used: -1, total: 10 } })).toBe(false);
  expect(bad({ load: [1, 2] })).toBe(false);
  expect(
    bad({ filesystems: Array.from({ length: 33 }, (_, i) => ({ mount: `/d${i}`, type: 'ext4', used: 1, total: 2 })) }),
  ).toBe(false);
  expect(bad({ cpuPct: 12.5, load: [0, 0, 0] })).toBe(true);
});

test('file systems are validated: each mount once, and used never over total', async () => {
  const report = await sample();
  const ok = (filesystems: unknown) => agentReport.safeParse({ ...report, metrics: { filesystems } }).success;
  const fs = (mount: string, used: number, total: number) => ({ mount, type: 'ext4', used, total });
  // Two `/` entries would give a root disk and a pool both named `/` with different readings.
  expect(ok([fs('/', 1, 10), fs('/', 5, 10)])).toBe(false);
  expect(ok([fs('/', 11, 10)])).toBe(false);
  expect(ok([fs('/', 10, 10), fs('/data', 0, 10)])).toBe(true);
});

/** A report from the agent with this `df` output for the invented mounts (/, /boot/efi, /srv/media library). */
const withDf = (df: string) => {
  const run = fakeRun({ ...fullOutputs, 'df -P -k': { ok: true, code: 1, stdout: df } });
  return collect(run, { ...options, metrics: fakeMetrics(run) });
};

test('a full root disk (negative available, over 100%) reaches the server and marks the host crit', async () => {
  const report = agentReport.parse(
    await withDf('Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda2 1000 1020 -70 107% /\n'),
  );
  expect(report.metrics?.filesystems).toEqual([{ mount: '/', type: 'ext4', used: 1020 * 1024, total: 1020 * 1024 }]);
  expect(mapAgentReports([{ report, receivedAt: now }], [], now).hosts?.[0]).toMatchObject({
    status: 'crit',
    reason: 'Disk 100%',
  });
});

test('oversized df numbers are left out by the agent, so the report still passes validation', async () => {
  const report = await withDf(
    [
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      '/dev/sda2 1000 400 600 40% /',
      '/dev/sdb1 99999999999999999999 99999999999999999999 1 100% /srv/media library',
    ].join('\n'),
  );
  expect(report.metrics?.filesystems?.map((fs) => fs.mount)).toEqual(['/']);
  const parsed = agentReport.safeParse(JSON.parse(JSON.stringify(report)));
  expect(parsed.success).toBe(true);
  expect(parsed.data?.metrics).toMatchObject({ cpuPct: 40, uptimeSeconds: 123456 });
});

test('stale agents turn unknown and are named in the warning; failed SMART health is crit', () => {
  const report: AgentReport = {
    hostId: 'nas-01',
    at: '2026-10-15T10:00:00Z',
    agent: '0.1.0',
    intervalSeconds: 60,
    disks: [{ device: '/dev/sdb', passed: false }],
  };
  const part = mapAgentReports([{ report, receivedAt: now - 10 * 60_000 }], [], now);
  expect(part.hosts?.[0]).toMatchObject({ status: 'unknown', disks: [{ id: 'sdb', status: 'crit' }] });
  expect(part.hosts?.[0]?.agentReport?.fresh).toBe(false);
  expect(part.warning).toBe('No recent report from nas-01');
});

test('the collector hands journal lines to the log store once', async () => {
  const inbox = new AgentInbox();
  inbox.accept('web-01', agentReport.parse(await sample()), now);
  const collector = agentCollector(inbox);
  const ctx = { now: new Date(now), signal: new AbortController().signal, hosts: () => [], apps: () => [] };
  expect((await collector.run(ctx)).logs).toHaveLength(3);
  const again = await collector.run(ctx);
  expect(again.logs).toEqual([]);
  expect(again.services?.length).toBeGreaterThan(0);
  expect(again.items).toBe('1 agent');
});

test('the agent fills usage another collector lacks, and never replaces it', () => {
  const guest = {
    id: 'pve:qemu:122',
    name: 'web-01',
    kind: 'vm' as const,
    status: 'ok' as const,
    cpuPct: 12,
    memory: { used: 1, total: 4 },
  };
  const agent = {
    id: 'pve:qemu:122',
    name: 'web-01',
    kind: 'device' as const,
    status: 'ok' as const,
    cpuPct: 40,
    memory: { used: 2, total: 8 },
    disk: { used: 3, total: 10 },
    uptimeSeconds: 50,
    disks: [{ id: 'sda', status: 'ok' as const }],
  };
  expect(withAgent(guest, agent)).toMatchObject({
    kind: 'vm',
    cpuPct: 12,
    memory: { used: 1, total: 4 },
    disk: { used: 3, total: 10 },
    uptimeSeconds: 50,
    disks: [{ id: 'sda' }],
  });
});

test("a guest's own agent wins over an alias, whichever reported last; an alias stands in only alone", () => {
  // beszel:web is the Beszel system Proxmox guest pve:qemu:122 pairs with; both have an enrolled agent.
  const canonical = (id: string) => (id === 'beszel:web' || id === 'beszel:web-old' ? 'pve:qemu:122' : id);
  const agent = (id: string, receivedAt: string, cpuPct: number) => ({
    id,
    name: id,
    kind: 'device' as const,
    status: 'ok' as const,
    cpuPct,
    agentReport: { receivedAt, intervalSeconds: 60, version: '0.1.0', fresh: true, skipped: [] },
  });
  const own = agent('pve:qemu:122', '2026-10-15T11:00:00.000Z', 40);
  const alias = agent('beszel:web', '2026-10-15T11:05:00.000Z', 7);
  const older = agent('beszel:web-old', '2026-10-15T10:00:00.000Z', 3);
  const solo = agent('nas', '2026-10-15T11:00:00.000Z', 1);
  for (const order of [
    [own, alias, solo],
    [alias, own, solo],
  ]) {
    const chosen = agentsByHost(order, canonical);
    expect(chosen.get('pve:qemu:122')?.cpuPct).toBe(40);
    expect(chosen.get('nas')?.cpuPct).toBe(1);
    expect(chosen.size).toBe(2);
  }
  // No direct report: the latest alias stands in.
  expect(agentsByHost([older, alias], canonical).get('pve:qemu:122')?.cpuPct).toBe(7);
  expect(agentsByHost([alias, older], canonical).get('pve:qemu:122')?.cpuPct).toBe(7);
});

test('agent history ids come from the host id and its aliases, the own id strongest', () => {
  const aliases = aliasesByHost(new Map([['beszel:web', 'pve:qemu:122']]));
  expect(aliases.get('pve:qemu:122')).toEqual(['beszel:web']);
  expect(agentHistoryIds('pve:qemu:122', aliases.get('pve:qemu:122'))).toEqual([
    agentMetricId('beszel:web'),
    agentMetricId('pve:qemu:122'),
  ]);
  // A host with no live report still has its own id: stored history stays readable.
  expect(agentHistoryIds('web-01')).toEqual([agentMetricId('web-01')]);
});

test('agent disk usage is judged on rules.disk, like Beszel and Proxmox', async () => {
  const GiB = 1024 ** 3;
  const report = agentReport.parse({
    ...(await sample()),
    metrics: { filesystems: [{ mount: '/data', type: 'ext4', used: 85 * GiB, total: 100 * GiB }] },
  });
  const map = (thresholds?: Parameters<typeof mapAgentReports>[4]) =>
    mapAgentReports([{ report, receivedAt: now }], [], now, [], thresholds).hosts?.[0];
  // 15 GB free is fine by the default floors (10% and 5% free)...
  expect(map()).toMatchObject({ status: 'ok', reason: undefined, pools: [{ name: '/data', status: 'ok' }] });
  // ...but trips a 20 GB floor, and says how much is free.
  expect(map({ warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 20, crit_free_gb: 5 })).toMatchObject({
    status: 'warn',
    reason: '/data 15 GB free',
    pools: [{ name: '/data', status: 'warn' }],
  });
  expect(map({ warn_free_pct: 30, crit_free_pct: 20 })).toMatchObject({ status: 'crit', reason: '/data 85%' });

  // The collector passes the configured floors on.
  const inbox = new AgentInbox();
  inbox.accept('web-01', report, now);
  const ctx = {
    now: new Date(now),
    signal: new AbortController().signal,
    hosts: () => [],
    apps: () => [],
    disk: { warn_free_pct: 20, crit_free_pct: 5 },
  };
  expect((await agentCollector(inbox).run(ctx)).hosts?.[0]).toMatchObject({ status: 'warn', reason: '/data 85%' });
});

test('a disk figure the agent fills in is judged on rules.disk, and only makes the host worse', () => {
  const guest = { id: 'pve:qemu:122', name: 'web-01', kind: 'vm' as const, status: 'ok' as const };
  const agent = { ...guest, kind: 'device' as const, disk: { used: 92, total: 100 } };
  // 8% free: warn by the defaults, crit under a 10% critical floor.
  expect(withAgent(guest, agent)).toMatchObject({ status: 'warn', reason: 'Disk 92%' });
  expect(withAgent(guest, agent, { warn_free_pct: 20, crit_free_pct: 10 })).toMatchObject({
    status: 'crit',
    reason: 'Disk 92%',
  });
  // A roomy disk leaves the other collector's verdict alone, and a stopped guest stays down.
  const warned = { ...guest, status: 'warn' as const, reason: 'HA error' };
  expect(withAgent(warned, { ...agent, disk: { used: 1, total: 100 } })).toMatchObject({
    status: 'warn',
    reason: 'HA error',
  });
  expect(withAgent({ ...guest, status: 'down' as const }, agent)).toMatchObject({ status: 'down' });
  // A host with its own disk figure is not judged on the agent's.
  expect(withAgent({ ...guest, disk: { used: 10, total: 100 } }, agent)).toMatchObject({ status: 'ok' });
});

test('interface addresses and Compose identity reach the inventory', async () => {
  const interfaces = [{ name: 'en0', ip: '192.0.2.9', mac: '00:11:22:33:44:AB' }];
  const labels = { composeProject: 'sample', composeService: 'api' };
  const report = agentReport.parse({
    ...(await sample()),
    interfaces,
    containers: [{ ...labels, id: '1', name: 'custom', ports: [], state: 'running' }],
  });
  const part = mapAgentReports([{ report, receivedAt: now }], [], now);
  expect(part.hosts?.[0]?.interfaces).toEqual(interfaces);
  expect(part.services?.find((s) => s.name === 'custom')).toMatchObject(labels);
  expect(agentReport.safeParse({ ...report, interfaces: [{ name: 'en0', ip: 'invalid' }] }).success).toBe(false);
});
