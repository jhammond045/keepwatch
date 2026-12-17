import type { DemoSet } from '@keepwatch/fixtures';
import * as fixturesApi from '@keepwatch/fixtures/api';
import * as fixturesNetwork from '@keepwatch/fixtures/network';
import type {
  App,
  AppSuggestion,
  BackupItem,
  BackupJob,
  BackupsView,
  CollectorStatus,
  Drift,
  Finding,
  HostDetail,
  HostSummary,
  LogsQuery,
  LogsView,
  Monitor,
  Mute,
  MutedFinding,
  MuteInput,
  MutesView,
  NetworkView,
  OverviewView,
  ServiceSummary,
} from '@keepwatch/shared';

export interface CreateAppInput {
  name: string;
  group: string;
  url: string;
  urlKind?: 'lan' | 'tailnet' | 'public';
  hostId?: string;
  port?: number;
  tint?: string;
  pinned?: boolean;
}

export interface PatchAppInput {
  pinned?: boolean;
  name?: string;
  group?: string;
  note?: string;
}

interface DemoOverlay {
  pins: Record<string, boolean>;
  ignoredSuggestions: Set<string>;
  addedApps: App[];
}

const overlays: Record<DemoSet, DemoOverlay> = {
  typical: { pins: {}, ignoredSuggestions: new Set(), addedApps: [] },
  incident: { pins: {}, ignoredSuggestions: new Set(), addedApps: [] },
};

const SUGG_GROUPS: Record<string, string> = {
  docker: 'Home',
  nginx: 'Dev',
  dns: 'Sites',
};

/** Browser-demo cloud backup state: switched items and the simulated sync jobs (see demoCloud.ts). */
interface DemoCloud {
  on: Map<string, boolean>;
  jobs: BackupJob[];
}

const clouds: Record<DemoSet, DemoCloud> = {
  typical: { on: new Map(), jobs: [] },
  incident: { on: new Map(), jobs: [] },
};

export function setDemoCloud(set: DemoSet, itemId: string, on: boolean, job?: BackupJob): void {
  clouds[set].on.set(itemId, on);
  if (job) clouds[set].jobs.unshift(job);
}

const withCloud = (set: DemoSet, item: BackupItem): BackupItem => ({
  ...item,
  cloud: clouds[set].on.get(item.id) ?? item.cloud,
});

/** Browser-demo mutes per set, kept for this page load only, like the server demo's. Ends are checked on every read. */
const mutes: Record<DemoSet, Mute[]> = {
  typical: fixturesApi.mutes('typical'),
  incident: fixturesApi.mutes('incident'),
};

function liveMutes(set: DemoSet): Mute[] {
  mutes[set] = mutes[set].filter((m) => !m.until || Date.parse(m.until) > Date.now());
  return mutes[set];
}

const withMute = <T extends HostSummary>(set: DemoSet, host: T): T => ({
  ...host,
  muted: liveMutes(set).find((m) => m.hostId === host.id),
});

function splitDemoFindings(set: DemoSet): { active: Finding[]; muted: MutedFinding[] } {
  const active: Finding[] = [];
  const muted: MutedFinding[] = [];
  for (const finding of fixturesApi.findings(set)) {
    const list = liveMutes(set);
    const mute =
      list.find((m) => m.findingId === finding.id) ??
      (finding.hostId ? list.find((m) => m.hostId === finding.hostId) : undefined);
    if (mute) muted.push({ ...finding, muteId: mute.id });
    else active.push(finding);
  }
  return { active, muted };
}

export function getDemoMutes(set: DemoSet): MutesView {
  return { mutes: liveMutes(set), findings: splitDemoFindings(set).muted };
}

export function muteDemo(input: MuteInput, set: DemoSet): Mute {
  const id = input.hostId ? `host:${input.hostId}` : `finding:${input.findingId}`;
  const mute: Mute = { id, ...input, at: new Date().toISOString() };
  mutes[set] = [...liveMutes(set).filter((m) => m.id !== id), mute];
  return mute;
}

export function unmuteDemo(id: string, set: DemoSet): { ok: true } {
  mutes[set] = liveMutes(set).filter((m) => m.id !== id);
  return { ok: true };
}

export function getDemoOverview(set: DemoSet): OverviewView {
  const view = fixturesApi.overview(set);
  const items = getDemoBackups(set).items;
  const hostSummaries = view.hostSummaries.map((h) => withMute(set, h));
  const counted = hostSummaries.filter((h) => !h.muted);
  const up = counted.filter((h) => h.status !== 'down' && h.status !== 'unknown').length;
  return {
    ...view,
    findings: splitDemoFindings(set).active,
    hostSummaries,
    hosts: liveMutes(set).some((m) => m.hostId) ? { up, total: counted.length } : view.hosts,
    offsite: { covered: items.filter((b) => b.cloud).length, total: items.length },
  };
}

export function getDemoHosts(set: DemoSet): HostSummary[] {
  return fixturesApi.hosts(set).map((h) => withMute(set, h));
}

export function getDemoHostDetail(id: string, set: DemoSet): HostDetail | undefined {
  const detail = fixturesApi.hostDetail(id, set);
  return detail && withMute(set, { ...detail, backups: detail.backups?.map((b) => withCloud(set, b)) });
}

export function getDemoServices(set: DemoSet): ServiceSummary[] {
  return fixturesApi.services(set);
}

export function getDemoApps(set: DemoSet): { apps: App[]; suggestions: AppSuggestion[] } {
  const base = fixturesApi.apps(set);
  const ov = overlays[set];
  const merged = [...base.apps, ...ov.addedApps].map((app) => ({
    ...app,
    pinned: ov.pins[app.id] ?? app.pinned,
  }));
  const suggestions = base.suggestions.filter((s) => !ov.ignoredSuggestions.has(s.id));
  return { apps: merged, suggestions };
}

export function patchDemoApp(id: string, patch: PatchAppInput, set: DemoSet): App {
  const ov = overlays[set];
  if (typeof patch.pinned === 'boolean') {
    ov.pins[id] = patch.pinned;
  }
  const existingAdded = ov.addedApps.find((a) => a.id === id);
  if (existingAdded) {
    if (patch.name !== undefined) existingAdded.name = patch.name;
    if (patch.group !== undefined) existingAdded.group = patch.group;
    if (patch.note !== undefined) existingAdded.note = patch.note;
    if (patch.pinned !== undefined) existingAdded.pinned = patch.pinned;
  }
  const found = getDemoApps(set).apps.find((a) => a.id === id);
  if (!found) {
    throw new Error(`App not found: ${id}`);
  }
  return found;
}

export function createDemoApp(input: CreateAppInput, set: DemoSet): App {
  const ov = overlays[set];
  const created: App = {
    id: `manual-${Date.now()}`,
    name: input.name.trim(),
    group: input.group || 'Infrastructure',
    tint: input.tint || '#6C8EE6',
    urls: [{ kind: input.urlKind ?? 'lan', url: input.url.trim() }],
    hostId: input.hostId || undefined,
    port: input.port,
    status: 'ok',
    auth: 'login',
    source: 'config',
    pinned: Boolean(input.pinned),
  };
  ov.addedApps.push(created);
  return created;
}

export function acceptDemoSuggestion(id: string, set: DemoSet): App {
  const base = fixturesApi.apps(set);
  const sugg = base.suggestions.find((s) => s.id === id);
  if (!sugg) {
    throw new Error(`Suggestion not found: ${id}`);
  }
  const ov = overlays[set];
  ov.ignoredSuggestions.add(id);

  const host = fixturesApi.hosts(set).find((h) => h.id === sugg.hostId);
  const isDns = sugg.source === 'dns';
  const url =
    sugg.url ??
    (isDns ? `https://${sugg.name}` : `http://${host?.ip ?? '192.168.20.1'}${sugg.port ? `:${sugg.port}` : ''}`);

  const app: App = {
    id: `accepted-${sugg.id}`,
    name: sugg.name,
    group: SUGG_GROUPS[sugg.source] ?? 'Infrastructure',
    tint: '#7C8494',
    urls: [{ kind: isDns ? 'public' : 'lan', url }],
    hostId: sugg.hostId,
    port: sugg.port,
    status: 'ok',
    auth: 'login',
    source: sugg.source,
    pinned: false,
  };
  ov.addedApps.push(app);
  return app;
}

export function ignoreDemoSuggestion(id: string, set: DemoSet): { ok: true } {
  overlays[set].ignoredSuggestions.add(id);
  return { ok: true };
}

export function getDemoMonitors(set: DemoSet): { monitors: Monitor[]; drifts: Drift[] } {
  return fixturesApi.monitors(set);
}

export function getDemoBackups(set: DemoSet): BackupsView {
  const view = fixturesApi.backups(set);
  return {
    ...view,
    items: view.items.map((b) => withCloud(set, b)),
    jobs: [...clouds[set].jobs, ...view.jobs],
  };
}

export function getDemoFindings(set: DemoSet): Finding[] {
  return splitDemoFindings(set).active;
}

export function getDemoCollectors(set: DemoSet): CollectorStatus[] {
  return fixturesApi.collectors(set);
}

const demoProbeAt: Partial<Record<DemoSet, string>> = {};

export function getDemoNetwork(set: DemoSet): NetworkView {
  const base = fixturesNetwork.network(set);
  const lastRunAt = demoProbeAt[set] ?? base.probe?.lastRunAt;
  return {
    ...base,
    probe: { lastRunAt, running: false },
    forwards: base.forwards.map((f) =>
      f.probe && demoProbeAt[set] ? { ...f, probe: { ...f.probe, at: demoProbeAt[set] } } : f,
    ),
  };
}

export function runDemoProbe(set: DemoSet): { started: boolean } {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  demoProbeAt[set] = `${hh}:${mm}`;
  return { started: true };
}

export function getDemoLogs(set: DemoSet, query: LogsQuery = {}): LogsView {
  const normalizedHost = query.host === 'router' ? 'gateway' : query.host;
  const view = fixturesNetwork.logs(set, { ...query, host: normalizedHost });
  const before = query.before;
  if (!before) return view;
  const idx = view.lines.findIndex((l) => l.time === before);
  const sliced = idx >= 0 ? view.lines.slice(idx + 1) : view.lines.filter((l) => l.time < before);
  const limit = Math.min(query.limit ?? 200, 500);
  return {
    lines: sliced.slice(0, limit),
    histogram: view.histogram,
    more: sliced.length > limit,
  };
}
