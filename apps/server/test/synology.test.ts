import { afterEach, expect, test } from 'bun:test';
import type { Fetch } from '../src/collectors/http';
import {
  dsmTime,
  mapDisk,
  mapVolumes,
  nasReason,
  type SynologyConfig,
  synologyCollector,
  volumeChecks,
} from '../src/collectors/synology';
import { parseConfig } from '../src/config';
import { ruleFindings } from '../src/rules';
import { nasFindings } from '../src/rules-nas';
import recorded from './fixtures/synology.json';

const fixtures: Record<string, unknown> = recorded;
const now = new Date('2026-10-15T11:00:00Z');

function config(): SynologyConfig {
  const { synology } = parseConfig(`
    collectors:
      synology:
        enabled: true
        url: https://vault.example.test:5001
        credentials_file: env:KEEPWATCH_FAKE_DSM
        insecure_tls: true
  `).collectors;
  if (!synology.enabled) throw new Error('Invalid fixture config');
  process.env.KEEPWATCH_FAKE_DSM = JSON.stringify({ username: 'observer', password: 'fixture-placeholder' });
  return synology;
}

afterEach(() => {
  delete process.env.KEEPWATCH_FAKE_DSM;
});

interface Call {
  key: string;
  method: string;
  url: URL;
  form?: URLSearchParams;
}

/** Recorded-response DSM double. `override` replaces the envelope for one `api.method`. */
function dsm(override: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const fetcher: Fetch = async (target, options) => {
    expect(options?.redirect).toBe('error');
    expect(options?.tls?.rejectUnauthorized).toBe(false);
    const url = new URL(target);
    expect(url.hostname).toBe('vault.example.test');
    const form = options?.body instanceof URLSearchParams ? options.body : undefined;
    const params = form ?? url.searchParams;
    const key = `${params.get('api')}.${params.get('method')}`;
    calls.push({ key, method: options?.method ?? 'GET', url, form });
    if (key in override) return Response.json(override[key]);
    if (!(key in fixtures)) throw new Error(`Unexpected DSM call ${key}`);
    return Response.json({ success: true, data: fixtures[key] });
  };
  return { calls, fetcher };
}

const run = (fetcher: Fetch) =>
  synologyCollector(config(), 'UTC', fetcher).run({
    now,
    signal: new AbortController().signal,
    hosts: () => [],
    apps: () => [],
  });

test('logs in by POST, reads storage, shares, Hyper Backup and logs, then logs out', async () => {
  const { calls, fetcher } = dsm();
  const result = await run(fetcher);

  const login = calls.find(({ key }) => key === 'SYNO.API.Auth.login');
  expect(login?.method).toBe('POST');
  expect(login?.form?.get('session')).toBe('Keepwatch');
  expect(login?.form?.get('format')).toBe('sid');
  expect(login?.form?.get('version')).toBe('6');
  // Credentials never travel in a URL.
  for (const { url } of calls) expect(url.search).not.toContain('fixture-placeholder');
  expect(calls[0]?.key).toBe('SYNO.API.Info.query');
  expect(calls.at(-1)?.key).toBe('SYNO.API.Auth.logout');
  expect(calls.at(-1)?.url.searchParams.get('_sid')).toBe('fixture-session-id');
  // Every read is a GET carrying the session.
  for (const call of calls.slice(2, -1)) {
    expect(call.method).toBe('GET');
    expect(call.url.searchParams.get('_sid')).toBe('fixture-session-id');
  }

  const [host] = result.hosts ?? [];
  expect(host).toMatchObject({
    id: 'nas:vault-example',
    name: 'vault-example',
    kind: 'nas',
    status: 'warn',
    reason: 'Bay 2: 8 bad sectors',
    model: 'Synology DS-EXAMPLE4',
    os: 'DSM 7.2.2-72806 Update 3',
    uptimeSeconds: 9676800,
    cpuPct: 14,
  });
  expect(host?.ip).toBeUndefined();
  expect(host?.memory?.total).toBe(2097152 * 1024);
  expect(host?.disks).toEqual([
    {
      id: 'sata1',
      slot: 'Bay 1',
      model: 'ExampleCo EX12000',
      sizeBytes: 12000138625024,
      status: 'ok',
      tempC: 34,
      badSectors: 0,
    },
    {
      id: 'sata2',
      slot: 'Bay 2',
      model: 'ExampleCo EX12000',
      sizeBytes: 12000138625024,
      status: 'warn',
      tempC: 36,
      badSectors: 8,
    },
  ]);
  expect(host?.volumes).toEqual([
    {
      id: 'volume_1',
      name: 'volume1',
      layout: 'RAID 0',
      redundancy: false,
      usage: { used: 21160000000000, total: 23000000000000 },
      status: 'warn',
    },
  ]);

  const backups = result.backups;
  const item = (id: string) => backups?.items.find((entry) => entry.id === id);
  expect(item('syno:share:vault-example:photos')).toMatchObject({
    group: 'NAS shares',
    hostId: 'nas:vault-example',
    cloud: true,
    localCopies: [],
    lastGood: '2026-10-15T02:14:00.000Z',
    status: 'warn',
    noRedundancy: true,
    nights: '00000000000001',
  });
  expect(item('syno:share:vault-example:archive')).toMatchObject({ status: 'crit', cloud: false, noRedundancy: true });
  expect(item('syno:hb:vault-example:2')).toMatchObject({
    group: 'Hyper Backup',
    status: 'warn',
    localCopies: ['backups'],
    noRedundancy: true,
    note: 'Last run failed',
  });
  expect(item('syno:hb:vault-example:1')).toMatchObject({ status: 'ok', cloud: true });
  expect(item('syno:hb:vault-example:1')?.noRedundancy).toBeUndefined();
  expect(backups?.jobs.map(({ item: name, status }) => [name, status])).toEqual([
    ['Photos local copy', 'failed'],
    ['Photos to cloud', 'ok'],
  ]);
  expect(backups?.destinations.map(({ name, kind }) => [name, kind])).toEqual([
    ['Example Cloud', 'cloud'],
    ['backups', 'nas'],
  ]);

  expect(result.logs?.map(({ level, source, time }) => [level, source, time])).toEqual([
    ['warn', 'System', '2026-10-15T10:20:11.000Z'],
    ['warn', 'Hyper Backup', '2026-10-15T03:00:42.000Z'],
    ['info', 'Connection', '2026-10-15T09:00:00.000Z'],
  ]);
  expect(new Set(result.logs?.map(({ id }) => id)).size).toBe(3);

  const metric = (name: string) => result.metrics?.find(({ metric: m }) => m === name)?.value;
  expect(metric('badSectors:sata2')).toBe(8);
  expect(metric('diskTempC:sata1')).toBe(34);
  expect(metric('volumePct:volume_1')).toBeCloseTo(92);
  expect(result.warning).toBeUndefined();
  expect(result.items).toBe('2 disks · 1 volumes · 2 backup tasks');
});

test('a 2FA-required login fails with a clear message and no logout', async () => {
  const { calls, fetcher } = dsm({ 'SYNO.API.Auth.login': { success: false, error: { code: 403 } } });
  await expect(run(fetcher)).rejects.toThrow(
    'Synology login needs a 2FA code; use a read-only account without 2FA for Keepwatch',
  );
  expect(calls.map(({ key }) => key)).toEqual(['SYNO.API.Info.query', 'SYNO.API.Auth.login']);
});

test('logs out even when a required read fails', async () => {
  const { calls, fetcher } = dsm({ 'SYNO.Storage.CGI.Storage.load_info': { success: false, error: { code: 105 } } });
  await expect(run(fetcher)).rejects.toThrow('Synology SYNO.Storage.CGI.Storage failed (code 105)');
  expect(calls.at(-1)?.key).toBe('SYNO.API.Auth.logout');
});

test('logs out after an aborted run, and optional parts degrade to a warning', async () => {
  const { calls, fetcher } = dsm({
    'SYNO.Backup.Task.list': { success: false, error: { code: 102 } },
    'SYNO.Core.SyslogClient.Log.list': { success: false, error: { code: 105 } },
  });
  const result = await run(fetcher);
  expect(result.warning).toBe('Synology Hyper Backup, logs unavailable');
  expect(result.backups?.items.find(({ name }) => name === 'archive')?.status).toBe('unknown');
  expect(calls.at(-1)?.key).toBe('SYNO.API.Auth.logout');

  const aborted = dsm();
  const controller = new AbortController();
  controller.abort();
  await expect(
    synologyCollector(config(), 'UTC', async (target, options) => {
      const params = options?.body instanceof URLSearchParams ? options.body : new URL(target).searchParams;
      if (params.get('method') === 'getinfo') options?.signal?.throwIfAborted();
      return aborted.fetcher(target, options);
    }).run({ now, signal: controller.signal, hosts: () => [], apps: () => [] }),
  ).rejects.toThrow();
  expect(aborted.calls.at(-1)?.key).toBe('SYNO.API.Auth.logout');
});

test('rejects a malformed credentials file before contacting DSM', async () => {
  const { calls, fetcher } = dsm();
  const collector = synologyCollector(config(), 'UTC', fetcher);
  process.env.KEEPWATCH_FAKE_DSM = 'observer:not-json';
  await expect(
    collector.run({ now, signal: new AbortController().signal, hosts: () => [], apps: () => [] }),
  ).rejects.toThrow('Invalid Synology credentials file');
  expect(calls).toEqual([]);
});

test('maps redundant layouts, failing disks and DSM local times', () => {
  const storage = {
    storagePools: [
      { id: 'reuse_1', device_type: 'shr_with_1_disk_protect', status: 'degraded', disks: ['sata1', 'sata2'] },
      { id: 'reuse_2', device_type: 'basic', status: 'normal', disks: ['sata3'] },
    ],
    volumes: [
      { id: 'volume_1', vol_path: '/volume1', pool_path: 'reuse_1', status: 'normal', size: { used: 1, total: 4 } },
      { id: 'volume_2', vol_path: '/volume2', pool_path: 'reuse_2', status: 'normal', size: { used: 1, total: 2 } },
    ],
  };
  expect(mapVolumes(storage).map(({ layout, redundancy, status }) => [layout, redundancy, status])).toEqual([
    ['SHR', true, 'crit'],
    ['Basic', false, 'ok'],
  ]);
  // A 1 GB volume with 40% free trips a 1 GB floor (capped at half the volume).
  const gb = { ...storage, volumes: [{ ...storage.volumes[1], size: { used: 0.6 * 2 ** 30, total: 2 ** 30 } }] };
  expect(mapVolumes(gb, { warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 1 }).map(({ status }) => status)).toEqual([
    'warn',
  ]);
  expect(mapDisk({ id: 'sata3', status: 'normal', smart_status: 'failing', unc: 212 })?.status).toBe('crit');
  expect(mapDisk({ status: 'normal' })).toBeUndefined();
  expect(dsmTime('2026/10/15 02:14', 'Pacific/Auckland')).toBe(Date.parse('2026-10-14T13:14:00Z') / 1000);
  expect(dsmTime(1760500000, 'UTC')).toBe(1760500000);
  expect(dsmTime('soon', 'UTC')).toBeUndefined();
});

test('NAS reason keeps volume health and free space apart', () => {
  const GB = 2 ** 30;
  const pool = { id: 'reuse_1', device_type: 'shr_with_1_disk_protect', status: 'normal', disks: ['sata1', 'sata2'] };
  const volume = { id: 'volume_1', vol_path: '/volume1', pool_path: 'reuse_1', status: 'normal' };
  const reason = (row: Record<string, unknown>, poolStatus = 'normal') =>
    nasReason(
      [],
      volumeChecks(
        { storagePools: [{ ...pool, status: poolStatus }], volumes: [{ ...volume, ...row }] },
        { warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 20, crit_free_gb: 10 },
      ),
    );
  // Healthy but under the crit GB floor: free space, not "failing".
  expect(reason({ size: { used: 92 * GB, total: 100 * GB } })).toBe('volume1 8 GB free');
  expect(reason({ size: { used: 96 * GB, total: 100 * GB } })).toBe('volume1 96% full');
  expect(reason({ size: { used: 85 * GB, total: 100 * GB } })).toBe('volume1 15 GB free');
  // Failing only when DSM says the volume or its pool is.
  expect(reason({ status: 'crashed', size: { used: 10 * GB, total: 100 * GB } })).toBe('volume1 failing');
  expect(reason({ size: { used: 96 * GB, total: 100 * GB } }, 'degraded')).toBe('volume1 failing');
  expect(reason({ size: { used: 10 * GB, total: 100 * GB } })).toBeUndefined();
});

test('nasFindings flags bad sectors, rising counts, failing disks and failed Hyper Backup', async () => {
  const { fetcher } = dsm();
  const result = await run(fetcher);
  const [host] = result.hosts ?? [];
  if (!host) throw new Error('No NAS host');
  const details = [{ ...host, backups: result.backups?.items.filter(({ hostId }) => hostId === host.id) }];

  const steady = nasFindings(details);
  expect(steady.map(({ id, severity, title }) => [id, severity, title])).toEqual([
    ['nas:vault-example:bad-sectors:sata2', 'warn', 'Bay 2 has bad sectors'],
    ['nas:vault-example:hyper-backup:syno:hb:vault-example:2', 'warn', 'Photos local copy backup failed'],
  ]);
  expect(steady[1]?.link).toEqual({ page: 'backups', id: 'syno:hb:vault-example:2' });

  const rising = nasFindings(details, (_host, disk) => (disk === 'sata2' ? 6 : 0));
  expect(rising[0]).toMatchObject({ severity: 'crit', title: 'Bay 2 bad sectors rising' });
  expect(rising[0]?.basedOn).toContain('Bay 2 bad sectors 6 → 8');

  const failing = nasFindings([{ ...host, disks: [{ id: 'sata1', slot: 'Bay 1', status: 'crit' }] }]);
  expect(failing.map(({ title, severity }) => [title, severity])).toEqual([['Bay 1 failing', 'crit']]);
  expect(nasFindings([{ ...host, kind: 'vm' }])).toEqual([]);

  // Volume redundancy and fullness come from the shared rules for any host with volumes.
  const shared = ruleFindings([host], [], []).map(({ id }) => id);
  expect(shared).toContain('nas:vault-example:redundancy:volume_1');
  expect(shared).toContain('nas:vault-example:disk:volume_1');
});
