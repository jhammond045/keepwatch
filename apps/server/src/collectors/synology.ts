/**
 * Synology DSM collector. Read-only: SYNO.API.Info → SYNO.API.Auth login → GET reads → SYNO.API.Auth logout (always).
 * Field names follow DSM 7 Web API responses; parsing is tolerant so a missing optional part degrades to a warning.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type {
  BackupDestination,
  BackupItem,
  BackupJob,
  BackupsView,
  Disk,
  HostDetail,
  LogLine,
  Status,
  Usage,
} from '@keepwatch/shared';
import { z } from 'zod';
import type { Config } from '../config';
import { readSecret } from '../config';
import { type DiskThresholds, diskCheck, diskFullText, percent, usagePct } from '../rules';
import type { MetricSample } from '../store/db';
import { calendarDay, epoch, iso, recentDays } from '../time';
import { type Fetch, num, obj, type RecordData, records, sourceJson, str } from './http';
import { hostMetrics } from './metrics';
import { type Collector, CollectorError } from './types';

export type SynologyConfig = Extract<Config['collectors']['synology'], { enabled: true }>;

const SESSION = 'Keepwatch';
/** Note on a Hyper Backup item whose last run failed (read by nasFindings). */
export const HYPER_BACKUP_FAILED = 'Last run failed';
/** Preferred version per API; the collector clamps it to what SYNO.API.Info reports. */
const APIS = {
  'SYNO.API.Auth': 6,
  'SYNO.DSM.Info': 2,
  'SYNO.Core.System': 1,
  'SYNO.Core.System.Utilization': 1,
  'SYNO.Storage.CGI.Storage': 1,
  'SYNO.Core.Share': 1,
  'SYNO.Backup.Task': 1,
  'SYNO.Core.SyslogClient.Log': 1,
} as const;
type Api = keyof typeof APIS;

const envelope = z.object({
  success: z.boolean(),
  data: z.unknown().optional(),
  error: z.object({ code: z.number().optional() }).optional(),
});
const credentials = z.object({ username: z.string().min(1), password: z.string().min(1) });
const apiInfo = z.record(z.string(), z.object({ path: z.string(), minVersion: z.number(), maxVersion: z.number() }));

const loginErrors: Record<number, string> = {
  400: 'Synology login failed: wrong username or password',
  401: 'Synology login failed: the account is disabled',
  402: 'Synology login failed: permission denied',
  403: 'Synology login needs a 2FA code; use a read-only account without 2FA for Keepwatch',
  404: 'Synology login needs a 2FA code; use a read-only account without 2FA for Keepwatch',
  406: 'Synology enforces 2FA for this account; use a read-only account without 2FA for Keepwatch',
  407: 'Synology blocked this address after failed logins',
};

class DsmError extends CollectorError {
  constructor(
    api: string,
    readonly code: number | undefined,
  ) {
    super(`Synology ${api} failed${code === undefined ? '' : ` (code ${code})`}`);
  }
}

/* ------------------------------------------------------------------ mapping */

const rank: Status[] = ['ok', 'unknown', 'warn', 'crit', 'down'];
const worst = (...statuses: Status[]) =>
  statuses.reduce<Status>((a, b) => (rank.indexOf(b) > rank.indexOf(a) ? b : a), 'ok');

function size(value: unknown): Usage | undefined {
  const data = obj(value);
  const used = num(data.used);
  const total = num(data.total);
  if (used !== undefined && total !== undefined && used >= 0 && total >= 0) return { used, total };
}

/** DSM `device_type` → label and whether it survives a disk failure. */
const layouts: Record<string, [string, boolean]> = {
  raid_0: ['RAID 0', false],
  basic: ['Basic', false],
  jbod: ['JBOD', false],
  raid_linear: ['JBOD', false],
  shr_without_disk_protect: ['SHR (no protection)', false],
  raid_1: ['RAID 1', true],
  raid_5: ['RAID 5', true],
  raid_6: ['RAID 6', true],
  raid_10: ['RAID 10', true],
  raid_f1: ['RAID F1', true],
  shr: ['SHR', true],
  shr_with_1_disk_protect: ['SHR', true],
  shr_2: ['SHR-2', true],
  shr_with_2_disk_protect: ['SHR-2', true],
};

function layout(pool: RecordData) {
  const type = str(pool.device_type)?.toLowerCase();
  const disks = records.safeParse(pool.disks).data?.length ?? z.array(z.string()).safeParse(pool.disks).data?.length;
  const known = type ? layouts[type] : undefined;
  const label = known?.[0] ?? type?.replace(/_/g, ' ').toUpperCase();
  // A one-disk pool never has redundancy; an unknown type counts as redundant only with several disks.
  const redundancy = disks === 1 ? false : (known?.[1] ?? (disks !== undefined && disks > 1));
  return { label, redundancy };
}

function health(value: unknown): Status {
  const text = str(value)?.toLowerCase();
  if (!text) return 'unknown';
  if (text === 'normal' || text === 'initialized') return 'ok';
  if (/crash|fail|degrade|abnormal|damage/.test(text)) return 'crit';
  if (/warn|attention|repair|migrat/.test(text)) return 'warn';
  return 'unknown';
}

export function mapDisk(row: RecordData): Disk | undefined {
  const id = str(row.id);
  if (!id) return;
  const bad = num(row.unc) ?? num(row.bad_sector_count);
  const slot = num(row.slot_id) ?? num(row.num_id);
  const status = worst(
    health(row.status),
    health(row.smart_status),
    bad !== undefined && bad > 0 ? 'warn' : 'ok',
    row.remain_life_danger === true ? 'crit' : 'ok',
  );
  return {
    id,
    slot: slot === undefined ? str(row.name) : `Bay ${slot}`,
    model: [str(row.vendor), str(row.model)].filter(Boolean).join(' ').trim() || undefined,
    sizeBytes: num(row.size_total),
    status,
    tempC: num(row.temp),
    badSectors: bad,
  };
}

type Volume = NonNullable<HostDetail['volumes']>[number];

/** Each volume with its health (volume and pool state) and its capacity check kept apart. */
export function volumeChecks(storage: RecordData, thresholds?: DiskThresholds) {
  const pools = records.safeParse(storage.storagePools).data ?? [];
  return (records.safeParse(storage.volumes).data ?? []).flatMap((row) => {
    const id = str(row.id);
    const usage = size(row.size);
    if (!id || !usage) return [];
    const pool = pools.find((p) => str(p.id) === str(row.pool_path) || str(p.pool_path) === str(row.pool_path)) ?? row;
    const { label, redundancy } = layout(pool);
    const healthStatus = worst(health(row.status), health(pool.status));
    const capacity = diskCheck(usage, thresholds);
    const volume: Volume = {
      id,
      name: str(row.vol_path)?.replace(/^\//, '') ?? id,
      layout: label,
      redundancy,
      usage,
      status: worst(healthStatus, capacity.status),
    };
    return [{ volume, health: healthStatus, capacity }];
  });
}

export function mapVolumes(storage: RecordData, thresholds?: DiskThresholds): Volume[] {
  return volumeChecks(storage, thresholds).map(({ volume }) => volume);
}

/**
 * The NAS card's reason. Health and capacity stay apart: "volume1 failing" is only for a volume or pool DSM reports as
 * failing; a full volume says how full ("volume1 12 GB free", "volume1 96% full").
 */
export function nasReason(disks: Disk[], checks: ReturnType<typeof volumeChecks>) {
  const sickDisk = disks.find((d) => d.status === 'crit');
  const sickVolume = checks.find(({ health }) => health === 'crit');
  const full = (status: Status) => {
    const check = checks.find(({ capacity }) => capacity.status === status);
    return check && `${check.volume.name} ${diskFullText(check.capacity)}`;
  };
  const badDisk = disks.find((d) => (d.badSectors ?? 0) > 0);
  const fragile = checks.find(({ volume }) => !volume.redundancy)?.volume;
  if (sickDisk) return `${sickDisk.slot ?? sickDisk.id} failing`;
  if (sickVolume) return `${sickVolume.volume.name} failing`;
  const critical = full('crit');
  if (critical) return critical;
  if (badDisk) return `${badDisk.slot ?? badDisk.id}: ${badDisk.badSectors} bad sectors`;
  if (fragile) return `${fragile.layout ?? fragile.name}: no redundancy`;
  const low = full('warn');
  if (low) return low;
  if (checks.some(({ volume }) => volume.status !== 'ok')) return 'Volume needs attention';
}

/** DSM reports times as epoch seconds or as "YYYY/MM/DD HH:mm[:ss]" in the NAS's local zone. */
export function dsmTime(value: unknown, timeZone: string): number | undefined {
  const n = num(value);
  if (n !== undefined) return n > 0 ? (n > 1e12 ? Math.floor(n / 1000) : n) : undefined;
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(str(value)?.trim() ?? '');
  if (!match) return;
  const [year, month, day, hour, minute, second] = match.slice(1).map((part) => Number(part ?? 0));
  if (year === undefined || month === undefined) return;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  // Offset of the NAS zone at that instant: render it as zone-local wall time and compare.
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(wall);
  const offset = Date.parse(`${local.replace(' ', 'T')}Z`) - wall;
  return (wall - offset) / 1000;
}

const level = (value: string): LogLine['level'] =>
  /^(?:err|error|crit|alert|emerg)/i.test(value) ? 'error' : /^warn/i.test(value) ? 'warn' : 'info';

export function mapLogs(hostId: string, rows: RecordData[], timeZone: string): LogLine[] {
  return rows.flatMap((row) => {
    const time = dsmTime(row.time, timeZone);
    const message = str(row.descr) ?? str(row.msg) ?? str(row.event);
    if (!time || !message) return [];
    const source = str(row.logtype) ?? str(row.orginalLogType) ?? 'dsm';
    const stated = level(str(row.level) ?? '');
    // DSM logs some failures (e.g. Hyper Backup) at info level; lift those to warn.
    const severity = stated === 'info' && /\b(?:fail(?:ed|ure)?|error|crash(?:ed)?)\b/i.test(message) ? 'warn' : stated;
    const id = createHash('sha1').update(`${hostId}\0${time}\0${source}\0${message}`).digest('hex').slice(0, 20);
    return [{ id: `syno:${id}`, time: iso(time), hostId, source, level: severity, message }];
  });
}

interface Task {
  id: string;
  name: string;
  cloud: boolean;
  destination?: string;
  destinationKind: BackupDestination['kind'];
  /** Volume path of a local destination, e.g. "volume1". */
  volume?: string;
  /** Share names it backs up; undefined when DSM did not say. */
  shares?: string[];
  running: boolean;
  last?: { time: number; ok: boolean };
}

function folders(source: unknown): string[] | undefined {
  const data = obj(source);
  const list = z.array(z.unknown()).safeParse(data.folder_list ?? data.backup_folders ?? source).data;
  if (!list) return;
  return list.flatMap((entry) => {
    const path = typeof entry === 'string' ? entry : (str(obj(entry).path) ?? str(obj(entry).folder));
    const share = path?.split('/').find(Boolean);
    return share ? [share] : [];
  });
}

export function mapTasks(rows: RecordData[], timeZone: string): Task[] {
  return rows.flatMap((row) => {
    const id = num(row.task_id) ?? str(row.task_id);
    const name = str(row.name);
    if (id === undefined || !name) return [];
    const repo = obj(row.repository);
    const transfer = `${str(repo.transfer_type) ?? str(row.transfer_type) ?? ''} ${str(repo.target_type) ?? str(row.target_type) ?? ''}`;
    const cloud = /cloud|s3|c2|azure|google|dropbox|onedrive|backblaze|wasabi/i.test(transfer);
    const local = !cloud && /local/i.test(transfer);
    const result = str(row.last_bkp_result)?.toLowerCase();
    const time = dsmTime(row.last_bkp_time, timeZone);
    const folder = str(repo.path) ?? str(repo.share);
    return [
      {
        id: String(id),
        name,
        cloud,
        destination: str(repo.name) ?? folder,
        destinationKind: cloud ? 'cloud' : local ? 'nas' : 'other',
        volume: local ? /(?:^|\/)(volume\d+)/.exec(folder ?? '')?.[1] : undefined,
        shares: folders(row.source),
        running: /backup|running|prepar/i.test(str(row.status) ?? ''),
        last:
          time && result && result !== 'none'
            ? { time, ok: result === 'done' || result === 'success' || result === 'ok' }
            : undefined,
      },
    ];
  });
}

export function mapBackups(
  hostId: string,
  host: string,
  shares: RecordData[],
  tasks: Task[],
  volumes: NonNullable<HostDetail['volumes']>,
  successDays: Map<string, Set<string>>,
  now: Date,
  timeZone: string,
  /** False when the Hyper Backup task list could not be read or names no sources. */
  coverageKnown = tasks.length === 0 || tasks.some((task) => task.shares !== undefined),
): BackupsView {
  const days = recentDays(now, timeZone, 14);
  const nights = (taskIds: string[]) =>
    days.map((day) => (taskIds.some((id) => successDays.get(id)?.has(day)) ? '1' : '0')).join('');
  const fragile = (volume?: string) => volumes.some((v) => v.name === volume && !v.redundancy);
  const items: BackupItem[] = [];

  for (const row of shares) {
    const name = str(row.name);
    if (!name) continue;
    const volume = str(row.vol_path)?.replace(/^\//, '');
    const covering = tasks.filter((task) => task.shares?.includes(name));
    const good = covering.flatMap(({ last }) => (last?.ok ? [last.time] : [])).sort((a, b) => b - a)[0];
    const failed = covering.some(({ last }) => last && !last.ok);
    const elsewhere = covering.filter(({ volume: target }) => target !== volume);
    items.push({
      id: `syno:share:${host}:${name}`,
      name,
      group: 'NAS shares',
      hostId,
      localCopies: [
        ...new Set(elsewhere.flatMap(({ cloud, destination }) => (!cloud && destination ? [destination] : []))),
      ],
      cloud: covering.some(({ cloud }) => cloud),
      lastGood: good ? iso(good) : undefined,
      status: !coverageKnown ? 'unknown' : !covering.length ? 'crit' : failed ? 'warn' : good ? 'ok' : 'unknown',
      nights: nights(covering.map(({ id }) => id)),
      noRedundancy: fragile(volume) || undefined,
      note: volume ? `On ${volume}` : undefined,
    });
  }

  for (const task of tasks) {
    const lastGood = task.last?.ok ? task.last.time : undefined;
    items.push({
      id: `syno:hb:${host}:${task.id}`,
      name: task.name,
      group: 'Hyper Backup',
      hostId,
      localCopies: !task.cloud && task.destination ? [task.destination] : [],
      cloud: task.cloud,
      lastGood: lastGood ? iso(lastGood) : undefined,
      status: task.last ? (task.last.ok ? 'ok' : 'warn') : task.running ? 'unknown' : 'crit',
      nights: nights([task.id]),
      noRedundancy: !task.cloud && fragile(task.volume) ? true : undefined,
      note: task.last && !task.last.ok ? HYPER_BACKUP_FAILED : undefined,
    });
  }

  const jobs: BackupJob[] = tasks.flatMap((task): BackupJob[] => {
    const time = task.running ? epoch(now) : task.last?.time;
    if (!time) return [];
    return [
      {
        id: `syno:hb:${host}:${task.id}:${time}`,
        time: iso(time),
        item: task.name,
        destination: task.destination ?? 'Unknown destination',
        status: task.running ? 'running' : task.last?.ok ? 'ok' : 'failed',
      },
    ];
  });

  const destinations = new Map<string, BackupDestination>();
  for (const task of tasks) {
    if (!task.destination) continue;
    const id = `syno:dest:${host}:${task.destination}`;
    destinations.set(id, {
      id,
      name: task.destination,
      kind: task.destinationKind,
      usage: { used: 0, total: 0 },
      note: 'Hyper Backup',
    });
  }
  return { items, jobs: jobs.sort((a, b) => b.time.localeCompare(a.time)), destinations: [...destinations.values()] };
}

/* ---------------------------------------------------------------- collector */

export function synologyCollector(config: SynologyConfig, timeZone = 'UTC', fetcher: Fetch = fetch): Collector {
  const base = config.url.replace(/\/$/, '').replace(/\/webapi$/, '');
  const tls = config.insecure_tls ? { rejectUnauthorized: false } : undefined;
  const successDays = new Map<string, Set<string>>();

  return {
    id: 'synology',
    name: 'Synology DSM',
    kind: 'synology',
    intervalSeconds: config.interval,
    async run(ctx) {
      const parsed = credentials.safeParse(
        await readSecret(config.credentials_file).then((text) => {
          try {
            return JSON.parse(text);
          } catch {
            return undefined;
          }
        }),
      );
      if (!parsed.success) throw new CollectorError('Invalid Synology credentials file');

      const call = async (path: string, api: string, init: RequestInit = { method: 'GET' }, signal = ctx.signal) => {
        const body = await sourceJson('Synology', fetcher, `${base}/webapi/${path}`, envelope, signal, {
          ...init,
          tls,
        });
        if (!body.success) throw new DsmError(api, body.error?.code);
        return body.data;
      };

      const info = apiInfo.safeParse(
        await call(
          `query.cgi?${new URLSearchParams({ api: 'SYNO.API.Info', version: '1', method: 'query', query: Object.keys(APIS).join(',') })}`,
          'SYNO.API.Info',
        ),
      ).data;
      if (!info) throw new CollectorError('Synology returned unexpected API info');
      const endpoint = (api: Api) => {
        const entry = info[api];
        if (!entry) return;
        return { path: entry.path, version: String(Math.max(entry.minVersion, Math.min(entry.maxVersion, APIS[api]))) };
      };
      const auth = endpoint('SYNO.API.Auth');
      if (!auth) throw new CollectorError('Synology does not offer SYNO.API.Auth');

      let sid: string | undefined;
      try {
        sid = await call(auth.path, 'SYNO.API.Auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            api: 'SYNO.API.Auth',
            version: auth.version,
            method: 'login',
            account: parsed.data.username,
            passwd: parsed.data.password,
            session: SESSION,
            format: 'sid',
          }),
        }).then((data) => str(obj(data).sid));
      } catch (error) {
        if (error instanceof DsmError && error.code !== undefined && loginErrors[error.code])
          throw new CollectorError(loginErrors[error.code]);
        throw error;
      }
      if (!sid) throw new CollectorError('Synology login returned no session');
      const session = sid;

      try {
        const read = async (api: Api, method: string, params: Record<string, string> = {}) => {
          const target = endpoint(api);
          if (!target) throw new DsmError(api, undefined);
          const query = new URLSearchParams({ api, version: target.version, method, ...params, _sid: session });
          return obj(await call(`${target.path}?${query}`, api));
        };
        const optional = <T>(promise: Promise<T>, part: string, missing: string[]) =>
          promise.catch(() => {
            missing.push(part);
            return undefined;
          });

        const missing: string[] = [];
        const [dsm, storage, network, load, shareData, taskData, logData] = await Promise.all([
          read('SYNO.DSM.Info', 'getinfo'),
          read('SYNO.Storage.CGI.Storage', 'load_info'),
          optional(read('SYNO.Core.System', 'info', { type: 'network' }), 'hostname', missing),
          optional(read('SYNO.Core.System.Utilization', 'get'), 'utilization', missing),
          optional(read('SYNO.Core.Share', 'list', { additional: '["vol_path"]' }), 'shares', missing),
          optional(
            read('SYNO.Backup.Task', 'list', {
              additional: '["last_bkp_time","last_bkp_result","next_bkp_time","repository","source"]',
            }),
            'Hyper Backup',
            missing,
          ),
          optional(
            read('SYNO.Core.SyslogClient.Log', 'list', { start: '0', limit: '200', target: 'LOCAL' }),
            'logs',
            missing,
          ),
        ]);

        const address = new URL(base).hostname.replace(/^\[|\]$/g, '');
        const hostname = str(network?.server_name) ?? str(network?.hostname) ?? address;
        const hostId = `nas:${hostname}`;
        const disks = (records.safeParse(storage.disks).data ?? []).flatMap((row) => mapDisk(row) ?? []);
        const checks = volumeChecks(storage, ctx.disk);
        const volumes = checks.map(({ volume }) => volume);
        const model = str(dsm.model);
        const cpu = obj(load?.cpu);
        const mem = obj(load?.memory);
        const cpuPct = ['user_load', 'system_load', 'other_load'].reduce<number | undefined>((sum, key) => {
          const value = num(cpu[key]);
          return value === undefined ? sum : (sum ?? 0) + value;
        }, undefined);
        const memTotal = num(mem.total_real);
        const memFree = num(mem.avail_real);
        const fragile = volumes.some((v) => !v.redundancy);
        const status = worst(...disks.map((d) => d.status), ...volumes.map((v) => v.status), fragile ? 'warn' : 'ok');
        const host: HostDetail = {
          id: hostId,
          name: hostname,
          kind: 'nas',
          status,
          reason: nasReason(disks, checks),
          ip: isIP(address) ? address : undefined,
          model: model ? (/^synology/i.test(model) ? model : `Synology ${model}`) : undefined,
          os: str(dsm.version_string),
          uptimeSeconds: num(dsm.uptime),
          cpuPct: cpuPct === undefined ? undefined : percent(cpuPct),
          memory:
            memTotal !== undefined && memFree !== undefined && memTotal >= memFree
              ? { used: (memTotal - memFree) * 1024, total: memTotal * 1024 }
              : undefined,
          disks,
          volumes,
        };

        const tasks = mapTasks(records.safeParse(taskData?.task_list ?? taskData?.tasks).data ?? [], timeZone);
        for (const task of tasks) {
          if (!task.last?.ok) continue;
          const seen = successDays.get(task.id) ?? new Set<string>();
          seen.add(calendarDay(new Date(task.last.time * 1000), timeZone));
          successDays.set(task.id, seen);
        }
        const window = new Set(recentDays(ctx.now, timeZone, 14));
        for (const [id, seen] of successDays) {
          for (const day of seen) if (!window.has(day)) seen.delete(day);
          if (!tasks.some((task) => task.id === id)) successDays.delete(id);
        }
        const backups = mapBackups(
          hostId,
          hostname,
          records.safeParse(shareData?.shares).data ?? [],
          tasks,
          volumes,
          successDays,
          ctx.now,
          timeZone,
          taskData === undefined ? false : undefined,
        );

        const now = epoch(ctx.now);
        const metrics: MetricSample[] = [
          ...hostMetrics(host, now),
          ...disks.flatMap((disk) => [
            ...(disk.tempC === undefined
              ? []
              : [{ hostId, metric: `diskTempC:${disk.id}`, ts: now, value: disk.tempC }]),
            ...(disk.badSectors === undefined
              ? []
              : [{ hostId, metric: `badSectors:${disk.id}`, ts: now, value: disk.badSectors }]),
          ]),
          ...volumes.flatMap((volume) => {
            const value = usagePct(volume.usage);
            return value === undefined ? [] : [{ hostId, metric: `volumePct:${volume.id}`, ts: now, value }];
          }),
        ];

        return {
          hosts: [host],
          backups,
          logs: mapLogs(hostId, records.safeParse(logData?.items ?? logData?.logs).data ?? [], timeZone),
          metrics,
          warning: missing.length ? `Synology ${missing.join(', ')} unavailable` : undefined,
          items: `${disks.length} disks · ${volumes.length} volumes · ${tasks.length} backup tasks`,
        };
      } finally {
        const query = new URLSearchParams({
          api: 'SYNO.API.Auth',
          version: auth.version,
          method: 'logout',
          session: SESSION,
          _sid: session,
        });
        // Own signal: log out even when the run was aborted (sourceJson still bounds it with a timeout).
        await call(`${auth.path}?${query}`, 'SYNO.API.Auth', { method: 'GET' }, new AbortController().signal).catch(
          () => undefined,
        );
      }
    },
  };
}
