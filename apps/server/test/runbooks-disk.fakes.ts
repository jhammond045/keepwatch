/** Fakes for runbook tests: invented hosts, a recording ProxmoxWriter and a scripted GuestExec. Never real devices. */
import type { HostDetail, ServiceSummary } from '@keepwatch/shared';
import type {
  ActionContext,
  ExecStep,
  GuestTarget,
  ProxmoxWriter,
  SshDestination,
  SshTarget,
} from '../src/actions/types';

export type Reply = { exitCode?: number; stdout?: string; stderr?: string; truncated?: boolean };

export function host(vmid: number, overrides: Partial<HostDetail> = {}): HostDetail {
  return {
    id: `pve:qemu:${vmid}`,
    name: `guest-${vmid}`,
    kind: 'vm',
    status: 'ok',
    parentId: 'pve:node:alpha',
    vmid,
    ...overrides,
  };
}

export function service(hostId: string, name: string): ServiceSummary {
  return { id: `beszel:${hostId}:${name}`, hostId, name, state: 'running', ports: [], source: 'beszel' };
}

export interface Fake {
  ctx: ActionContext;
  /** Every Proxmox write, as "method arg…". */
  writes: string[];
  /** Every guest command, as "<vmid>: argv joined by spaces"; SSH commands as "<hostId>: argv". */
  execs: string[];
  logs: string[];
  /** Scripted replies by exact argv (joined by spaces); a function sees how often it was called. */
  replies: Map<string, Reply | ((count: number) => Reply)>;
  agentOff: Set<number>;
  /** Guests Proxmox reports as stopped right now (whatever the collector says). */
  stopped: Set<number>;
  failTasks: Set<string>;
  abort: AbortController;
}

/** Where test SSH hosts resolve (TEST-NET-1, never contacted), and the key files config pins for them. */
export const DEST: SshDestination = {
  hostname: '192.0.2.10',
  port: 22,
  user: 'keepwatch',
  keys: [`SHA256:${'A'.repeat(43)}`],
};
export const resolved = async (): Promise<SshDestination> => DEST;
export const SSH_FILES = { identityFile: '/srv/kw/id_ed25519', knownHostsFile: '/srv/kw/known_hosts' };

export function fake(
  hosts: HostDetail[],
  services: ServiceSummary[] = [],
  /** `actions.ssh` hosts. */
  ssh: { targets?: SshTarget[] } = {},
): Fake {
  const writes: string[] = [];
  const execs: string[] = [];
  const logs: string[] = [];
  const replies = new Map<string, Reply | ((count: number) => Reply)>();
  const counts = new Map<string, number>();
  const agentOff = new Set<number>();
  const stopped = new Set<number>();
  const failTasks = new Set<string>();
  const abort = new AbortController();
  const upid = (what: string, target: GuestTarget) => {
    writes.push(`${what} ${target.vmid}`);
    return `UPID:${what}:${target.vmid}`;
  };
  const proxmox: ProxmoxWriter = {
    isRunning: async (t) => !stopped.has(t.vmid),
    start: async (t) => upid('start', t),
    shutdown: async (t) => upid('shutdown', t),
    stop: async (t) => upid('stop', t),
    snapshot: async (t, name, description) => upid(`snapshot ${name} "${description}"`, t),
    rollback: async (t, name) => upid(`rollback ${name}`, t),
    deleteSnapshot: async (t, name) => upid(`delete ${name}`, t),
    resizeDisk: async (t, disk, size, expectBytes) => {
      writes.push(`resize ${t.vmid} ${disk} ${size} expect ${expectBytes}`);
    },
    setConfig: async (t, changes) => {
      writes.push(`config ${t.vmid} ${JSON.stringify(changes)}`);
    },
    waitTask: async (_node, id) => (failTasks.has(id) ? { ok: false, exit: 'task error' } : { ok: true, exit: 'OK' }),
  };
  const ctx: ActionContext = {
    proxmox,
    guest: {
      available: async (t) => !agentOff.has(t.vmid),
      run: async (t, argv) => {
        const key = argv.join(' ');
        execs.push(`${t.vmid}: ${key}`);
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const reply = replies.get(key);
        const out = typeof reply === 'function' ? reply(count) : reply;
        return {
          exitCode: out?.exitCode ?? (out ? 0 : 127),
          stdout: out?.stdout ?? '',
          stderr: out?.stderr ?? '',
          truncated: out?.truncated,
        };
      },
    },
    ssh: {
      resolve: resolved,
      run: async (t, argv) => {
        const key = argv.join(' ');
        execs.push(`${t.hostId}: ${key}`);
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const reply = replies.get(key);
        const out = typeof reply === 'function' ? reply(count) : reply;
        return {
          exitCode: out?.exitCode ?? (out ? 0 : 127),
          stdout: out?.stdout ?? '',
          stderr: out?.stderr ?? '',
          truncated: out?.truncated,
        };
      },
    },
    sshTarget: (hostId) => ssh.targets?.find((t) => t.hostId === hostId),
    hosts: () => hosts,
    services: () => services,
    target: (hostId) => {
      const match = /^pve:(qemu|lxc):(\d+)$/.exec(hostId);
      const found = hosts.find((h) => h.id === hostId);
      if (!match || !found) return undefined;
      return {
        node: 'alpha',
        kind: match[1] === 'lxc' ? 'lxc' : 'qemu',
        vmid: Number(match[2]),
        hostId,
        name: found.name,
      };
    },
    now: () => new Date('2026-11-02T09:05:00Z'),
    signal: abort.signal,
    log: (line) => logs.push(line),
  };
  return { ctx, writes, execs, logs, replies, agentOff, stopped, failTasks, abort };
}

/** Run steps the way the engine will: in order, undo finished steps in reverse when one fails. */
export async function runSteps(ctx: ActionContext, steps: ExecStep[]) {
  const done: ExecStep[] = [];
  for (const step of steps) {
    try {
      await step.run(ctx);
      done.push(step);
    } catch (error) {
      for (const finished of done.reverse()) await finished.undo?.(ctx);
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: true as const };
}
