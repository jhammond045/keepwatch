/**
 * Host usage: CPU, memory, load, uptime and file system usage. On Linux it reads a fixed list of `/proc` files (no
 * command) and runs `df` for local disk file systems only. CPU is the busy share between two `/proc/stat` samples, so
 * the reader keeps the last sample between reports.
 */
import { readFile } from 'node:fs/promises';
import type { Filesystem, HostMetrics } from './report';
import type { Run } from './run';

export type ReadFile = (path: string) => Promise<string | undefined>;
/** Metrics for one report, or why there are none. Keeps its own state between calls. */
export type MetricsReader = () => Promise<HostMetrics | string>;

/** The only files the agent reads. */
export const procFiles = ['/proc/stat', '/proc/meminfo', '/proc/loadavg', '/proc/uptime', '/proc/self/mounts'];
const maxFileBytes = 1024 * 1024;

/** Reads one of `procFiles` (anything else is refused), capped at 1 MB. */
export const readProc: ReadFile = async (path) => {
  if (!procFiles.includes(path)) return;
  try {
    return (await readFile(path, 'utf8')).slice(0, maxFileBytes);
  } catch {
    return;
  }
};

const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
/** A non-negative decimal number, or undefined (`Number('')` would be 0). */
const decimal = (text: string | undefined) => (text && /^\d+(\.\d+)?$/.test(text) ? Number(text) : undefined);

/* ---------------------------------------------------------------- cpu */

export interface CpuTimes {
  busy: number;
  total: number;
  cpus: number;
}

/** `/proc/stat` → jiffies spent busy and in total across all CPUs (iowait counts as idle). */
export function parseCpuTimes(stat: string): CpuTimes | undefined {
  const fields = /^cpu\s+(.+)$/m.exec(stat)?.[1]?.trim().split(/\s+/).map(Number);
  if (!fields || fields.length < 4 || fields.some((n) => !Number.isFinite(n))) return;
  // user nice system idle iowait irq softirq steal (guest time is already in user).
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  return { busy: total - idle - iowait, total, cpus: stat.match(/^cpu\d+\s/gm)?.length ?? 0 };
}

export function cpuPct(previous: CpuTimes, next: CpuTimes) {
  const total = next.total - previous.total;
  const busy = next.busy - previous.busy;
  if (!(total > 0) || busy < 0) return;
  return round(Math.min(100, (busy / total) * 100));
}

/* -------------------------------------------------- memory, load, uptime */

/** `/proc/meminfo` → bytes in use: total minus MemAvailable (or free + buffers + cache on old kernels). */
export function parseMeminfo(text: string): HostMetrics['memory'] {
  const kb = (key: string) => {
    const value = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(text)?.[1];
    return value === undefined ? undefined : Number(value) * 1024;
  };
  const total = kb('MemTotal');
  const available = kb('MemAvailable') ?? (kb('MemFree') ?? 0) + (kb('Buffers') ?? 0) + (kb('Cached') ?? 0);
  if (!total) return;
  return { used: Math.max(0, total - Math.min(available, total)), total };
}

export function parseLoadavg(text: string): HostMetrics['load'] {
  const [one, five, fifteen] = text.trim().split(/\s+/).map(decimal);
  if (one === undefined || five === undefined || fifteen === undefined) return;
  return [round(one, 2), round(five, 2), round(fifteen, 2)];
}

export function parseUptime(text: string) {
  const seconds = decimal(text.trim().split(/\s+/)[0]);
  return seconds === undefined ? undefined : Math.floor(seconds);
}

/* -------------------------------------------------------- file systems */

/** Local disk file systems. tmpfs, overlay, squashfs, network and pseudo file systems are left out. */
export const localFsTypes = new Set([
  'ext2',
  'ext3',
  'ext4',
  'xfs',
  'btrfs',
  'zfs',
  'bcachefs',
  'f2fs',
  'jfs',
  'reiserfs',
  'vfat',
  'exfat',
  'ntfs',
  'ntfs3',
  'fuseblk',
]);
const maxFilesystems = 32;

/** `/proc/self/mounts` paths escape space, tab, newline and backslash as octal. */
const mountPath = (path: string) =>
  path.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** `/proc/self/mounts` → local disk mounts, one per device (the first mount of a device wins over bind mounts). */
export function parseMounts(text: string): { mount: string; type: string }[] {
  const devices = new Set<string>();
  const out: { mount: string; type: string }[] = [];
  for (const line of text.split('\n')) {
    const [device, rawMount, type] = line.split(' ');
    if (!device || !rawMount || !type || !localFsTypes.has(type) || devices.has(device)) continue;
    const mount = mountPath(rawMount);
    if (!mount.startsWith('/') || mount.length > 128 || /\p{Cc}/u.test(mount)) continue;
    devices.add(device);
    out.push({ mount, type });
    if (out.length >= maxFilesystems) break;
  }
  return out;
}

/** `df` on the given mounts only, so it never touches a network or hung mount. POSIX output, 1024-byte blocks. */
export const dfArgv = (mounts: string[]) => ['df', '-P', '-k', '--', ...mounts];

/** `df -P -k` lines → usage for the mounts asked for. */
export function parseDf(stdout: string, mounts: { mount: string; type: string }[]): Filesystem[] {
  const types = new Map(mounts.map((m) => [m.mount, m.type]));
  const seen = new Set<string>();
  const out: Filesystem[] = [];
  for (const line of stdout.split('\n')) {
    const match = /\s(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+|-)%\s+(\/.*)$/.exec(line);
    const mount = match?.[4];
    const type = mount === undefined ? undefined : types.get(mount);
    if (!match || mount === undefined || !type || seen.has(mount)) continue;
    const used = Number(match[2]) * 1024;
    const total = used + Number(match[3]) * 1024;
    if (!(total > 0)) continue;
    seen.add(mount);
    out.push({ mount, type, used, total });
  }
  return out;
}

/* ------------------------------------------------------------- reader */

/**
 * Linux metrics from `/proc` and `df`. The first call samples `/proc/stat` twice, `firstSampleMs` apart; later calls
 * compare with the sample from the call before.
 */
export function linuxMetrics(
  run: Run,
  read: ReadFile = readProc,
  sleep: (ms: number) => Promise<unknown> = Bun.sleep,
  firstSampleMs = 1000,
): MetricsReader {
  let previous: CpuTimes | undefined;
  const cpu = async () => {
    let before = previous;
    if (!before) {
      before = parseCpuTimes((await read('/proc/stat')) ?? '');
      await sleep(firstSampleMs);
    }
    const now = parseCpuTimes((await read('/proc/stat')) ?? '');
    previous = now;
    return { pct: before && now ? cpuPct(before, now) : undefined, cpus: now?.cpus || undefined };
  };
  const filesystems = async () => {
    const mounts = parseMounts((await read('/proc/self/mounts')) ?? '');
    if (!mounts.length) return;
    // df exits 1 when one mount can't be read; the others are still printed.
    const result = await run(dfArgv(mounts.map((m) => m.mount)));
    return result.ok ? parseDf(result.stdout, mounts) : undefined;
  };
  return async () => {
    const [processor, meminfo, loadavg, uptime, fs] = await Promise.all([
      cpu(),
      read('/proc/meminfo'),
      read('/proc/loadavg'),
      read('/proc/uptime'),
      filesystems(),
    ]);
    const metrics: HostMetrics = {
      cpuPct: processor.pct,
      cpus: processor.cpus,
      memory: meminfo ? parseMeminfo(meminfo) : undefined,
      load: loadavg ? parseLoadavg(loadavg) : undefined,
      uptimeSeconds: uptime ? parseUptime(uptime) : undefined,
      filesystems: fs?.length ? fs : undefined,
    };
    const found = Object.fromEntries(Object.entries(metrics).filter(([, value]) => value !== undefined));
    return Object.keys(found).length ? (found as HostMetrics) : 'unreadable /proc';
  };
}
