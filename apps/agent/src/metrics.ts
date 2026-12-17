/**
 * Host usage: CPU, memory, load, uptime and file system usage. On Linux it reads a fixed list of `/proc` files (no
 * command) and runs `stat` and `df` on local disk file systems only; on macOS it runs `sysctl`, `vm_stat`, `mount` and
 * `df`, and reads CPU times from the kernel through `os.cpus()`. CPU is the busy share between two samples, so the
 * reader keeps the last sample between reports. These are the host's numbers, not a container's: on Linux `/proc`
 * still shows the whole host's CPU and memory inside a container (it is not cgroup-aware), so run the agent natively.
 */
import { open } from 'node:fs/promises';
import { cpus as osCpus } from 'node:os';
import type { Filesystem, HostMetrics } from './report';
import type { Run } from './run';

export type ReadFile = (path: string) => Promise<string | undefined>;
/** Metrics for one report, or why there are none. Keeps its own state between calls. */
export type MetricsReader = () => Promise<HostMetrics | string>;

/** The only files the agent reads. */
export const procFiles = ['/proc/stat', '/proc/meminfo', '/proc/loadavg', '/proc/uptime', '/proc/self/mounts'];
const maxFileBytes = 1024 * 1024;

/**
 * Reads at most `maxBytes` of a file and stops there (never reads the rest). When the cap is reached, the incomplete
 * last line is dropped, so a parser never sees half a line.
 */
export async function readCapped(path: string, maxBytes = maxFileBytes): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(maxBytes);
    let size = 0;
    while (size < maxBytes) {
      const { bytesRead } = await handle.read(buffer, size, maxBytes - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const end = size < maxBytes ? size : buffer.lastIndexOf(0x0a, size - 1) + 1;
    return buffer.subarray(0, end).toString('utf8');
  } catch {
    return;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Reads one of `procFiles` (anything else is refused), capped at 1 MB. */
export const readProc: ReadFile = async (path) => (procFiles.includes(path) ? readCapped(path) : undefined);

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

/** A local disk mount from `/proc/self/mounts`. */
export interface MountEntry {
  device: string;
  mount: string;
  type: string;
}
/** At most this many mounts are inspected, so `stat` and `df` argv stay small. */
const maxCandidates = 128;

/** `/proc/self/mounts` → local disk mounts with safe paths, in order, each mount point once. */
export function parseMounts(text: string): MountEntry[] {
  const mounts = new Set<string>();
  const out: MountEntry[] = [];
  for (const line of text.split('\n')) {
    const [device, rawMount, type] = line.split(' ');
    if (!device || !rawMount || !type || !localFsTypes.has(type)) continue;
    const mount = mountPath(rawMount);
    if (!mount.startsWith('/') || mount.length > 128 || /\p{Cc}/u.test(mount) || mounts.has(mount)) continue;
    mounts.add(mount);
    out.push({ device, mount, type });
    if (out.length >= maxCandidates) break;
  }
  return out;
}

/**
 * `stat` on the mount points, to tell directories from file bind mounts. It runs as a command, under the runner's
 * deadline, so a stalled FUSE or NFS mount can only time it out: it never blocks the agent or one of its threads.
 */
export const statArgv = (mounts: string[]) => ['stat', '-c', '%F %n', '--', ...mounts];

/** `stat -c '%F %n'` lines → the paths that are directories. Mount paths never hold a newline (see `parseMounts`). */
export function parseStat(stdout: string): Set<string> {
  const out = new Set<string>();
  for (const line of stdout.split('\n')) if (line.startsWith('directory /')) out.add(line.slice('directory '.length));
  return out;
}

/**
 * Directories only, one mount per device (the first mount of a device wins over bind mounts). File bind mounts are
 * left out, so in a container the host disk behind `/etc/hosts` doesn't pose as a file system.
 */
export function pickFilesystems(entries: MountEntry[], directories: Set<string>): { mount: string; type: string }[] {
  const devices = new Set<string>();
  const out: { mount: string; type: string }[] = [];
  for (const { device, mount, type } of entries) {
    if (devices.has(device) || !directories.has(mount)) continue;
    devices.add(device);
    out.push({ mount, type });
    if (out.length >= maxFilesystems) break;
  }
  return out;
}

/** `df` on the given mounts only, so it never touches a network or hung mount. POSIX output, 1024-byte blocks. */
export const dfArgv = (mounts: string[]) => ['df', '-P', '-k', '--', ...mounts];

/**
 * `df -P -k` lines → usage for the mounts asked for. Linux and macOS print the same columns. A full file system can
 * show negative available space (root's reserve in use) and a capacity over 100%: available counts as 0, so it shows
 * as full. A row whose byte counts don't fit the report (over 2^53) is left out.
 */
export function parseDf(stdout: string, mounts: { mount: string; type: string }[]): Filesystem[] {
  const types = new Map(mounts.map((m) => [m.mount, m.type]));
  const seen = new Set<string>();
  const out: Filesystem[] = [];
  for (const line of stdout.split('\n')) {
    const match = /\s(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(?:-?\d+|-)%\s+(\/.*)$/.exec(line);
    const mount = match?.[4];
    const type = mount === undefined ? undefined : types.get(mount);
    if (!match || mount === undefined || !type || seen.has(mount)) continue;
    const size = Math.max(0, Number(match[1])) * 1024;
    const available = Math.max(0, Number(match[3])) * 1024;
    // APFS volumes share their container's space: the container's use is its size minus what is still available.
    const used = type === 'apfs' ? Math.max(0, size - available) : Math.max(0, Number(match[2])) * 1024;
    const total = type === 'apfs' ? size : used + available;
    if (!(total > 0) || !byteCount(total) || !byteCount(used)) continue;
    seen.add(mount);
    out.push({ mount, type, used, total });
  }
  return out;
}

/* --------------------------------------------------------- wire bounds */

/** The server's bounds (`agentReport` in apps/server/src/collectors/agent.ts): one bad value must not fail a report. */
const byteCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const maxCpus = 4096;
const maxLoad = 1_000_000;

/** Drops each measurement outside the server's bounds and keeps the rest. Undefined when nothing is left. */
export function boundMetrics(m: HostMetrics): HostMetrics | undefined {
  const bytes = (u: { used: number; total: number } | undefined) =>
    u && byteCount(u.used) && byteCount(u.total) ? u : undefined;
  const filesystems = m.filesystems
    ?.filter((fs) => fs.mount.length <= 128 && fs.type.length <= 32 && bytes(fs))
    .slice(0, maxFilesystems);
  const bounded: HostMetrics = {
    cpuPct: m.cpuPct !== undefined && m.cpuPct >= 0 && m.cpuPct <= 100 ? m.cpuPct : undefined,
    cpus: m.cpus !== undefined && Number.isInteger(m.cpus) && m.cpus >= 1 && m.cpus <= maxCpus ? m.cpus : undefined,
    memory: bytes(m.memory),
    load: m.load?.every((n) => Number.isFinite(n) && n >= 0 && n <= maxLoad) ? m.load : undefined,
    uptimeSeconds: m.uptimeSeconds !== undefined && byteCount(m.uptimeSeconds) ? m.uptimeSeconds : undefined,
    filesystems: filesystems?.length ? filesystems : undefined,
  };
  const found = Object.fromEntries(Object.entries(bounded).filter(([, value]) => value !== undefined));
  return Object.keys(found).length ? (found as HostMetrics) : undefined;
}

/* ------------------------------------------------------------- macOS */

export const sysctlArgv = ['sysctl', 'hw.ncpu', 'hw.memsize', 'vm.loadavg', 'kern.boottime'];
export const vmStatArgv = ['vm_stat'];
export const mountArgv = ['mount'];

/** `sysctl hw.ncpu hw.memsize vm.loadavg kern.boottime` → CPU count, memory size, load and uptime. */
export function parseSysctl(stdout: string, nowMs: number) {
  const value = (key: string) => new RegExp(`^${key.replace('.', '\\.')}: (.+)$`, 'm').exec(stdout)?.[1]?.trim();
  const cpus = decimal(value('hw.ncpu'));
  const total = decimal(value('hw.memsize'));
  const load = parseLoadavg(value('vm.loadavg')?.replace(/[{}]/g, '') ?? '');
  const boot = decimal(/sec = (\d+)/.exec(value('kern.boottime') ?? '')?.[1]);
  const uptimeSeconds = boot === undefined ? undefined : Math.floor(nowMs / 1000 - boot);
  return {
    cpus: cpus || undefined,
    total: total || undefined,
    load,
    uptimeSeconds: uptimeSeconds !== undefined && uptimeSeconds >= 0 ? uptimeSeconds : undefined,
  };
}

/**
 * `vm_stat` → bytes in use, as Activity Monitor counts it: app memory (anonymous minus purgeable), wired, and what
 * the compressor occupies. File cache is free to reclaim, so it isn't counted.
 */
export function parseVmStat(stdout: string) {
  const pageSize = decimal(/page size of (\d+) bytes/.exec(stdout)?.[1]);
  const pages = (name: string) => decimal(new RegExp(`^${name}:\\s+(\\d+)\\.$`, 'm').exec(stdout)?.[1]);
  const anonymous = pages('Anonymous pages');
  const wired = pages('Pages wired down');
  if (!pageSize || anonymous === undefined || wired === undefined) return;
  const app = Math.max(0, anonymous - (pages('Pages purgeable') ?? 0));
  return (app + wired + (pages('Pages occupied by compressor') ?? 0)) * pageSize;
}

const darwinFsTypes = new Set(['apfs', 'hfs', 'msdos', 'exfat', 'ntfs']);

/**
 * `mount` → local disk mounts the user can see: `/` and external disks. System volumes (`nobrowse`) share the startup
 * disk's container, so they are left out, as is any later APFS volume of a container already listed (its volumes
 * share one pool of space). Other partitions are separate file systems, even on one disk, so each one is kept.
 */
export function parseDarwinMounts(stdout: string): { mount: string; type: string }[] {
  const containers = new Set<string>();
  const out: { mount: string; type: string }[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^(\S+) on (\/.*) \(([^,)]+)((?:, [^,)]+)*)\)$/.exec(line);
    if (!match) continue;
    const [, device = '', mount = '', type = '', flags = ''] = match;
    const options = flags.split(', ').map((flag) => flag.trim());
    if (!darwinFsTypes.has(type) || !options.includes('local') || options.includes('nobrowse')) continue;
    if (mount.length > 128 || /\p{Cc}/u.test(mount)) continue;
    const container = (type === 'apfs' && /^\/dev\/(disk\d+)s\d/.exec(device)?.[1]) || device;
    if (containers.has(container)) continue;
    containers.add(container);
    out.push({ mount, type });
    if (out.length >= maxFilesystems) break;
  }
  return out;
}

/** Busy and total CPU time across all cores, from `os.cpus()` (the kernel's per-core counters on macOS). */
export function cpuTimesFromOs(
  list: { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[],
) {
  if (!list.length) return;
  let busy = 0;
  let total = 0;
  for (const { times } of list) {
    const used = times.user + times.nice + times.sys + times.irq;
    busy += used;
    total += used + times.idle;
  }
  return total > 0 ? { busy, total, cpus: list.length } : undefined;
}

/* ------------------------------------------------------------- readers */

type Sleep = (ms: number) => Promise<unknown>;

/** CPU % between this call and the last; the first call takes two samples `firstSampleMs` apart. */
function cpuMeter(sample: () => Promise<CpuTimes | undefined>, sleep: Sleep, firstSampleMs: number) {
  let previous: CpuTimes | undefined;
  return async () => {
    let before = previous;
    if (!before) {
      before = await sample();
      await sleep(firstSampleMs);
    }
    const now = await sample();
    previous = now;
    return { pct: before && now ? cpuPct(before, now) : undefined, cpus: now?.cpus || undefined };
  };
}

async function usage(run: Run, mounts: { mount: string; type: string }[]) {
  if (!mounts.length) return;
  // df exits 1 when one mount can't be read; the others are still printed.
  const result = await run(dfArgv(mounts.map((m) => m.mount)));
  const filesystems = result.ok ? parseDf(result.stdout, mounts) : [];
  return filesystems.length ? filesystems : undefined;
}

/** Drops empty fields and values outside the server's bounds; nothing at all becomes the reason. */
const found = (metrics: HostMetrics, reason: string): HostMetrics | string => boundMetrics(metrics) ?? reason;

/**
 * Linux metrics from `/proc`, `stat` and `df`. The first call samples `/proc/stat` twice, `firstSampleMs` apart; later calls
 * compare with the sample from the call before.
 */
export function linuxMetrics(
  run: Run,
  read: ReadFile = readProc,
  sleep: Sleep = Bun.sleep,
  firstSampleMs = 1000,
): MetricsReader {
  const cpu = cpuMeter(async () => parseCpuTimes((await read('/proc/stat')) ?? ''), sleep, firstSampleMs);
  const localFilesystems = async () => {
    const entries = parseMounts((await read('/proc/self/mounts')) ?? '');
    if (!entries.length) return;
    // stat exits 1 when one path can't be read; the others are still printed. A timeout leaves file systems out.
    const stat = await run(statArgv(entries.map((m) => m.mount)));
    return usage(run, stat.ok ? pickFilesystems(entries, parseStat(stat.stdout)) : []);
  };
  return async () => {
    const [processor, meminfo, loadavg, uptime, filesystems] = await Promise.all([
      cpu(),
      read('/proc/meminfo'),
      read('/proc/loadavg'),
      read('/proc/uptime'),
      localFilesystems(),
    ]);
    return found(
      {
        cpuPct: processor.pct,
        cpus: processor.cpus,
        memory: meminfo ? parseMeminfo(meminfo) : undefined,
        load: loadavg ? parseLoadavg(loadavg) : undefined,
        uptimeSeconds: uptime ? parseUptime(uptime) : undefined,
        filesystems,
      },
      'unreadable /proc',
    );
  };
}

/** macOS metrics from `os.cpus()`, `sysctl`, `vm_stat`, `mount` and `df`. */
export function darwinMetrics(
  run: Run,
  cpus: () => Parameters<typeof cpuTimesFromOs>[0] = osCpus,
  sleep: Sleep = Bun.sleep,
  now: () => number = Date.now,
  firstSampleMs = 1000,
): MetricsReader {
  const cpu = cpuMeter(async () => cpuTimesFromOs(cpus()), sleep, firstSampleMs);
  const stdout = async (argv: string[]) => {
    const result = await run(argv);
    return result.ok && result.code === 0 ? result.stdout : '';
  };
  return async () => {
    const [processor, sysctl, vmStat, filesystems] = await Promise.all([
      cpu(),
      stdout(sysctlArgv),
      stdout(vmStatArgv),
      stdout(mountArgv).then((mounts) => usage(run, parseDarwinMounts(mounts))),
    ]);
    const system = parseSysctl(sysctl, now());
    const used = parseVmStat(vmStat);
    return found(
      {
        cpuPct: processor.pct,
        cpus: system.cpus ?? processor.cpus,
        memory:
          system.total && used !== undefined ? { used: Math.min(used, system.total), total: system.total } : undefined,
        load: system.load,
        uptimeSeconds: system.uptimeSeconds,
        filesystems,
      },
      'sysctl and vm_stat unreadable',
    );
  };
}

/** The metrics reader for this platform. */
export const metricsFor = (platform: 'linux' | 'darwin', run: Run) =>
  platform === 'darwin' ? darwinMetrics(run) : linuxMetrics(run);
