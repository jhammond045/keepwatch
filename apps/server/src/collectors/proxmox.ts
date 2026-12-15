import { isIP } from 'node:net';
import type { BackupsView, HostDetail, PendingChange, Status, StoragePool, Usage } from '@keepwatch/shared';
import { z } from 'zod';
import type { Config } from '../config';
import { readSecret } from '../config';
import { type DiskCheck, type DiskThresholds, diskCheck, diskReason, percent, usagePct } from '../rules';
import type { MetricSample } from '../store/db';
import { bucket, epoch, HOUR, iso } from '../time';
import { batch, type Fetch, flag, num, obj, type RecordData, record, records, sourceJson, str } from './http';
import { hostMetrics } from './metrics';
import type { PveNode } from './proxmox-backups';
import { type BackupLog, collectBackups } from './proxmox-backups';
import { type Collector, CollectorError } from './types';

export type ProxmoxConfig = Extract<Config['collectors']['proxmox'], { enabled: true }>;
type GuestKind = 'qemu' | 'lxc';
export type PveGet = <T>(path: string, schema: z.ZodType<T>) => Promise<T>;

const nodeId = (name: string) => `pve:node:${name}`;
const guestId = (kind: GuestKind, vmid: number) => `pve:${kind}:${vmid}`;
const segment = encodeURIComponent;

function ip(value: unknown) {
  if (typeof value !== 'string') return;
  const address = value.split('/')[0];
  if (address && isIP(address) > 0) return address;
}

function privateIpv4(value: unknown) {
  const address = ip(value);
  if (address && isIP(address) === 4 && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address)) {
    return address;
  }
}

const ignoredInterface = /^(?:lo$|docker|br-|veth)/i;

function guestIp(config: RecordData) {
  for (const [key, value] of Object.entries(config)) {
    if (!/^(?:ipconfig|net)\d+$/.test(key)) continue;
    const settings = str(value) ?? '';
    const name = /(?:^|,)name=([^,]+)/.exec(settings)?.[1] ?? '';
    if (ignoredInterface.test(name)) continue;
    const address = privateIpv4(/(?:^|,)ip=([^,]+)/.exec(settings)?.[1]);
    if (address) return address;
  }
}

function interfaceIp(rows: RecordData[]) {
  for (const row of rows) {
    if (ignoredInterface.test(str(row.name) ?? '')) continue;
    const addresses = records.safeParse(row['ip-addresses']).data ?? [];
    const address = privateIpv4(row.inet) ?? addresses.map((entry) => privateIpv4(entry['ip-address'])).find(Boolean);
    if (address) return address;
  }
}

async function readGuestIp(get: PveGet, path: string, kind: GuestKind, agent: unknown) {
  if (kind === 'lxc') {
    return interfaceIp(await get(`${path}/interfaces`, records).catch(() => []));
  }
  const enabled = flag(agent) || (typeof agent === 'string' && /(?:^1(?:,|$)|(?:^|,)enabled=1(?:,|$))/.test(agent));
  if (!enabled) return;
  const data = await get(`${path}/agent/network-get-interfaces`, z.object({ result: records })).catch(() => undefined);
  return interfaceIp(data?.result ?? []);
}

function usage(used: unknown, total: unknown): Usage | undefined {
  const u = num(used);
  const t = num(total);
  if (u !== undefined && t !== undefined && t >= 0 && u >= 0) return { used: u, total: t };
}

const hardware: Record<string, { name: string; unit: string; scale: number }> = {
  memory: { name: 'Memory', unit: 'GB', scale: 1024 },
  swap: { name: 'Swap', unit: 'GB', scale: 1024 },
  cores: { name: 'CPU cores', unit: '', scale: 1 },
  sockets: { name: 'CPU sockets', unit: '', scale: 1 },
  vcpus: { name: 'vCPUs', unit: '', scale: 1 },
  balloon: { name: 'Balloon memory', unit: 'GB', scale: 1024 },
};

export function mapPending(hostId: string, rows: RecordData[]): PendingChange[] {
  return rows.flatMap((row) => {
    const key = str(row.key);
    const deleting = flag(row.delete) || (num(row.delete) ?? 0) > 0;
    if (!key || (!deleting && (row.pending === undefined || row.pending === row.value))) return [];
    const field = hardware[key];
    const rawFrom = num(row.value);
    const rawTo = num(row.pending);
    // Proxmox pending config can contain passwords, keys and scripts. Only numeric hardware fields carry values.
    if (!field || (rawFrom === undefined && rawTo === undefined)) {
      const label = /^(?:scsi|virtio|sata|ide|mp|rootfs)\d*$/.test(key)
        ? 'Disk change pending'
        : /^net\d+$/.test(key)
          ? 'Network change pending'
          : 'Configuration change pending';
      return [{ hostId, key, label }];
    }
    const from = rawFrom?.toString();
    const to = deleting ? undefined : rawTo?.toString();
    const before = rawFrom === undefined ? 'unset' : String(Math.round((rawFrom / field.scale) * 100) / 100);
    const after = deleting || rawTo === undefined ? 'unset' : String(Math.round((rawTo / field.scale) * 100) / 100);
    return [
      { hostId, key, from, to, label: `${field.name} ${before} → ${after}${field.unit ? ` ${field.unit}` : ''}` },
    ];
  });
}

export function mapGuest(
  kind: GuestKind,
  node: string,
  summary: RecordData,
  current: RecordData,
  config: RecordData,
  pending: RecordData[],
  snapshots: RecordData[],
  address?: string,
  thresholds?: DiskThresholds,
): HostDetail {
  const vmid = num(summary.vmid);
  if (vmid === undefined) throw new CollectorError('Proxmox guest has no VM ID');
  const id = guestId(kind, vmid);
  const data = { ...summary, ...current };
  const paused = data.status === 'paused' || data.qmpstatus === 'paused';
  const online = data.status === 'running' && !paused;
  const disk = usage(data.disk, data.maxdisk);
  const full = diskCheck(disk, thresholds);
  const cpu = num(data.cpu);
  const status = online
    ? full.status === 'warn' || full.status === 'crit'
      ? full.status
      : 'ok'
    : data.status === 'stopped' || paused
      ? 'down'
      : 'unknown';
  return {
    id,
    name: str(data.name) ?? str(config.hostname) ?? String(vmid),
    kind: kind === 'qemu' ? 'vm' : 'lxc',
    parentId: nodeId(node),
    vmid,
    status,
    reason: status === 'down' ? (paused ? 'Guest paused' : 'Guest stopped') : diskReason(full),
    ip: address ?? guestIp(config),
    os: str(config.ostype),
    uptimeSeconds: num(data.uptime),
    cpuPct: online && cpu !== undefined ? percent(cpu * 100) : undefined,
    // Stopped guests still report their configured size, so runbooks can show "8 → 12 GB".
    memory: usage(online ? data.mem : 0, data.maxmem),
    // QEMU returns zero in the disk usage field when guest filesystem data is unavailable.
    disk: kind === 'qemu' && !disk?.used ? undefined : disk,
    tags: str(config.tags ?? data.tags)
      ?.split(/[;,]/)
      .filter(Boolean),
    pending: mapPending(id, pending),
    snapshots: snapshots.flatMap((row) => {
      const name = str(row.name);
      const seconds = num(row.snaptime);
      return name && name !== 'current' && seconds && seconds > 0
        ? [{ name, time: iso(seconds), description: str(row.description) }]
        : [];
    }),
  };
}

function mapPools(storage: RecordData[], thresholds?: DiskThresholds): StoragePool[] {
  return storage.flatMap((row) => {
    const id = str(row.storage);
    const size = usage(row.used, row.total);
    if (!id || !size) return [];
    return [
      {
        id,
        name: id,
        type: str(row.type) ?? 'unknown',
        usage: size,
        status: flag(row.active) ? diskCheck(size, thresholds).status : 'unknown',
      },
    ];
  });
}

/** The fullest of a node's root disk and storage pools: worst status, then highest use. */
function worstDisk(checks: DiskCheck[]): DiskCheck {
  const rank: Record<Status, number> = { unknown: -1, ok: 0, warn: 1, crit: 2, down: 3 };
  return checks.reduce<DiskCheck>(
    (worst, check) =>
      rank[check.status] > rank[worst.status] || (check.status === worst.status && (check.pct ?? 0) > (worst.pct ?? 0))
        ? check
        : worst,
    { status: 'unknown', byFreeSpace: false },
  );
}

function mapNode(
  summary: RecordData,
  status: RecordData,
  storage: RecordData[],
  details?: HostDetail,
  thresholds?: DiskThresholds,
): HostDetail {
  const name = str(summary.node);
  if (!name) throw new CollectorError('Proxmox node has no name');
  const online = summary.status === 'online';
  if (!online) {
    return {
      ...details,
      id: nodeId(name),
      name,
      kind: 'hypervisor',
      ip: ip(summary.ip) ?? details?.ip,
      status: summary.status === 'offline' ? 'down' : 'unknown',
      reason: 'Node is unavailable',
      cpuPct: undefined,
    };
  }
  const cpu = num(status.cpu ?? summary.cpu);
  const root = obj(status.rootfs);
  const mem = obj(status.memory);
  const pools = mapPools(storage, thresholds);
  const disk = usage(root.used, root.total) ?? usage(summary.disk, summary.maxdisk);
  const full = worstDisk([disk, ...pools.map((pool) => pool.usage)].map((item) => diskCheck(item, thresholds)));
  return {
    id: nodeId(name),
    name,
    kind: 'hypervisor',
    status: full.status === 'unknown' ? 'ok' : full.status,
    reason: diskReason(full),
    ip: ip(summary.ip),
    model: str(obj(status.cpuinfo).model),
    uptimeSeconds: num(status.uptime ?? summary.uptime),
    cpuPct: cpu === undefined ? undefined : percent(cpu * 100),
    memory: usage(mem.used, mem.total) ?? usage(summary.mem, summary.maxmem),
    disk,
    pools,
  };
}

function averageHistory(hostId: string, rows: RecordData[], step: number, before: number): MetricSample[] {
  const points = new Map<string, { sample: MetricSample; count: number }>();
  for (const row of rows) {
    const ts = num(row.time);
    if (!ts || ts >= before) continue;
    const cpu = num(row.cpu);
    const values = {
      cpu: cpu === undefined ? undefined : percent(cpu * 100),
      memoryPct: usagePct(usage(row.memused, row.memtotal)),
      diskPct: usagePct(usage(row.rootused, row.roottotal)),
    };
    for (const [metric, value] of Object.entries(values)) {
      if (value === undefined) continue;
      const time = bucket(ts, step);
      const key = `${metric}:${time}`;
      const existing = points.get(key);
      if (existing) {
        existing.count++;
        existing.sample.value += (value - existing.sample.value) / existing.count;
      } else {
        points.set(key, { sample: { hostId, metric, ts: time, value }, count: 1 });
      }
    }
  }
  return [...points.values()].map(({ sample }) => sample);
}

async function guests(get: PveGet, path: string, name: string, kind: GuestKind, thresholds?: DiskThresholds) {
  const list = await get(`${path}/${kind}`, records);
  return batch(
    list.filter(({ template }) => !flag(template)),
    4,
    async (summary) => {
      const vmid = num(summary.vmid);
      if (vmid === undefined) throw new CollectorError('Proxmox guest has no VM ID');
      const guest = `${path}/${kind}/${vmid}`;
      const current = await get(`${guest}/status/current`, record);
      const config = await get(`${guest}/config`, record);
      const [pending, snapshots, address] = await Promise.all([
        get(`${guest}/pending`, records),
        get(`${guest}/snapshot`, records),
        readGuestIp(get, guest, kind, config.agent),
      ]);
      return mapGuest(kind, name, summary, current, config, pending, snapshots, address, thresholds);
    },
  );
}

export function proxmoxCollector(config: ProxmoxConfig, timeZone = 'UTC', fetcher: Fetch = fetch): Collector {
  const base = config.url.replace(/\/$/, '').replace(/\/api2\/json$/, '');
  const historyFetched = new Map<string, number>();
  const taskCache = new Map<string, BackupLog>();
  let lastBackups: BackupsView | undefined;
  return {
    id: 'proxmox',
    name: 'Proxmox',
    kind: 'proxmox',
    intervalSeconds: config.interval,
    async run(ctx) {
      const token = await readSecret(config.token_file);
      if (!/^[^\s!=]+![^\s!=]+=[^\s]+$/.test(token)) throw new CollectorError('Invalid Proxmox token format');
      const get: PveGet = (path, schema) =>
        sourceJson(
          'Proxmox',
          fetcher,
          `${base}/api2/json${path}`,
          z.object({ data: schema }).transform(({ data }) => data),
          ctx.signal,
          {
            method: 'GET',
            headers: { Authorization: `PVEAPIToken=${token}` },
            tls: config.insecure_tls ? { rejectUnauthorized: false } : undefined,
          },
        );
      const rows = await get('/nodes', records);
      const previous = ctx.hosts();
      const now = epoch(ctx.now);
      const hourly: MetricSample[] = [];
      const refreshed: string[] = [];
      const nodes: PveNode[] = await batch(rows, 2, async (row) => {
        const name = str(row.node);
        if (!name) throw new CollectorError('Proxmox node has no name');
        const path = `/nodes/${segment(name)}`;
        if (row.status !== 'online') {
          return {
            name,
            path,
            storage: [],
            tasks: [],
            online: false,
            hosts: [
              mapNode(
                row,
                {},
                [],
                previous.find(({ id }) => id === nodeId(name)),
                ctx.disk,
              ),
              ...previous
                .filter(({ parentId }) => parentId === nodeId(name))
                .map(
                  (host): HostDetail => ({
                    ...host,
                    status: 'unknown',
                    reason: 'Hypervisor is unavailable',
                    cpuPct: undefined,
                  }),
                ),
            ],
          };
        }
        const status = await get(`${path}/status`, record);
        const storage = await get(`${path}/storage`, records);
        const host = mapNode(row, status, storage, undefined, ctx.disk);
        const vms = await guests(get, path, name, 'qemu', ctx.disk);
        const containers = await guests(get, path, name, 'lxc', ctx.disk);
        if (now - (historyFetched.get(name) ?? -Infinity) >= HOUR) {
          const month = await get(`${path}/rrddata?timeframe=month`, records);
          const day = await get(`${path}/rrddata?timeframe=day`, records);
          const points = new Map<string, MetricSample>();
          for (const sample of [
            ...averageHistory(host.id, month, HOUR, bucket(now, HOUR)),
            ...averageHistory(host.id, day, HOUR, bucket(now, HOUR)),
          ]) {
            points.set(`${sample.metric}:${sample.ts}`, sample);
          }
          hourly.push(...points.values());
          refreshed.push(name);
        }
        const tasks = await get(`${path}/tasks?typefilter=vzdump&limit=50`, records);
        return { name, path, hosts: [host, ...vms, ...containers], storage, tasks, online: true };
      });
      // A VM may briefly show up on two nodes during migration. Prefer the one reporting it running.
      const byId = new Map<string, HostDetail>();
      for (const host of nodes.flatMap(({ hosts }) => hosts)) {
        const old = byId.get(host.id);
        if (!old || old.status === 'unknown' || (old.status === 'down' && host.status !== 'unknown'))
          byId.set(host.id, host);
      }
      const hosts = [...byId.values()];
      const schedules = await get('/cluster/backup', records);
      const backup = await collectBackups(get, nodes, hosts, schedules, ctx.now, taskCache, timeZone);
      const backups = nodes.some(({ online }) => online) ? backup.view : (lastBackups ?? backup.view);
      lastBackups = backups;
      for (const name of refreshed) historyFetched.set(name, now);
      return {
        hosts,
        backups,
        hourly,
        metrics: hosts.flatMap((host) => hostMetrics(host, now)),
        warning: backup.incomplete ? 'Some backup schedules, history or inventory are unavailable' : undefined,
        items: `${nodes.length} nodes · ${hosts.length - nodes.length} guests`,
      };
    },
  };
}
