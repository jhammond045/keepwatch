/**
 * Runbooks: grow-disk, free-space. Owner: Builder I.
 *
 * Both run inside QEMU guests through the guest agent. Plans inspect the guest read-only (lsblk, findmnt, dry-run
 * sizes) and turn what they find into exact argv steps. Nothing here builds a shell string from params.
 */
import type { ActionPlan, HostDetail, PlanStep, Runbook } from '@keepwatch/shared';
import { z } from 'zod';
import { rollbackTo, snapshotName } from '../proxmox-writer';
import {
  type ActionContext,
  ActionError,
  type ExecStep,
  type GuestTarget,
  type PlannedRunbook,
  type RunbookImpl,
} from '../types';

/* --------------------------------------------------------------- shared guest helpers (also used by containers) */

export const GIB = 1024 ** 3;
type Params = Record<string, string | number | string[]>;
type DescribeCtx = Pick<ActionContext, 'hosts' | 'services' | 'target'>;

export function invalid(message: string): never {
  throw new ActionError(message, 400);
}

/** Refuse params the runbook doesn't know, so typos and extras never slip into a plan. */
export function onlyParams(params: Params, allowed: string[]) {
  const extra = Object.keys(params).filter((key) => !allowed.includes(key));
  if (extra.length) invalid(`Unknown parameter: ${extra.join(', ')}`);
}

const running = (host: HostDetail) => host.status !== 'down' && host.status !== 'unknown';

/** Running QEMU guests: the only hosts with a guest agent we can exec through. */
export function runningVms(ctx: DescribeCtx): HostDetail[] {
  return ctx.hosts().filter((host) => host.kind === 'vm' && running(host) && ctx.target(host.id)?.kind === 'qemu');
}

export function vmTarget(ctx: DescribeCtx, hostId: string): GuestTarget {
  const target = ctx.target(hostId);
  const host = ctx.hosts().find((h) => h.id === hostId);
  if (target?.kind !== 'qemu' || !host) throw new ActionError('Not a Proxmox VM', 404);
  if (!running(host)) invalid(`${target.name} is not running`);
  return target;
}

/** Human-readable argv for the plan preview (POSIX quoting, display only: we never run this string). Not redacted. */
export function show(argv: string[]) {
  return argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)).join(' ');
}

const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '');

/** Run argv in the guest, stream its output into the step log, and throw on a non-zero exit. */
export async function exec(
  ctx: ActionContext,
  target: GuestTarget,
  argv: string[],
  timeoutMs: number,
  /** The caller checks every line (an inventory): refuse output that was cut. */
  complete = false,
) {
  const out = await ctx.guest.run(target, argv, timeoutMs);
  if (complete && out.truncated) throw new Error(`${argv[0]} output too long to check`);
  for (const line of [...lines(out.stdout), ...lines(out.stderr)]) ctx.log(line);
  if (out.exitCode !== 0) {
    const last = lines(out.stderr).at(-1) ?? lines(out.stdout).at(-1) ?? '';
    throw new Error(`${argv[0]} exited ${out.exitCode}${last ? `: ${last}` : ''}`);
  }
  return out.stdout;
}

/** Read-only probe during planning: output or undefined, never throws for a failing command. */
export async function probe(ctx: ActionContext, target: GuestTarget, argv: string[]) {
  const out = await ctx.guest.run(target, argv, 20_000);
  return out.exitCode === 0 ? out.stdout : undefined;
}

export function guestStep(target: GuestTarget, label: string, argv: string[], timeoutMs: number): ExecStep {
  return {
    label,
    where: 'guest',
    command: show(argv),
    run: async (ctx) => {
      await exec(ctx, target, argv, timeoutMs);
    },
  };
}

export function planned(
  runbook: Runbook,
  hostId: string,
  params: Params,
  steps: ExecStep[],
  extra: Partial<Pick<ActionPlan, 'dryRun' | 'estimate' | 'blockers'>> = {},
): Omit<ActionPlan, 'id' | 'expiresAt'> {
  const blockers = extra.blockers?.length ? extra.blockers : undefined;
  return {
    runbookId: runbook.id,
    hostId,
    params,
    steps: steps.map(
      ({ label, where, command, irreversible }): PlanStep => ({
        label,
        where,
        command,
        ...(irreversible ? { irreversible } : {}),
      }),
    ),
    risk: runbook.risk,
    snapshot: runbook.snapshot,
    ...extra,
    blockers,
  };
}

export function blocked(runbook: Runbook, hostId: string, params: Params, blocker: string): PlannedRunbook {
  return { plan: planned(runbook, hostId, params, [], { blockers: [blocker] }), steps: [] };
}

export const AGENT_OFF = 'Guest agent off';

/* -------------------------------------------------------------------------------------------- grow-disk */

interface BlockDevice {
  name: string;
  path?: string | null;
  type: string;
  size: number | string;
  serial?: string | null;
  children?: BlockDevice[];
}

const blockDevice: z.ZodType<BlockDevice> = z.lazy(() =>
  z.object({
    name: z.string(),
    path: z.string().nullish(),
    type: z.string(),
    size: z.union([z.number(), z.string()]),
    serial: z.string().nullish(),
    children: z.array(blockDevice).optional(),
  }),
);
const lsblkJson = z.object({ blockdevices: z.array(blockDevice) });
const findmntJson = z.object({ filesystems: z.array(z.object({ source: z.string(), fstype: z.string() })).min(1) });

export const LSBLK = ['lsblk', '-J', '-b', '-o', 'NAME,PATH,TYPE,SIZE,SERIAL'];
export const FINDMNT = ['findmnt', '-J', '-o', 'SOURCE,FSTYPE', '/'];
export const BY_ID = ['find', '/dev/disk/by-id', '-maxdepth', '1', '-type', 'l', '-printf', '%f %l\\n'];
const DEVICE = /^\/dev\/[\w./-]+$/;

function json(text: string | undefined) {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function devicePath(device: BlockDevice) {
  return device.path ?? `/dev/${device.name}`;
}

/** The chain of block devices from a whole disk down to the one `/` is mounted from. */
function chainTo(devices: BlockDevice[], source: string): BlockDevice[] | undefined {
  for (const device of devices) {
    if (devicePath(device) === source || `/dev/mapper/${device.name}` === source) return [device];
    const rest = device.children && chainTo(device.children, source);
    if (rest) return [device, ...rest];
  }
  return undefined;
}

const DRIVE = /(?:^|[-_])drive-((?:scsi|virtio|sata|ide)\d{1,2})$/;

/**
 * The Proxmox disk key ("scsi0") for a guest disk, only from a verified identity: QEMU disks from Proxmox carry their
 * key in the serial (`drive-scsi0`) and in a `/dev/disk/by-id/*drive-scsi0` link. Never guessed from name or size.
 */
function proxmoxDisk(disk: BlockDevice, links: Map<string, string>) {
  const serial = DRIVE.exec(disk.serial ?? '')?.[1];
  if (serial) return serial;
  const keys = new Set(
    [...links].flatMap(([link, device]) => (device === disk.name ? (DRIVE.exec(link)?.[1] ?? []) : [])),
  );
  return keys.size === 1 ? [...keys][0] : undefined;
}

/** `find /dev/disk/by-id -printf '%f %l\n'` → link name → device name ("scsi-0QEMU_…_drive-scsi0" → "sda"). */
export function byIdLinks(text: string | undefined) {
  const links = new Map<string, string>();
  for (const line of lines(text ?? '')) {
    const [link, target, ...rest] = line.trim().split(' ');
    const device = target?.split('/').at(-1);
    if (link && device && !rest.length) links.set(link, device);
  }
  return links;
}

export interface DiskLayout {
  /** Proxmox disk key ("scsi0"), or undefined when the guest gives no verified identity for the disk. */
  disk?: string;
  /** The whole disk in the guest ("/dev/sda") and its serial, re-checked before anything changes. */
  device: string;
  serial: string | null;
  sizeBytes: number;
  /** Guest commands after the hypervisor resize, in order. */
  commands: { label: string; argv: string[] }[];
}

/** Read lsblk + findmnt (+ by-id links) and work out how to grow `/`, or undefined for layouts we don't handle. */
export function diskLayout(
  lsblkOut: string | undefined,
  findmntOut: string | undefined,
  byIdOut?: string,
): DiskLayout | undefined {
  const tree = lsblkJson.safeParse(json(lsblkOut));
  const mount = findmntJson.safeParse(json(findmntOut));
  if (!tree.success || !mount.success) return undefined;
  const root = mount.data.filesystems[0];
  if (!root || (root.fstype !== 'ext4' && root.fstype !== 'xfs') || !DEVICE.test(root.source)) return undefined;
  const chain = chainTo(tree.data.blockdevices, root.source);
  const [disk, part, lv] = chain ?? [];
  if (!chain || !disk || !part || disk.type !== 'disk' || part.type !== 'part') return undefined;
  if (chain.length > 3 || (lv && lv.type !== 'lvm')) return undefined;
  // growpart only helps when the partition is the last one on the disk.
  if (disk.children?.at(-1) !== part) return undefined;
  const key = proxmoxDisk(disk, byIdLinks(byIdOut));
  const number = part.name.startsWith(disk.name) ? /^p?(\d+)$/.exec(part.name.slice(disk.name.length))?.[1] : undefined;
  const sizeBytes = Number(disk.size);
  const diskPath = devicePath(disk);
  const partPath = devicePath(part);
  if (!number || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return undefined;
  if (![diskPath, partPath].every((path) => DEVICE.test(path))) return undefined;
  const fs =
    root.fstype === 'xfs'
      ? { label: 'Grow the filesystem', argv: ['xfs_growfs', '/'] }
      : { label: 'Grow the filesystem', argv: ['resize2fs', root.source] };
  const commands = [{ label: 'Grow the partition', argv: ['growpart', diskPath, number] }];
  if (lv)
    commands.push(
      { label: 'Resize the LVM volume', argv: ['pvresize', partPath] },
      { label: 'Extend the logical volume', argv: ['lvextend', '-l', '+100%FREE', root.source] },
    );
  commands.push(fs);
  return { disk: key, device: diskPath, serial: disk.serial ?? null, sizeBytes, commands };
}

const TASK_MS = 5 * 60_000;

async function task(ctx: ActionContext, target: GuestTarget, upid: string, what: string) {
  const done = await ctx.proxmox.waitTask(target.node, upid, TASK_MS);
  if (!done.ok) throw new Error(`${what} failed${done.exit ? `: ${done.exit}` : ''}`);
}

function snapshotStep(target: GuestTarget, name: string): ExecStep {
  return {
    label: 'Take a snapshot',
    where: 'hypervisor',
    command: `qm snapshot ${target.vmid} ${name}`,
    run: async (ctx) => {
      await task(ctx, target, await ctx.proxmox.snapshot(target, name, 'Keepwatch before grow-disk'), 'Snapshot');
    },
    // The rollback leaves the guest stopped: start it again only if Proxmox says it is running right now.
    undo: async (ctx) => rollbackTo(ctx.proxmox, target, name, await ctx.proxmox.isRunning(target)),
  };
}

/** Re-read lsblk at run time: the disk the plan grows must still be the same device, serial and size. */
function identityStep(target: GuestTarget, layout: DiskLayout): ExecStep {
  return {
    label: 'Check disk identity',
    where: 'guest',
    command: show(LSBLK),
    run: async (ctx) => {
      const tree = lsblkJson.safeParse(json(await exec(ctx, target, LSBLK, 20_000, true)));
      const now = tree.data?.blockdevices.find((device) => devicePath(device) === layout.device);
      // The by-id links matter only for a disk without a `drive-…` serial: re-resolve them, don't trust the plan.
      const links = DRIVE.test(now?.serial ?? '')
        ? new Map<string, string>()
        : byIdLinks(await exec(ctx, target, BY_ID, 20_000, true));
      if (
        !now ||
        (now.serial ?? null) !== layout.serial ||
        Number(now.size) !== layout.sizeBytes ||
        proxmoxDisk(now, links) !== layout.disk
      ) {
        throw new Error(`${layout.device} changed since the plan; nothing changed`);
      }
    },
  };
}

/** Whole GB from a number or digit string. */
function wholeNumber(params: Params, key: string) {
  const raw = params[key];
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value)) invalid(`Invalid ${key}`);
  return value;
}

const MAX_GB = 64 * 1024;

const growDiskInfo: Runbook = {
  id: 'grow-disk',
  name: 'Grow a disk',
  icon: 'disk',
  why: 'Inside the guest too',
  risk: 'low',
  targets: [],
  params: [{ key: 'size', label: 'New size', kind: 'size', unit: 'GB', required: true, max: MAX_GB }],
  snapshot: true,
};

export const growDisk: RunbookImpl = {
  id: 'grow-disk',
  describe(ctx) {
    const targets = runningVms(ctx).map((host) => host.id);
    return { ...growDiskInfo, targets, unavailable: targets.length ? undefined : 'No running VMs' };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['size']);
    const size = wholeNumber(params, 'size');
    if (size < 1 || size > MAX_GB) invalid(`New size must be 1–${MAX_GB} GB`);
    const target = vmTarget(ctx, hostId);
    const clean = { size };
    if (!(await ctx.guest.available(target))) return blocked(growDiskInfo, hostId, clean, AGENT_OFF);
    const layout = diskLayout(
      await probe(ctx, target, LSBLK),
      await probe(ctx, target, FINDMNT),
      await probe(ctx, target, BY_ID),
    );
    if (!layout) return blocked(growDiskInfo, hostId, clean, 'Disk layout not recognised');
    const disk = layout.disk;
    if (!disk) return blocked(growDiskInfo, hostId, clean, 'Disk identity unknown');
    const current = Math.round(layout.sizeBytes / GIB);
    if (size <= current) invalid(`New size must be over ${current} GB`);
    const name = snapshotName(ctx.now());
    const steps: ExecStep[] = [
      identityStep(target, layout),
      snapshotStep(target, name),
      {
        label: `Grow ${disk} to ${size} GB`,
        where: 'hypervisor',
        command: `qm resize ${target.vmid} ${disk} ${size}G`,
        run: (run) => run.proxmox.resizeDisk(target, disk, `${size}G`, layout.sizeBytes),
      },
      ...layout.commands.map((command) => guestStep(target, command.label, command.argv, TASK_MS)),
    ];
    return {
      plan: planned(growDiskInfo, hostId, clean, steps, { estimate: 120 }),
      steps,
      result: async () => `${current} → ${size} GB`,
    };
  },
};

/* ------------------------------------------------------------------------------------------- free-space */

/** Docker prints decimal units ("1.5GB", "12kB"); journalctl prints binary ones ("1.5G", "200M"). */
const SCALE: Record<string, number> = {
  '': 1,
  B: 1,
  K: 1024,
  M: 1024 ** 2,
  G: GIB,
  T: 1024 ** 4,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
};

export function parseSize(text: string | undefined): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKMGT]?B?)\b/.exec(text ?? '');
  const scale = match ? SCALE[(match[2] ?? '').toUpperCase()] : undefined;
  return match && scale ? Math.round(Number(match[1]) * scale) : undefined;
}

const dockerDf = z.object({ Type: z.string(), Reclaimable: z.string() });

/** `docker system df --format '{{json .}}'` → reclaimable bytes per type ("Images", "Build Cache"). */
export function dockerReclaimable(text: string | undefined) {
  const out: Record<string, number> = {};
  for (const line of lines(text ?? '')) {
    const row = dockerDf.safeParse(json(line));
    const bytes = row.success ? parseSize(row.data.Reclaimable) : undefined;
    if (row.success && bytes !== undefined) out[row.data.Type] = bytes;
  }
  return out;
}

/** "Archived and active journals take up 1.5G in the file system." → bytes. */
export function journalBytes(text: string | undefined) {
  return parseSize(/take up (\S+)/.exec(text ?? '')?.[1]);
}

/** `du -sb` / `df --output=avail` → first integer. */
export function firstInteger(text: string | undefined) {
  const match = /(?:^|\s)(\d+)(?:\s|$)/.exec(text ?? '');
  return match?.[1] ? Number(match[1]) : undefined;
}

/** Below this an item isn't worth a step. */
export const WORTH_BYTES = 50 * 1e6;

export const DRY = {
  docker: ['docker', 'system', 'df', '--format', '{{json .}}'],
  journal: ['journalctl', '--disk-usage'],
  apt: ['du', '-sb', '/var/cache/apt'],
  free: ['df', '-B1', '--output=avail', '/'],
};

export const CLEAN = {
  images: ['docker', 'image', 'prune', '-af', '--filter', 'until=168h'],
  builder: ['docker', 'builder', 'prune', '-af'],
  journal: ['journalctl', '--vacuum-time=14d'],
  apt: ['apt-get', 'clean'],
};

function formatBytes(bytes: number) {
  if (bytes >= GIB) return `${Math.round(bytes / GIB)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

const freeSpaceInfo: Runbook = {
  id: 'free-space',
  name: 'Free up space',
  icon: 'broom',
  why: 'Dry run first',
  risk: 'low',
  targets: [],
  params: [],
  snapshot: false,
};

export const freeSpace: RunbookImpl = {
  id: 'free-space',
  describe(ctx) {
    const targets = runningVms(ctx).map((host) => host.id);
    return { ...freeSpaceInfo, targets, unavailable: targets.length ? undefined : 'No running VMs' };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, []);
    const target = vmTarget(ctx, hostId);
    if (!(await ctx.guest.available(target))) return blocked(freeSpaceInfo, hostId, {}, AGENT_OFF);
    const docker = dockerReclaimable(await probe(ctx, target, DRY.docker));
    const items = [
      { label: 'Unused images', bytes: docker.Images, argv: CLEAN.images, step: 'Prune unused images' },
      { label: 'Build cache', bytes: docker['Build Cache'], argv: CLEAN.builder, step: 'Prune the build cache' },
      {
        label: 'Old journal logs',
        bytes: journalBytes(await probe(ctx, target, DRY.journal)),
        argv: CLEAN.journal,
        step: 'Vacuum journal to 14 days',
      },
      {
        label: 'Package cache',
        bytes: firstInteger(await probe(ctx, target, DRY.apt)),
        argv: CLEAN.apt,
        step: 'Clean the package cache',
      },
    ].filter((item): item is typeof item & { bytes: number } => item.bytes !== undefined && item.bytes >= WORTH_BYTES);
    if (!items.length) return blocked(freeSpaceInfo, hostId, {}, 'Nothing worth freeing');
    let before: number | undefined;
    const steps: ExecStep[] = [
      {
        label: 'Measure free space',
        where: 'guest',
        command: show(DRY.free),
        run: async (run) => {
          before = firstInteger(await exec(run, target, DRY.free, 20_000));
        },
      },
      ...items.map((item) => guestStep(target, item.step, item.argv, 10 * 60_000)),
    ];
    return {
      plan: planned(freeSpaceInfo, hostId, {}, steps, {
        estimate: 30 + items.length * 30,
        dryRun: items.map(({ label, bytes }) => ({ label, bytes })),
      }),
      steps,
      result: async (run) => {
        const after = firstInteger(await probe(run, target, DRY.free));
        return before === undefined || after === undefined
          ? undefined
          : `${formatBytes(Math.max(0, after - before))} freed`;
      },
    };
  },
};

export const diskRunbooks: RunbookImpl[] = [growDisk, freeSpace];
