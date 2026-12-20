/**
 * Maps the synthetic demo lab to the API contract. Used by the server's demo mode and by the web app's offline demo.
 * Everything here is invented data; times are relative to the demo clock ("now" = 21:40).
 */
import type {
  App,
  AppSuggestion,
  AppUrl,
  AuditSource,
  BackupItem,
  BackupsView,
  CollectorStatus,
  Drift,
  Finding,
  HistoryMetric,
  HistoryRange,
  HostDetail,
  HostKind,
  HostSummary,
  ModemChannel,
  ModemView,
  Monitor,
  Mute,
  OverviewView,
  RangeSeries,
  ScanTarget,
  SecurityView,
  ServiceSummary,
  Status,
} from '@keepwatch/shared';
import { type DemoSet, demoLab } from './index';

type Lab = (typeof demoLab)['typical'];
type RawHost = Lab['hosts'][number] & Record<string, unknown>;

const GB = 1024 ** 3;
const TB = 1024 ** 4;
const DAY = 86_400;

const statusOf = (s: string | undefined): Status =>
  s === 'ok' || s === 'warn' || s === 'crit' || s === 'down' ? s : s === 'off' ? 'unknown' : 'unknown';

const uptimeSeconds = (u: string | undefined): number | undefined => {
  if (!u) return undefined;
  const m = /^(\d+)\s*d$/.exec(u);
  return m ? Number(m[1]) * DAY : undefined;
};

const kindOf = (k: string): HostKind =>
  k === 'iot'
    ? 'device'
    : ((['hypervisor', 'vm', 'lxc', 'nas', 'router', 'modem'] as const).find((x) => x === k) ?? 'device');

const series = (values: number[], stepSeconds: number) => ({ stepSeconds, values });

/** What keepwatch-agent reports for the demo hosts that run it. Documentation MACs only. */
const agentInterfaces: Record<string, HostSummary['interfaces']> = {
  devbox: [
    { name: 'eth0', ip: '192.168.20.81', mac: '02:00:5E:10:00:81' },
    { name: 'tailscale0', ip: '100.64.0.81' },
  ],
  edge: [{ name: 'eth0', ip: '192.168.20.219', mac: '02:00:5E:10:02:19' }],
};

const hostSummary = (h: RawHost, lab: Lab): HostSummary => {
  const hist = (lab.history as Record<string, { ram: number[]; disk: number[] }>)[h.id];
  const ram = h.ram as { used: number; total: number } | undefined;
  const disk = (h.disk as { used: number; total: number } | undefined) ?? undefined;
  const vol = h.vol as { used: number; total: number } | undefined;
  const pools = h.pools as { used: number; total: number }[] | undefined;
  const diskUsage = disk
    ? { used: disk.used * GB, total: disk.total * GB }
    : vol
      ? { used: vol.used * TB, total: vol.total * TB }
      : pools?.[0]
        ? { used: pools[0].used * GB, total: pools[0].total * GB }
        : undefined;
  return {
    id: h.id,
    name: h.name,
    kind: kindOf(h.kind),
    status: statusOf(h.status),
    reason: typeof h.why === 'string' ? h.why : undefined,
    ip: h.ip,
    interfaces: agentInterfaces[h.id],
    parentId: typeof h.parent === 'string' ? h.parent : undefined,
    vmid: typeof h.vmid === 'number' ? h.vmid : undefined,
    os: typeof h.os === 'string' ? h.os : undefined,
    model: typeof h.model === 'string' ? h.model : undefined,
    uptimeSeconds: uptimeSeconds(h.uptime),
    cpuPct: typeof h.cpuNow === 'number' ? h.cpuNow : undefined,
    memory: ram ? { used: ram.used * GB, total: ram.total * GB } : undefined,
    disk: diskUsage,
    memory30d: hist && series(hist.ram, DAY),
    disk30d: hist && series(hist.disk, DAY),
    serviceCount: lab.containers.filter((c) => c.host === h.id).length,
    pendingCount: lab.pending.filter((p) => p.host === h.id).length,
    cpu24h: h.kind === 'iot' || h.kind === 'modem' ? undefined : series(h.cpu as number[], 3600),
  };
};

export function hosts(set: DemoSet = 'typical'): HostSummary[] {
  const lab = demoLab[set];
  return (lab.hosts as RawHost[]).map((host) => hostSummary(host, lab));
}

/** Compose projects for the fleet map's application groups: by host, then service name. */
const composeProjects: Record<string, Record<string, string>> = {
  media: Object.fromEntries(
    ['plex', 'sonarr', 'radarr', 'overseerr', 'tautulli', 'maintainerr'].map((n) => [n, 'media']),
  ),
  home: { homeassistant: 'home', 'matter-server': 'home', mosquitto: 'home' },
  devbox: { postgres: 'devstack', redis: 'devstack', minio: 'devstack', mailpit: 'devstack' },
};

export function services(set: DemoSet = 'typical'): ServiceSummary[] {
  return demoLab[set].containers.map((c) => ({
    id: c.id,
    hostId: c.host,
    name: c.name,
    image: c.image,
    composeProject: composeProjects[c.host]?.[c.name],
    composeService: composeProjects[c.host]?.[c.name] && c.name,
    state: c.state === 'running' || c.state === 'exited' ? c.state : 'unknown',
    ports: c.ports.map((p) => ({ port: Number(p), protocol: 'tcp' as const })),
    cpuPct: c.cpu,
    memoryBytes: c.mem * 1024 * 1024,
    restarts: c.restarts,
    source: 'demo' as const,
  }));
}

export function hostDetail(id: string, set: DemoSet = 'typical'): HostDetail | undefined {
  const L = demoLab[set];
  const raw = (L.hosts as RawHost[]).find((h) => h.id === id);
  if (!raw) return undefined;
  const base = hostSummary(raw, L);
  const hist = (L.history as Record<string, { cpu: number[]; ram: number[]; disk: number[] }>)[id];
  const disks = raw.disks as
    | {
        bay: number;
        model?: string;
        status?: string;
        bad?: number;
        badHistory?: number[];
        temp?: number;
        hours?: number;
        empty?: boolean;
      }[]
    | undefined;
  const vol = raw.vol as { used: number; total: number } | undefined;
  const pools = raw.pools as { name: string; type: string; used: number; total: number }[] | undefined;
  return {
    ...base,
    pools: pools?.map((p) => ({
      id: p.name,
      name: p.name,
      type: p.type,
      usage: { used: p.used * GB, total: p.total * GB },
      status: p.used / p.total > 0.9 ? 'warn' : 'ok',
    })),
    disks: disks?.map((d) => ({
      id: `bay-${d.bay}`,
      slot: `Bay ${d.bay}`,
      model: d.model,
      sizeBytes: d.empty ? undefined : 12 * TB,
      status: d.empty ? 'unknown' : statusOf(d.status),
      tempC: d.temp,
      powerOnHours: d.hours,
      badSectors: d.bad,
      badSectorHistory: d.badHistory && series(d.badHistory, DAY),
      empty: d.empty,
    })),
    volumes: vol
      ? [
          {
            id: 'volume1',
            name: 'Volume 1',
            layout: String(raw.raid ?? ''),
            redundancy: false,
            usage: { used: vol.used * TB, total: vol.total * TB },
            status: 'warn',
          },
        ]
      : undefined,
    pending: L.pending
      .filter((p) => p.host === id)
      .map((p) => ({ hostId: p.host, label: p.change, key: 'config', to: p.change })),
    services: services(set).filter((s) => s.hostId === id),
    history: hist
      ? { cpu: series(hist.cpu, DAY), memoryPct: series(hist.ram, DAY), diskPct: series(hist.disk, DAY) }
      : undefined,
    backups: backups(set).items.filter((b) => b.hostId === id || (raw.kind === 'nas' && b.group === 'NAS shares')),
    modem: raw.kind === 'modem' ? modem(set) : undefined,
  };
}

/** Readings that wobble a little, the same every time. */
const wobble = (i: number, base: number, spread: number) => Number((base + Math.sin(i * 1.7) * spread).toFixed(1));
/** Incident: the top four downstream channels sag below -7 dBmV and uncorrectables climb. */
const WEAK = new Set([29, 30, 31, 32]);

/** A cable modem: 32 + 2 down, 4 + 2 up channels, provisioned, with 24 h of hourly history. */
function modem(set: DemoSet): ModemView {
  const incident = set === 'incident';
  const weak = (n: number) => incident && WEAK.has(n);
  const down = Array.from({ length: 32 }, (_, i): ModemChannel => {
    const n = i + 1;
    return {
      id: `down:${n}`,
      direction: 'down',
      type: 'sc-qam',
      channel: String(n),
      frequencyHz: 261_000_000 + i * 6_000_000,
      modulation: '256QAM',
      powerDbmv: weak(n) ? wobble(n, -8.2, 0.4) : wobble(n, 4.6, 1.1),
      snrDb: weak(n) ? wobble(n, 34.1, 0.5) : wobble(n, 40.3, 0.6),
      corrected: 1_200 + n * 37,
      uncorrected: weak(n) ? 2_400 + n * 11 : n % 7,
      status: weak(n) ? 'warn' : 'ok',
    };
  });
  const ofdm = [0, 1].map(
    (n): ModemChannel => ({
      id: `ofdm:${n}`,
      direction: 'down',
      type: 'ofdm',
      channel: String(n),
      frequencyHz: n ? 690_000_000 : 443_600_000,
      modulation: 'OFDM 4K',
      powerDbmv: wobble(n + 40, 5.5, 0.6),
      snrDb: 43,
      corrected: 182_000_000,
      uncorrected: 181,
      locked: true,
      status: 'ok',
    }),
  );
  const up = [1, 2, 3, 4].map(
    (n): ModemChannel => ({
      id: `up:${n}`,
      direction: 'up',
      type: 'sc-qam',
      channel: String(n),
      frequencyHz: 8_200_000 + (n - 1) * 6_400_000,
      modulation: '64QAM',
      powerDbmv: wobble(n + 50, 40.5, 1.2),
      status: 'ok',
    }),
  );
  const ofdma = [0, 1].map(
    (n): ModemChannel => ({
      id: `ofdma:${n}`,
      direction: 'up',
      type: 'ofdma',
      channel: String(n),
      frequencyHz: 111_800_000 + n * 88_000_000,
      modulation: 'OFDMA 2K',
      powerDbmv: wobble(n + 60, 48.5, 0.5),
      status: 'ok',
    }),
  );
  const steps = ['Hardware', 'Downstream', 'Ranging', 'DHCP', 'Time of day', 'Config file', 'Registration'];
  const hours = Array.from({ length: 24 }, (_, i) => i);
  // Incident: the last five hours go bad.
  const bad = (i: number) => incident && i >= 19;
  return {
    driver: 'hitron',
    channels: [...down, ...ofdm, ...up, ...ofdma],
    provisioning: [
      ...steps.map((step) => ({ step, value: 'Success', ok: true })),
      { step: 'Network access', value: 'Permitted', ok: true },
    ],
    link: 'Up · 1000Mbps Full',
    lost: [],
    correctedPerMin: incident ? 840 : 12.4,
    uncorrectedPerMin: incident ? 3.2 : 0,
    history: {
      uncorrectedPerMin: series(
        hours.map((i) => (bad(i) ? Number((0.6 * (i - 18)).toFixed(1)) : 0)),
        3600,
      ),
      snrMin: series(
        hours.map((i) => (bad(i) ? 34 - (i - 19) * 0.2 : wobble(i, 39.6, 0.3))),
        3600,
      ),
      powerMin: series(
        hours.map((i) => (bad(i) ? -7.2 - (i - 19) * 0.3 : wobble(i, 3.4, 0.2))),
        3600,
      ),
      powerMax: series(
        hours.map((i) => wobble(i, 5.8, 0.2)),
        3600,
      ),
    },
  };
}

const urlsOf = (u: Record<string, string | undefined>): AppUrl[] =>
  (['lan', 'tailnet', 'public'] as const).flatMap((kind) => (u[kind] ? [{ kind, url: u[kind] as string }] : []));

export function apps(set: DemoSet = 'typical'): { apps: App[]; suggestions: AppSuggestion[] } {
  const L = demoLab[set];
  return {
    apps: L.apps.map((a) => {
      const raw = a as typeof a & Record<string, unknown>;
      return {
        id: a.id,
        name: a.name,
        group: a.group,
        icon: a.icon,
        tint: a.tint,
        urls: urlsOf(a.urls as Record<string, string | undefined>),
        hostId: a.host,
        port: a.port,
        status: statusOf(a.status === 'up' ? 'ok' : a.status),
        responseMs: typeof raw.ms === 'number' ? raw.ms : undefined,
        auth: (['login', 'public', 'none', 'whitelist'] as const).find((x) => x === a.auth) ?? 'unknown',
        certDays: typeof raw.cert === 'number' ? raw.cert : undefined,
        source:
          a.source === 'collector' || a.source === 'self' || a.source === 'router' || a.source === 'manual'
            ? 'config'
            : ((['config', 'nginx', 'docker', 'dns', 'proxmox', 'builder'] as const).find((x) => x === a.source) ??
              'demo'),
        pinned: a.pinned,
        flag: typeof raw.flag === 'string' ? raw.flag : undefined,
        note: typeof raw.note === 'string' ? raw.note : undefined,
      };
    }),
    suggestions: L.appSuggestions.map((s, i) => ({
      id: `sugg-${i}`,
      name: s.name,
      hostId: s.host,
      port: s.port,
      source: (['nginx', 'docker', 'dns'] as const).find((x) => x === s.source) ?? 'demo',
      why: s.why,
    })),
  };
}

const daysOf = (h: string): string => h.replace(/u/g, 'u');

export function monitors(set: DemoSet = 'typical'): { monitors: Monitor[]; drifts: Drift[] } {
  const L = demoLab[set];
  return {
    monitors: L.monitors.map((m) => ({
      id: m.id,
      name: m.name,
      kind: m.kind === 'tcp' || m.kind === 'ping' ? m.kind : 'http',
      target: m.target,
      hostId: m.host,
      status: statusOf(m.status),
      uptime30d: m.uptime,
      responseMs: m.ms,
      days: daysOf(m.history),
      latency24h: series(m.series, 3600),
    })),
    drifts: drifts(set),
  };
}

const THRESHOLD: Record<string, number> = { 'd-devbox-disk': 95, 'd-edge-latency': 250 };

export function drifts(set: DemoSet = 'typical'): Drift[] {
  return demoLab[set].drifts.map((d) => ({
    id: d.id,
    hostId: d.host,
    metric: d.metric,
    unit: d.unit,
    direction: d.dir === 'better' ? 'better' : 'worse',
    now: d.now,
    series: series(d.series, DAY),
    threshold: THRESHOLD[d.id],
    etaDays: d.id === 'd-devbox-disk' ? 29 : undefined,
    label: d.text,
  }));
}

const NAS_LOCAL: Record<string, string[]> = { 'Snapshots nightly': ['nas snapshots'] };

export function backups(set: DemoSet = 'typical'): BackupsView {
  const L = demoLab[set];
  const B = L.backups as typeof L.backups & {
    destinations: { name: string; kind: string; used: number; total: number; note?: string }[];
    jobs: { at: string; item: string; dest: string; size: string; dur: string; status: string; note?: string }[];
  };
  const items: BackupItem[] = B.items.map((i) => {
    const raw = i as typeof i & { vmid?: number };
    const host = L.hosts.find((h) => h.name === i.name && h.kind !== 'nas');
    return {
      id: i.id,
      name: i.name,
      group: i.group,
      hostId: i.group === 'NAS shares' ? 'nas' : host?.id,
      vmid: raw.vmid,
      sizeBytes: i.size * (i.unit === 'TB' ? TB : GB),
      localCopies: i.local === 'None' ? [] : (NAS_LOCAL[i.local] ?? [i.local]),
      cloud: i.cloud,
      cloudReady: true,
      lastGood: i.last === 'never' ? undefined : i.last,
      status: statusOf(i.status),
      nights: i.nights,
      noRedundancy: i.group === 'NAS shares',
      note: i.note || undefined,
    };
  });
  return {
    items,
    jobs: B.jobs.map((j, n) => ({
      id: `job-${n}`,
      time: j.at,
      item: j.item,
      destination: j.dest,
      status: j.status === 'failed' ? 'failed' : 'ok',
      note: j.note,
    })),
    destinations: B.destinations.map((d) => ({
      id: d.name,
      name: d.name,
      kind: d.kind === 'cloud' ? 'cloud' : d.kind === 'NAS share' ? 'nas' : 'pve-storage',
      usage: { used: d.used * TB, total: d.total * TB },
      note: d.note,
    })),
  };
}

const SHORT: Record<string, string> = {
  'a-disk2': 'Disk 2 wearing out',
  'a-exposed': '2 sites, no login',
  'a-games-backup': 'Never backed up',
  'a-media-down': 'media is down',
};

const securityUpdate = {
  name: 'libssl3t64',
  installed: '3.0.13-0ubuntu3.5',
  candidate: '3.0.13-0ubuntu3.6',
  security: true,
};
const scanHosts = ['devbox', 'edge', 'media'];

export function findings(set: DemoSet = 'typical'): Finding[] {
  const items = demoLab[set].attention.map<Finding>((a) => ({
    id: a.id,
    severity: a.sev === 'crit' ? 'crit' : 'warn',
    title: set === 'incident' && a.id === 'a-disk2' ? 'Disk 2 failing' : (SHORT[a.id] ?? a.title),
    hostId: a.host,
    since: a.since,
    source: a.source === 'assistant' || a.source === 'probe' ? a.source : 'rule',
    basedOn: [a.basedOn],
    driftId: a.id === 'a-disk2' ? 'd-disk2' : undefined,
    link:
      a.id === 'a-games-backup'
        ? { page: 'backups', id: demoLab[set].backups.items.find((item) => item.name === 'games')?.id }
        : a.id === 'a-exposed'
          ? { page: 'network' }
          : { page: 'host', id: a.host },
  }));
  const incident = set === 'incident';
  items.splice(incident ? 2 : 1, 0, {
    id: 'security:devbox:advisories',
    severity: incident ? 'crit' : 'warn',
    title: incident ? 'Critical fix for the gateway' : 'Security update available',
    hostId: 'devbox',
    since: '120 min ago',
    source: 'rule',
    basedOn: [
      incident
        ? 'express 4.20.0 → 4.21.2'
        : `${securityUpdate.name} · ${securityUpdate.installed} → ${securityUpdate.candidate}`,
      'Daily security scan',
    ],
    link: { page: 'security', id: 'devbox' },
  });
  if (incident) {
    const weak = modem(set).channels.filter((c) => c.status !== 'ok');
    items.push({
      id: 'modem:down-power',
      severity: 'warn',
      title: 'Modem signal level off',
      hostId: 'modem',
      since: '5 hours',
      source: 'rule',
      basedOn: [
        'modem',
        ...weak.slice(0, 3).map((c) => `Down ${c.channel} ${c.powerDbmv?.toFixed(1)} dBmV`),
        `${weak.length - 3} more`,
      ],
      link: { page: 'host', id: 'modem' },
    });
  }
  return items;
}

/** Mutes the demo starts with: the games VM is rebuilt from its repo, so it has no backup on purpose. */
export function mutes(set: DemoSet = 'typical'): Mute[] {
  if (set !== 'typical') return [];
  return [{ id: 'finding:a-games-backup', findingId: 'a-games-backup', note: 'Rebuilt from git, no backup needed' }];
}

export function collectors(set: DemoSet = 'typical'): CollectorStatus[] {
  const every = (s: string): number => {
    const m = /^(\d+)\s*(s|min|h)/.exec(s);
    if (!m) return 0;
    return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'min' ? 60 : 1);
  };
  const sources = demoLab[set].collectors.map<CollectorStatus>((c) => ({
    id: c.id,
    name: c.name,
    kind: c.kind,
    target: c.target,
    intervalSeconds: every(c.every),
    status: c.status === 'ok' ? 'ok' : 'warn',
    items: c.items,
  }));
  sources.push({
    id: 'security',
    name: 'Daily security scan',
    kind: 'security',
    intervalSeconds: DAY,
    lastRunAt: new Date(Date.now() - 7200_000).toISOString(),
    status: 'ok',
    items: `${scanHosts.length} of ${scanHosts.length} hosts checked`,
  });
  return sources;
}

export function overview(set: DemoSet = 'typical'): OverviewView {
  const L = demoLab[set];
  const hs = hosts(set);
  const bk = backups(set).items;
  const fw = L.network.forwards;
  return {
    mode: 'demo',
    generatedAt: new Date().toISOString(),
    hosts: { up: L.headline.up, total: L.headline.total },
    offsite: { covered: bk.filter((b) => b.cloud).length, total: bk.length },
    ports: { ok: fw.filter((f) => f.risk === 'ok').length, total: fw.length },
    findings: findings(set),
    drifts: drifts(set),
    groups: [
      { id: 'pve', name: 'pve', hostIds: hs.filter((h) => h.id === 'pve' || h.parentId === 'pve').map((h) => h.id) },
      { id: 'storage', name: 'storage', hostIds: hs.filter((h) => h.kind === 'nas').map((h) => h.id) },
      {
        id: 'network',
        name: 'network',
        hostIds: hs.filter((h) => h.kind === 'router' || h.kind === 'modem' || h.kind === 'device').map((h) => h.id),
      },
    ],
    hostSummaries: hs,
  };
}

export function security(set: DemoSet = 'typical'): SecurityView {
  const attemptedAt = new Date(Date.now() - 7200_000).toISOString();
  const incident = set === 'incident';
  return {
    enabled: true,
    running: false,
    intervalSeconds: DAY,
    nextRunAt: new Date(Date.parse(attemptedAt) + DAY * 1000).toISOString(),
    hosts: scanHosts.map((hostId) => {
      const devbox = hostId === 'devbox';
      const targets: ScanTarget[] = [
        {
          kind: 'host',
          id: 'host',
          label: 'Host packages',
          checkedAt: attemptedAt,
          packages: devbox ? 843 : 612,
          risks: devbox
            ? [
                {
                  name: securityUpdate.name,
                  installed: securityUpdate.installed,
                  fixed: securityUpdate.candidate,
                  severity: 'HIGH',
                  advisories: ['DEMO-2026-1042'],
                },
              ]
            : [],
        },
      ];
      if (devbox)
        targets.push({
          kind: 'app',
          id: 'builder',
          label: 'Site builder',
          checkedAt: attemptedAt,
          packages: 316,
          risks: [{ name: 'cookie', installed: '0.6.0', severity: 'LOW', advisories: ['DEMO-2026-1500'] }],
        });
      const images = new Map<string, string[]>();
      for (const c of demoLab[set].containers) {
        if (c.host !== hostId || c.state !== 'running') continue;
        const names = images.get(c.image) ?? [];
        names.push(c.name);
        images.set(c.image, names);
      }
      for (const [image, containers] of images) {
        targets.push({
          kind: 'image',
          id: image,
          label: image,
          containers,
          checkedAt: attemptedAt,
          packages: 128,
          risks: containers.includes('agent-gateway')
            ? [
                {
                  name: 'express',
                  installed: '4.20.0',
                  fixed: '4.21.2',
                  severity: incident ? 'CRITICAL' : 'MEDIUM',
                  advisories: ['DEMO-2026-2301', 'DEMO-2026-2309'],
                  changed: incident ? ['DEMO-2026-2309'] : undefined,
                },
              ]
            : [],
        });
      }
      return {
        hostId,
        scan: {
          hostId,
          attemptedAt,
          databaseAt: attemptedAt,
          updatesAt: attemptedAt,
          os: demoLab[set].hosts.find((h) => h.id === hostId)?.os,
          kernel: '6.8.0-52-generic',
          docker: '28.3.3',
          reboot: incident && hostId === 'edge',
          packageManager: 'apt',
          warnings: [],
          updates: [
            ...(devbox ? [securityUpdate] : []),
            { name: 'git', installed: '2.43.0-1ubuntu7.1', candidate: '2.43.0-1ubuntu7.2', security: false },
          ],
          targets,
          audits: devbox ? demoAudits(attemptedAt, incident) : undefined,
        },
      };
    }),
  };
}

/** Range lengths and the steps the server picks for them with default retention. */
const RANGES: Record<HistoryRange, { seconds: number; step: number }> = {
  '24h': { seconds: DAY, step: 300 },
  '7d': { seconds: 7 * DAY, step: 3600 },
  '30d': { seconds: 30 * DAY, step: 7200 },
  '90d': { seconds: 90 * DAY, step: 21_600 },
  '1y': { seconds: 365 * DAY, step: DAY },
};

/** Deterministic noise in [-1, 1]. */
const noise = (n: number) => {
  const h = Math.sin(n * 12.9898) * 43_758.5453;
  return (h - Math.floor(h)) * 2 - 1;
};

/** The fixture samples a demo range is shaped from: hourly where the fixture has them for 24 h, daily otherwise. */
function rangeAnchors(lab: Lab, id: string, metric: HistoryMetric, range: HistoryRange) {
  const host = (lab.hosts as RawHost[]).find((h) => h.id === id);
  const histories = lab.history as Record<string, { cpu: number[]; ram: number[]; disk: number[] }>;
  // Own keys only: an id such as `constructor` must not reach Object.prototype.
  const hist = Object.hasOwn(histories, id) ? histories[id] : undefined;
  if (metric === 'latencyMs') {
    const monitor = lab.monitors.find((m) => m.id === id);
    return monitor && { values: monitor.series, step: 3600, spread: 0.08, percent: false };
  }
  if (metric === 'cpu') {
    const hourly = host?.kind === 'iot' ? undefined : (host?.cpu as number[] | undefined);
    if (range === '24h' && hourly) return { values: hourly, step: 3600, spread: 3, percent: true };
    return hist && { values: hist.cpu, step: DAY, spread: 3, percent: true };
  }
  if (metric === 'memoryPct') return hist && { values: hist.ram, step: DAY, spread: 1.5, percent: true };
  if (metric === 'diskPct') return hist && { values: hist.disk, step: DAY, spread: 0.3, percent: true };
  return undefined;
}

/**
 * A believable demo series over `range`, shaped by the fixture's own samples and ending at their latest value. Longer
 * ranges than the fixture covers walk its samples back and forth. Everything is invented.
 */
export function metricRange(
  id: string,
  metric: HistoryMetric,
  range: HistoryRange,
  set: DemoSet = 'typical',
): RangeSeries {
  const { seconds, step } = RANGES[range];
  const count = seconds / step;
  const empty = () => Array.from({ length: count }, (): number | null => null);
  const result: RangeSeries = { range, stepSeconds: step, values: empty(), min: empty(), max: empty() };
  if (metric === 'hostsUp') return id === 'lab' ? hostsUpRange(result, demoLab[set].headline) : result;
  const anchors = rangeAnchors(demoLab[set], id, metric, range);
  const last = (anchors?.values.length ?? 0) - 1;
  if (!anchors || last < 0) return result;
  const seed = [...`${id}:${metric}`].reduce((sum, c) => sum + c.charCodeAt(0), 0);
  const period = 2 * last;
  for (let i = 0; i < count; i++) {
    let at = last - ((count - 1 - i) * step) / anchors.step;
    if (!period) at = 0;
    else if (at < 0) at = ((at % period) + period) % period;
    if (at > last) at = period - at;
    const low = Math.floor(at);
    const from = anchors.values[low] ?? 0;
    const to = anchors.values[Math.min(low + 1, last)] ?? from;
    const scale = anchors.percent ? anchors.spread : Math.max(from, 1) * anchors.spread;
    // Averages over longer buckets wobble less, but their lowest and highest samples spread wider.
    const calm = Math.sqrt(Math.min(1, 3600 / step));
    const wide = 1 + Math.log2(Math.max(1, step / 3600)) / 2;
    const ending = i === count - 1 ? 0 : calm;
    const clamp = (v: number) =>
      Math.round((anchors.percent ? Math.min(100, Math.max(0, v)) : Math.max(0, v)) * 10) / 10;
    const value = clamp(from + (to - from) * (at - low) + noise(seed + i) * scale * ending);
    const spike = noise(seed + i + 0.5) > 0.92 ? 6 : 1.5;
    result.values[i] = value;
    result.min[i] = clamp(value - Math.abs(noise(seed + i + 0.25)) * scale * wide);
    result.max[i] = clamp(value + Math.abs(noise(seed + i + 0.75)) * scale * wide * spike);
  }
  return result;
}

/** Lab hosts up over a range: the current count, with a host now and then briefly down inside a bucket. */
function hostsUpRange(series: RangeSeries, { up }: { up: number }): RangeSeries {
  const last = series.values.length - 1;
  series.values.forEach((_, i) => {
    const dip = i < last && noise(up + i) > 0.85 ? 1 : 0;
    series.values[i] = Math.round((up - dip * Math.abs(noise(up + i + 0.5)) * 0.5) * 10) / 10;
    series.min[i] = up - dip;
    series.max[i] = up;
  });
  return series;
}

/** Synthetic hardening and exposure results for the demo devbox. Addresses use the documentation range. */
function demoAudits(checkedAt: string, incident: boolean): AuditSource[] {
  return [
    {
      tool: 'lynis',
      checkedAt,
      score: 68,
      checks: [
        {
          id: 'SSH-7408:root',
          title: 'SSH permits root login',
          severity: 'MEDIUM',
          detail: 'SSH-7408 · PermitRootLogin (set YES to NO)',
        },
        { id: 'FIRE-4590', title: 'No active firewall rules found', severity: 'LOW', detail: 'FIRE-4590' },
        { id: 'AUTH-9230', title: 'Configure password hashing rounds', severity: 'LOW', detail: 'AUTH-9230' },
      ],
    },
    {
      tool: 'docker-bench',
      checkedAt,
      checks: [
        {
          id: '5.32',
          title: 'Ensure that the Docker socket is not mounted inside any containers',
          severity: 'HIGH',
          detail: 'agent-gateway',
        },
        {
          id: '5.11',
          title: 'Ensure that the memory usage for containers is limited',
          severity: 'LOW',
          detail: 'builder, preview',
        },
      ],
    },
    {
      tool: 'nmap',
      checkedAt,
      checks: [
        ...(incident
          ? [
              {
                id: 'tcp/5432@192.0.2.20',
                title: 'Database reachable on the network · 192.0.2.20:5432',
                severity: 'HIGH' as const,
                detail: 'postgresql · PostgreSQL DB',
                changed: true,
              },
            ]
          : []),
        { id: 'tcp/22@192.0.2.20', title: 'Open port · 192.0.2.20:22', severity: 'LOW', detail: 'ssh · OpenSSH 9.6p1' },
        { id: 'tcp/443@192.0.2.20', title: 'Open port · 192.0.2.20:443', severity: 'LOW', detail: 'http · nginx' },
      ],
    },
    {
      tool: 'nuclei',
      checkedAt,
      checks: [
        {
          id: 'git-config@https://192.0.2.20/.git/config',
          title: 'Git config exposed',
          severity: 'MEDIUM',
          detail: 'https://192.0.2.20/.git/config',
        },
      ],
    },
  ];
}
