/**
 * Actions (phase 3): the seams every runbook and the engine share. Lead-owned; builders implement against it.
 *
 * Safety model (see packages/shared/src/actions.ts): a runbook first builds a plan and changes nothing; the plan runs
 * only after the owner approves it (their own click) or decides an Approval (assistant/schedule requests). Nothing
 * runs unless config `actions.enabled` is true. ProxmoxWriter has no generic request method on purpose.
 */
import {
  type ActionPlan,
  type HostDetail,
  type PlanStep,
  RUNBOOK_IDS,
  type Runbook,
  type RunbookId,
  type ServiceSummary,
} from '@keepwatch/shared';
import { z } from 'zod';

/** The one runtime check of a runbook id, shared by the HTTP API and MCP. */
export const runbookIdSchema = z.enum(RUNBOOK_IDS);

/** A refusal the API returns as-is (message + status). Lives here so runbooks don't import the engine. */
export class ActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 501 = 400,
  ) {
    super(message);
  }
}

/**
 * A command outlived its deadline, or the connection to it was lost: we can't tell what state the target is in. The
 * engine skips undo and keeps the host locked until `settled` resolves (the command must have exited by then). If the
 * step has `reconcile`, the host stays locked after that until read-only probes prove it settled, or the owner
 * releases it.
 */
export class UnknownStateError extends Error {
  constructor(
    readonly settled: Promise<void>,
    message = 'State unknown: check the guest',
  ) {
    super(message);
  }
}

export interface GuestTarget {
  node: string;
  kind: 'qemu' | 'lxc';
  vmid: number;
  hostId: string;
  name: string;
}

/**
 * The only Proxmox writes Keepwatch can make (plus `isRunning`, a read). Owner: Builder G (actions/proxmox-writer.ts).
 * Writes return a task UPID.
 */
export interface ProxmoxWriter {
  /** Live power state from Proxmox (`status/current`), read right before a rollback decides whether to restart. */
  isRunning(target: GuestTarget): Promise<boolean>;
  start(target: GuestTarget): Promise<string>;
  shutdown(target: GuestTarget, timeoutSeconds: number): Promise<string>;
  stop(target: GuestTarget): Promise<string>;
  snapshot(target: GuestTarget, name: string, description: string): Promise<string>;
  rollback(target: GuestTarget, name: string): Promise<string>;
  deleteSnapshot(target: GuestTarget, name: string): Promise<string>;
  /**
   * `size` like "+250G" or "1000G"; grows only, never shrinks. Refuses unless the disk is `expectBytes` now (the size
   * the guest saw when planning), so a wrong guess about which disk is which can't grow another one.
   */
  resizeDisk(target: GuestTarget, disk: string, size: string, expectBytes: number): Promise<void>;
  /** Hardware/config keys only (memory, cores…), never network or storage moves. */
  setConfig(target: GuestTarget, changes: Record<string, string | number>): Promise<void>;
  waitTask(node: string, upid: string, timeoutMs: number): Promise<{ ok: boolean; exit?: string }>;
}

/** Runs a command inside a guest (QEMU guest agent `agent/exec`, or `pct exec` equivalent for LXC). Owner: Builder G. */
export interface GuestExec {
  available(target: GuestTarget): Promise<boolean>;
  /** `truncated`: the output was longer than the cap (or the agent cut it), so it is only the tail. */
  run(
    target: GuestTarget,
    argv: string[],
    timeoutMs: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; truncated?: boolean }>;
}

/** A plain Linux host from `actions.ssh.hosts`: the only hosts HostExec can reach. */
export interface SshTarget {
  hostId: string;
  name: string;
  /** `user@host` or an ssh_config alias. */
  ssh: string;
  /** Root commands run as `sudo -n <argv>`. */
  sudo: boolean;
  /** System units it may restart. */
  units: string[];
  /** `systemctl --user` units it may restart: `unit` (`unitUser`'s, else the SSH user's) or `user/<user>/<unit>`. */
  userUnits: string[];
  /** Whose user units: undefined for the SSH user's own, else reached as root with `--machine=<user>@`. */
  unitUser?: string;
  docker: boolean;
  /** Absolute paths: the only key ssh offers (`IdentitiesOnly=yes`), and the only known_hosts file it reads. */
  identityFile: string;
  knownHostsFile: string;
  /** Where the plan resolved `ssh` to. Every command checks it still resolves there, and connects only there. */
  bound?: SshDestination;
}

/** An SSH destination as `ssh -G` resolves it, and the host key fingerprints known_hosts holds for it. */
export interface SshDestination {
  hostname: string;
  port: number;
  user: string;
  /** HostKeyAlias, when the alias resolves to a different name for known_hosts lookups. */
  alias?: string;
  /** `SHA256:…` fingerprints, sorted. Never empty: a host without a known key is refused. */
  keys: string[];
}

/** Runs argv on a plain Linux host over SSH (actions/ssh-exec.ts). Never a shell string. */
export interface HostExec {
  /** Where `target.ssh` resolves now (local only: ssh's config and known_hosts, no connection). */
  resolve(target: SshTarget): Promise<SshDestination>;
  /** `truncated`: the output was longer than the cap, so it is only the tail. */
  run(
    target: SshTarget,
    argv: string[],
    timeoutMs: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; truncated?: boolean }>;
}

export interface ActionContext {
  proxmox: ProxmoxWriter;
  guest: GuestExec;
  /**
   * Commands on `actions.ssh` hosts. Only approved steps get the full executor; planning and reconciliation get one
   * that refuses anything but read-only probes (ssh-exec.ts `readOnlyExec`).
   */
  ssh: HostExec;
  hosts(): HostDetail[];
  services(): ServiceSummary[];
  /** Map a Keepwatch host id to a Proxmox guest (undefined for non-guests). */
  target(hostId: string): GuestTarget | undefined;
  /** Map a Keepwatch host id to a configured SSH host (undefined when it isn't in `actions.ssh.hosts`). */
  sshTarget(hostId: string): SshTarget | undefined;
  now(): Date;
  signal: AbortSignal;
  /** Append a line to the running step's output. */
  log(line: string): void;
}

/** What `describe` may read: no executors. */
export type DescribeContext = Pick<ActionContext, 'hosts' | 'services' | 'target' | 'sshTarget'>;

/** What read-only probes found after a step ended in an unknown state. */
export interface Reconciled {
  /** True only when the probes prove nothing from the step is still in progress. */
  settled: boolean;
  /** ≤ 6 words for the run result ("nginx.service is active"). */
  note: string;
}

export interface ExecStep {
  /** ≤ 6 words. */
  label: string;
  where: PlanStep['where'];
  /** Shown in the preview. Never contains secrets. */
  command?: string;
  run(ctx: ActionContext): Promise<void>;
  /** Undo this step if a later one fails (e.g. roll back to the snapshot). */
  undo?(ctx: ActionContext): Promise<void>;
  /**
   * `change` alters the target, `check` only reads it. Lets the run result tell a failed check after a change, a
   * partial change and a cancel after a change apart. Unset: the plain "Failed at step N".
   */
  effect?: 'change' | 'check';
  /** Nothing can undo it: the plan warns before approval. */
  irreversible?: boolean;
  /**
   * After this step ended in an unknown state (timeout, lost connection): read-only probes, run once the command must
   * have exited, that decide whether the host has settled. Gets a context whose executors refuse every change.
   */
  reconcile?(ctx: ActionContext): Promise<Reconciled>;
}

export interface PlannedRunbook {
  plan: Omit<ActionPlan, 'id' | 'expiresAt'>;
  steps: ExecStep[];
  /** Extra hosts the run touches besides `plan.hostId` (run-command). The engine locks them all. */
  hosts?: string[];
  /** ≤ 6 words for the finished run ("750 → 1000 GB"). */
  result?: (ctx: ActionContext) => Promise<string | undefined>;
}

export interface RunbookImpl {
  id: RunbookId;
  /** Static description + which hosts it can run on now (and why not, via `unavailable`). */
  describe(ctx: DescribeContext): Runbook;
  /** Build a plan and its steps. Read-only: may inspect (incl. dry runs via GuestExec), must not change anything. */
  plan(ctx: ActionContext, hostId: string, params: Record<string, string | number | string[]>): Promise<PlannedRunbook>;
}
