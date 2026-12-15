import type { App, Drift, HostKind, HostSummary, Status } from '@keepwatch/shared';

export type Tone = 'ok' | 'warn' | 'crit' | 'sky' | 'ai' | 'off';

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;

/** Formats byte counts into compact human-readable strings (e.g. "420 GB", "14.3 TB"). */
export function formatBytes(bytes: number | undefined, decimals = 1): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  if (bytes >= TB) {
    const v = bytes / TB;
    return `${v >= 100 ? Math.round(v) : trimZero(v.toFixed(decimals))} TB`;
  }
  if (bytes >= GB) {
    const v = bytes / GB;
    return `${v >= 10 ? Math.round(v) : trimZero(v.toFixed(decimals))} GB`;
  }
  if (bytes >= MB) {
    const v = bytes / MB;
    return `${v >= 10 ? Math.round(v) : trimZero(v.toFixed(decimals))} MB`;
  }
  if (bytes >= KB) {
    return `${Math.round(bytes / KB)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

/** Formats a used/total pair in a shared unit (TB or GB), returning numeric parts for big ring labels. */
export function formatUsageParts(used: number, total: number): { used: string; total: string; unit: string } {
  if (total >= TB) {
    const u = used / TB;
    const t = total / TB;
    return {
      used: trimZero(u.toFixed(1)),
      total: trimZero(t.toFixed(t >= 10 ? 0 : 1)),
      unit: 'TB',
    };
  }
  const u = used / GB;
  const t = total / GB;
  return {
    used: u < 10 ? trimZero(u.toFixed(1)) : String(Math.round(u)),
    total: t < 10 ? trimZero(t.toFixed(1)) : String(Math.round(t)),
    unit: 'GB',
  };
}

function trimZero(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

/** Formats durations in seconds into short labels ("112 d", "4 h", "12 m", "30 s"). */
export function formatDuration(seconds: number | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86_400) {
    const h = seconds / 3600;
    return `${h >= 10 ? Math.round(h) : trimZero(h.toFixed(1))} h`;
  }
  const d = Math.round(seconds / 86_400);
  return `${d} d`;
}

/** Formats collector intervals nicely ("30 s", "5 min", "1 h", "live"). */
export function formatInterval(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'live';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${trimZero((seconds / 3600).toFixed(1))} h`;
}

/** Formats an ISO timestamp or relative demo timestamp into a short relative string. */
export function formatTimeAgo(isoOrText: string | undefined, nowMs = Date.now()): string {
  if (!isoOrText) return '—';
  const parsed = Date.parse(isoOrText);
  if (Number.isNaN(parsed)) return isoOrText;
  const diffSec = Math.max(0, Math.round((nowMs - parsed) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec} s ago`;
  if (diffSec < 3600) return `${Math.round(diffSec / 60)} min ago`;
  if (diffSec < 86_400) return `${Math.round(diffSec / 3600)} h ago`;
  return `${Math.round(diffSec / 86_400)} d ago`;
}

/** Computes a rounded 0..100 percentage safely. */
export function pct(used: number, total: number): number {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

/** Strips scheme from URLs for compact display. */
export function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//, '');
}

/** Returns true if a #RRGGBB tint is bright enough to need dark ink text/icon. */
export function isLightHex(hex: string | undefined): boolean {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return false;
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.68;
}

/** Maps API status to Glance visual tone. */
export function statusToTone(
  status: Status | 'running' | 'exited' | 'restarting' | 'paused' | 'error' | 'disabled',
): Tone {
  switch (status) {
    case 'ok':
    case 'running':
      return 'ok';
    case 'warn':
    case 'restarting':
      return 'warn';
    case 'crit':
    case 'down':
    case 'error':
      return 'crit';
    default:
      return 'off';
  }
}

export function worstTone(tones: (Tone | null | undefined)[]): 'ok' | 'warn' | 'crit' {
  if (tones.includes('crit')) return 'crit';
  if (tones.includes('warn')) return 'warn';
  return 'ok';
}

const HOST_SHORT_NAME: Record<string, string> = {
  homeassistant: 'home',
  router: 'gateway',
  cams: 'cameras',
};

export function hostDisplayName(host: Pick<HostSummary, 'id' | 'name'> | undefined, fallbackId?: string): string {
  if (!host) return fallbackId ? (HOST_SHORT_NAME[fallbackId] ?? fallbackId) : '';
  return HOST_SHORT_NAME[host.name] ?? HOST_SHORT_NAME[host.id] ?? host.name;
}

export function hostKindLabel(kind: HostKind): string {
  switch (kind) {
    case 'hypervisor':
      return 'Host';
    case 'vm':
      return 'VM';
    case 'lxc':
      return 'LXC';
    case 'nas':
      return 'NAS';
    case 'router':
      return 'Router';
    case 'modem':
      return 'Modem';
    case 'device':
      return 'Device';
  }
}

export type IconName =
  | 'server'
  | 'code'
  | 'play'
  | 'route'
  | 'home'
  | 'game'
  | 'sync'
  | 'nas'
  | 'router'
  | 'camera'
  | 'cloud'
  | 'cloudUp'
  | 'lock'
  | 'unlock'
  | 'globe'
  | 'spark'
  | 'alert'
  | 'check'
  | 'x'
  | 'up'
  | 'down'
  | 'folder'
  | 'cube'
  | 'disk'
  | 'radar'
  | 'clock'
  | 'moon'
  | 'arrDown'
  | 'arrUp'
  | 'arrRight'
  | 'chev'
  | 'chevL'
  | 'ban'
  | 'plus'
  | 'door'
  | 'refresh'
  | 'shield'
  | 'eye'
  | 'grid'
  | 'logs'
  | 'pulse'
  | 'bot'
  | 'gear'
  | 'key'
  | 'search'
  | 'file'
  | 'plug'
  | 'pause'
  | 'db'
  | 'hand'
  | 'bell'
  | 'port'
  | 'gauge'
  | 'bolt'
  | 'broom'
  | 'term'
  | 'copy'
  | 'ext'
  | 'mail'
  | 'pin'
  | 'star'
  | 'dots';

const HOST_ID_GLYPH: Record<string, IconName> = {
  router: 'router',
  gateway: 'router',
  pve: 'server',
  devbox: 'code',
  media: 'play',
  edge: 'route',
  home: 'home',
  games: 'game',
  rclone: 'sync',
  nas: 'nas',
  cams: 'camera',
};

export function hostGlyph(host: Pick<HostSummary, 'id' | 'kind'> | undefined): IconName {
  if (!host) return 'server';
  const byId = HOST_ID_GLYPH[host.id];
  if (byId) return byId;
  switch (host.kind) {
    case 'nas':
      return 'nas';
    case 'router':
      return 'router';
    case 'modem':
      return 'plug';
    case 'hypervisor':
      return 'server';
    case 'lxc':
      return 'cube';
    case 'device':
      return 'camera';
    default:
      return 'server';
  }
}

const APP_GLYPH_MAP: Record<string, IconName> = {
  plex: 'play',
  home: 'home',
  cams: 'camera',
  pve: 'server',
  proxmox: 'server',
  dsm: 'nas',
  nas: 'nas',
  router: 'router',
  proxy: 'route',
  nginx: 'route',
  status: 'pulse',
  stats: 'up',
  keepwatch: 'eye',
  panel: 'game',
  survival: 'cube',
  builder: 'grid',
  feed: 'logs',
  mailpit: 'mail',
  requests: 'mail',
  sonarr: 'radar',
  radarr: 'gauge',
  tautulli: 'logs',
  sabnzbd: 'arrDown',
  prowlarr: 'search',
  minio: 'db',
  'preview-a': 'code',
  'preview-b': 'code',
  code: 'code',
  play: 'play',
  server: 'server',
  route: 'route',
  game: 'game',
  camera: 'camera',
  db: 'db',
  mail: 'mail',
  eye: 'eye',
  grid: 'grid',
  pulse: 'pulse',
};

export function appGlyph(app: Pick<App, 'id' | 'icon'>): IconName | null {
  if (app.icon && APP_GLYPH_MAP[app.icon]) return APP_GLYPH_MAP[app.icon] ?? null;
  if (APP_GLYPH_MAP[app.id]) return APP_GLYPH_MAP[app.id] ?? null;
  return null;
}

export function appMonogram(name: string): string {
  const match = /[A-Za-z0-9]/.exec(name);
  return (match ? match[0] : '?').toUpperCase();
}

/**
 * Pure filter for the Apps launcher search bar.
 * Matches name, hostId, resolved host display name, port, group, and any URL.
 */
export function filterApps(apps: App[], query: string, hostNames: Record<string, string> = {}): App[] {
  const q = query.trim().toLowerCase();
  if (!q) return apps;
  return apps.filter((app) => {
    const fields: string[] = [
      app.name,
      app.group,
      app.hostId ?? '',
      app.hostId ? (hostNames[app.hostId] ?? '') : '',
      app.port != null ? String(app.port) : '',
      ...app.urls.map((u) => u.url),
    ];
    return fields.some((field) => field.toLowerCase().includes(q));
  });
}

export function driftShortLabel(drift: Drift): string {
  const map: Record<string, string> = {
    'd-devbox-disk': 'devbox disk',
    'd-disk2': 'disk 2',
    'd-edge-latency': 'proxy p95',
    'd-plex': 'plex buffering',
  };
  if (map[drift.id]) return map[drift.id] ?? drift.metric;
  return `${drift.hostId} ${drift.metric}`;
}

export function primaryAppUrl(app: App): string | undefined {
  return (
    app.urls.find((u) => u.kind === 'public')?.url ??
    app.urls.find((u) => u.kind === 'lan')?.url ??
    app.urls.find((u) => u.kind === 'tailnet')?.url ??
    app.urls[0]?.url
  );
}
