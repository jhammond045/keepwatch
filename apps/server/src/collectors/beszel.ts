import { isIP } from 'node:net';
import type { HostDetail, PortBinding, ServiceSummary, Usage } from '@keepwatch/shared';
import { z } from 'zod';
import { type Config, readSecret } from '../config';
import { type DiskThresholds, diskCheck, diskReason, percent } from '../rules';
import { epoch } from '../time';
import { batch, type Fetch, num, obj, type RecordData, records, SourceHttpError, sourceJson, str } from './http';
import { hostMetrics } from './metrics';
import { type Collector, CollectorError } from './types';

type BeszelConfig = Extract<Config['collectors']['beszel'], { enabled: true }>;
const credentials = z.object({ email: z.email(), password: z.string().min(1) });
const authResponse = z.object({ token: z.string().min(1) });
const page = z.object({ items: records, totalPages: z.number().int().nonnegative() });
const GB = 1024 ** 3;
const MB = 1024 ** 2;

function usage(used: unknown, total: unknown, scale = 1): Usage | undefined {
  const u = num(used);
  const t = num(total);
  if (u !== undefined && t !== undefined && t > 0) return { used: u * scale, total: t * scale };
}

function binding(value: unknown): PortBinding[] {
  const text = str(value);
  if (!text) return [];
  const byKey = new Map<string, PortBinding>();
  for (const hit of text.matchAll(/(?:^|[\s,])(?:\S*?:)?(\d+)(?:-\d+)?->\d+(?:-\d+)?\/(tcp|udp)(?=$|[\s,])/g)) {
    const first = Number(hit[1]);
    const range = /:(\d+)-(\d+)->/.exec(hit[0]) ?? /^(\d+)-(\d+)->/.exec(hit[0].trim());
    const last = range ? Math.min(Number(range[2]), 65535) : first;
    const protocol = hit[2] === 'udp' ? 'udp' : 'tcp';
    for (let port = first; port <= last && port <= 65535; port++) {
      if (port > 0) byKey.set(`${port}/${protocol}`, { port, protocol });
    }
  }
  return [...byKey.values()];
}

function container(row: RecordData, hostId: string, legacy: boolean): ServiceSummary | undefined {
  const name = str(row.name ?? row.n);
  if (!name) return;
  const raw = str(row.status)?.toLowerCase();
  const state =
    raw === 'running' || raw === 'exited' || raw === 'restarting' || raw === 'paused'
      ? raw
      : raw?.startsWith('up ') || legacy
        ? 'running'
        : 'unknown';
  const memory = num(row.memory ?? row.m);
  const cpu = num(row.cpu ?? row.c);
  return {
    id: `beszel:${hostId}:${str(row.id) ?? name}`,
    hostId,
    name,
    image: str(row.image),
    state,
    cpuPct: cpu === undefined ? undefined : percent(cpu),
    memoryBytes: memory === undefined ? undefined : Math.round(memory * MB),
    ports: binding(row.ports),
    source: 'beszel',
  };
}

function mapSystem(system: RecordData, stats: RecordData, id: string, thresholds?: DiskThresholds): HostDetail {
  const info = obj(system.info);
  const up = system.status === 'up';
  const address = str(system.host);
  const disk = up ? usage(stats.du, stats.d, GB) : undefined;
  // Some agents report only a percentage. Keep it so a merged Proxmox guest can be judged on it too.
  const dp = up && !disk ? num(info.dp) : undefined;
  const diskPct = dp === undefined ? undefined : percent(dp);
  const full = diskCheck(disk ?? diskPct, thresholds);
  const diskTripped = full.status === 'warn' || full.status === 'crit';
  const cpu = num(stats.cpu ?? info.cpu);
  const mem = Array.isArray(stats.mem) ? (stats.mem as unknown[]) : [];
  return {
    id: `beszel:${id}`,
    name: str(system.name) ?? id,
    ip: address && isIP(address) ? address : undefined,
    kind: 'device',
    status: up ? (diskTripped ? full.status : 'ok') : system.status === 'down' ? 'down' : 'unknown',
    reason: system.status === 'down' ? 'Beszel system is down' : up ? diskReason(full) : undefined,
    model: str(info.m),
    uptimeSeconds: up ? num(info.u) : undefined,
    cpuPct: up && cpu !== undefined ? percent(cpu) : undefined,
    memory: up ? (usage(mem[1], mem[0]) ?? usage(stats.mu, stats.m, GB)) : undefined,
    disk,
    diskPct,
  };
}

export function beszelCollector(config: BeszelConfig, fetcher: Fetch = fetch): Collector {
  const base = config.url.replace(/\/$/, '');
  return {
    id: 'beszel',
    name: 'Beszel',
    kind: 'beszel',
    intervalSeconds: config.interval,
    async run(ctx) {
      const secret = await readSecret(config.credentials_file);
      let identity: z.infer<typeof credentials>;
      try {
        identity = credentials.parse(JSON.parse(secret));
      } catch {
        throw new CollectorError('Invalid Beszel credentials file');
      }
      const source = 'Beszel';
      const { token } = await sourceJson(
        source,
        fetcher,
        `${base}/api/collections/users/auth-with-password`,
        authResponse,
        ctx.signal,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identity: identity.email, password: identity.password }),
        },
      );
      const getPage = (name: string, params: URLSearchParams) =>
        sourceJson(source, fetcher, `${base}/api/collections/${name}/records?${params}`, page, ctx.signal, {
          headers: { Authorization: token },
        });
      const list = async (name: string, filter?: string) => {
        const params = new URLSearchParams({ perPage: '200', page: '1' });
        if (filter) params.set('filter', filter);
        const first = await getPage(name, params);
        const items = first.items;
        for (let i = 2; i <= first.totalPages; i++) {
          params.set('page', String(i));
          items.push(...(await getPage(name, params)).items);
        }
        return items;
      };
      const latest = async (name: string, id: string) =>
        (
          await getPage(
            name,
            new URLSearchParams({
              filter: `system="${id}" && type="1m"`,
              sort: '-created',
              perPage: '1',
            }),
          )
        ).items[0];
      const systems = await list('systems');
      let containers: RecordData[] | undefined;
      try {
        containers = await list('containers');
      } catch (error) {
        if (!(error instanceof SourceHttpError) || error.code !== 404) throw error;
      }
      const gathered = await batch(systems, 4, async (system) => {
        const id = str(system.id);
        if (!id || !/^[a-z0-9_-]+$/i.test(id)) throw new CollectorError('Beszel system has an invalid ID');
        const stats = system.status === 'up' ? obj((await latest('system_stats', id))?.stats) : {};
        const host = mapSystem(system, stats, id, ctx.disk);
        const historical =
          containers === undefined && system.status === 'up' ? (await latest('container_stats', id))?.stats : undefined;
        const rows = containers?.filter((row) => row.system === id) ?? records.safeParse(historical).data ?? [];
        const services = rows.flatMap((row) => {
          const service = container(row, host.id, containers === undefined);
          return service ? [system.status === 'up' ? service : { ...service, state: 'unknown' as const }] : [];
        });
        return { host, services };
      });
      const hosts = gathered.map(({ host }) => host);
      const services = gathered.flatMap((row) => row.services);
      return {
        hosts,
        services,
        metrics: hosts.flatMap((host) => hostMetrics(host, epoch(ctx.now))),
        items: `${systems.length} systems · ${services.length} containers`,
      };
    },
  };
}
