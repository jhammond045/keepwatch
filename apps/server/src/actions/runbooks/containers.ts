/**
 * Runbooks: update-containers, restart-container, run-command. Owner: Builder I.
 *
 * Docker runs inside QEMU guests through the guest agent. Names are validated against a strict pattern and against
 * what the guest reports, then passed as argv. The only shell string is run-command's own command, shown in the plan.
 */
import { isContainer, type Runbook } from '@keepwatch/shared';
import { z } from 'zod';
import { CONTAINER_FORMAT } from '../ssh-exec';
import type { ActionContext, ExecStep, GuestTarget, PlannedRunbook, Reconciled, RunbookImpl } from '../types';
import {
  AGENT_OFF,
  blocked,
  exec,
  guestStep,
  invalid,
  onlyParams,
  planned,
  probe,
  runningVms,
  show,
  vmTarget,
} from './disk';
import { hostCheck, hostProbe, hostStep, hostTarget, root, sshHosts } from './hosts';

type Params = Record<string, string | number | string[]>;
type DescribeCtx = Pick<ActionContext, 'hosts' | 'services' | 'target'>;

export const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const PATH = /^\/[\w./-]+$/;
const IMAGE_ID = /^(?:sha256:)?[a-f0-9]{12,64}$/;
const REF = /^[\w./:@-]+$/;
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;

/** How long to wait before checking containers are still up. Tests shorten it. */
export const waits = { restartMs: 5_000, healthMs: 30_000 };

function name(params: Params, key: string) {
  const value = params[key];
  if (typeof value !== 'string' || value.length > 128 || !NAME.test(value)) invalid(`Invalid ${key}`);
  return value;
}

/** A bounded wait that stops early when the run is cancelled. */
function pause(ctx: ActionContext, ms: number) {
  return new Promise<void>((resolve, reject) => {
    if (ctx.signal.aborted) return reject(new Error('Cancelled'));
    const done = () => {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', stop);
    };
    const stop = () => {
      done();
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    ctx.signal.addEventListener('abort', stop, { once: true });
  });
}

/** Compose prints a JSON array (older) or one object per line (newer). */
function jsonRows(text: string | undefined): unknown[] {
  const rows: unknown[] = [];
  for (const line of (text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      rows.push(...(Array.isArray(value) ? value : [value]));
    } catch {
      // Not JSON: skip.
    }
  }
  return rows;
}

/** Running VMs that report Docker containers. */
function dockerHosts(ctx: DescribeCtx) {
  const withContainers = new Set(
    ctx
      .services()
      .filter((service) => service.source === 'docker' || service.source === 'beszel')
      .map((service) => service.hostId),
  );
  return runningVms(ctx)
    .filter((host) => withContainers.has(host.id))
    .map((host) => host.id);
}

/* -------------------------------------------------------------------------------------- restart-container */

export const DOCKER_NAMES = ['docker', 'ps', '-a', '--format', '{{.Names}}'];

const restartInfo: Runbook = {
  id: 'restart-container',
  name: 'Restart a container',
  icon: 'box',
  why: 'Any host, one place',
  risk: 'low',
  targets: [],
  params: [{ key: 'container', label: 'Container', kind: 'container', required: true }],
  snapshot: false,
};

export { CONTAINER_FORMAT };

const FULL_CONTAINER_ID = /^[a-f0-9]{64}$/;

interface ContainerState {
  id: string;
  name: string;
  status: string;
  startedAt: string;
}

/** Docker's container states, and its RFC 3339 start time (`0001-01-01T00:00:00Z` when never started). */
const CONTAINER_STATUS = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);
const STARTED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTAINER_NAME = /^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * One `CONTAINER_FORMAT` line, or undefined unless every field has its documented shape: only checked values reach
 * the run's log and result.
 */
export function containerState(text: string | undefined): ContainerState | undefined {
  const rows = (text ?? '').split('\n').filter((line) => line.trim());
  const [id, slashName, status, startedAt, ...rest] = (rows.length === 1 ? (rows[0] ?? '') : '').trim().split(' ');
  if (
    !id ||
    !FULL_CONTAINER_ID.test(id) ||
    !slashName ||
    !CONTAINER_NAME.test(slashName) ||
    !status ||
    !CONTAINER_STATUS.has(status) ||
    !startedAt ||
    !STARTED_AT.test(startedAt) ||
    rest.length
  ) {
    return undefined;
  }
  return { id, name: slashName.slice(1), status, startedAt };
}

/**
 * Containers the agent (or the Docker or Beszel collector) reports on this host: the only ones the runbook may touch,
 * and the only ones the form offers. Sorted.
 */
function reportedContainers(ctx: Pick<ActionContext, 'services'>, hostId: string) {
  const names = ctx
    .services()
    .filter((service) => service.hostId === hostId && isContainer(service))
    .map((service) => service.name);
  return [...new Set(names)].sort();
}

/**
 * On an `actions.ssh` host with `docker: true`, as root through `sudo -n` when set. Only a container the agent
 * reports and that is running now: the plan records its full ID; the run checks, immediately before the restart, that
 * it is still that container and running, then restarts it by that ID. A container found stopped is refused: starting
 * one is a different decision. The check and the restart are separate SSH commands, so a container stopped by
 * something else in between is started by the restart; Keepwatch can't rule that race out.
 */
async function restartOverSsh(ctx: ActionContext, hostId: string, container: string): Promise<PlannedRunbook> {
  const target = hostTarget(ctx, hostId);
  const clean = { container };
  if (!reportedContainers(ctx, hostId).includes(container)) {
    return blocked(restartInfo, hostId, clean, 'Container not reported by the agent');
  }
  const inspect = (ref: string) =>
    root(target, ['docker', 'inspect', '--type', 'container', '--format', CONTAINER_FORMAT, '--', ref]);
  const found = containerState(await hostProbe(ctx, target, inspect(container)));
  if (!found || found.name !== container) return blocked(restartInfo, hostId, clean, 'Container not found');
  if (found.status !== 'running') return blocked(restartInfo, hostId, clean, 'Container is not running');
  const { id } = found;
  const byId = inspect(id);
  let startedAt = found.startedAt;
  /** Docker has finished the restart once the container is running with a newer start than before it. */
  const reconcile = async (run: ActionContext): Promise<Reconciled> => {
    const now = containerState(await hostProbe(run, target, byId));
    if (!now) return { settled: false, note: 'cannot read the container' };
    run.log(`${now.status} since ${now.startedAt}`);
    const settled = now.status === 'running' && now.startedAt !== startedAt;
    return { settled, note: settled ? `${container} is running` : `${container} is ${now.status}` };
  };
  const steps: ExecStep[] = [
    hostCheck(target, 'Check it is the same container', byId, (out) => {
      const now = out.exitCode === 0 ? containerState(out.stdout) : undefined;
      if (now?.id !== id || now.name !== container) throw new Error('Container changed since the plan');
      if (now.status !== 'running') throw new Error(`${container} is ${now.status}, not running`);
      startedAt = now.startedAt;
    }),
    hostStep(target, `Restart ${container}`, root(target, ['docker', 'restart', '--', id]), 2 * 60_000, reconcile),
    hostCheck(
      target,
      'Check it is running',
      byId,
      (out) => {
        if (out.exitCode !== 0 || containerState(out.stdout)?.status !== 'running') {
          throw new Error(`${container} is not running`);
        }
      },
      waits.restartMs,
    ),
  ];
  return {
    plan: planned(restartInfo, hostId, { container, id }, steps, {
      estimate: 20,
      dryRun: [{ label: `${container} · ${id.slice(0, 12)} · running` }],
    }),
    steps,
    result: async () => `Restarted ${container}`,
  };
}

export const restartContainer: RunbookImpl = {
  id: 'restart-container',
  describe(ctx) {
    const ssh = sshHosts(ctx, (target) => target.docker && reportedContainers(ctx, target.hostId).length > 0).map(
      (target) => target.hostId,
    );
    const targets = [...new Set([...dockerHosts(ctx), ...ssh])];
    // Each host offers only its own containers: never a listening daemon the agent reports.
    const hostOptions = Object.fromEntries(
      targets.map((hostId) => [hostId, reportedContainers(ctx, hostId).map((name) => ({ value: name, label: name }))]),
    );
    return {
      ...restartInfo,
      targets,
      params: restartInfo.params.map((param) => ({ ...param, hostOptions })),
      unavailable: targets.length ? undefined : 'No Docker hosts',
    };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['container']);
    const container = name(params, 'container');
    if (ctx.sshTarget(hostId)?.docker) return restartOverSsh(ctx, hostId, container);
    const target = vmTarget(ctx, hostId);
    const clean = { container };
    if (!(await ctx.guest.available(target))) return blocked(restartInfo, hostId, clean, AGENT_OFF);
    const names = (await probe(ctx, target, DOCKER_NAMES))?.split('\n').map((line) => line.trim());
    if (!names?.includes(container)) return blocked(restartInfo, hostId, clean, 'Container not found');
    const inspect = ['docker', 'inspect', '-f', '{{.State.Running}}', container];
    const steps: ExecStep[] = [
      guestStep(target, `Restart ${container}`, ['docker', 'restart', container], 2 * 60_000),
      {
        label: 'Check it is running',
        where: 'guest',
        command: show(inspect),
        run: async (run) => {
          await pause(run, waits.restartMs);
          if ((await exec(run, target, inspect, 20_000)).trim() !== 'true')
            throw new Error(`${container} is not running`);
        },
      },
    ];
    return {
      plan: planned(restartInfo, hostId, clean, steps, { estimate: 20 }),
      steps,
      result: async () => `Restarted ${container}`,
    };
  },
};

/* -------------------------------------------------------------------------------------- update-containers */

export const COMPOSE_LS = ['docker', 'compose', 'ls', '-a', '--format', 'json'];
const composeProject = z.object({ Name: z.string(), ConfigFiles: z.string() });
const composeImage = z.object({ ID: z.string(), Repository: z.string(), Tag: z.string() });
const composeContainer = z.object({ Name: z.string(), State: z.string() });

/** The project's compose files from `docker compose ls`, or undefined when it isn't there or looks odd. */
export function composeFiles(text: string | undefined, project: string) {
  const row = jsonRows(text)
    .map((value) => composeProject.safeParse(value).data)
    .find((value) => value?.Name === project);
  const files = row?.ConfigFiles.split(',').map((file) => file.trim());
  return files?.length && files.every((file) => PATH.test(file)) ? files : undefined;
}

/**
 * `docker compose images --format json` → image id + the repo:tag it had, one per service. Undefined when any row
 * can't be restored later (odd id, untagged image), so an update never starts without a complete record.
 */
export function imageTags(text: string | undefined) {
  const images: { id: string; ref: string }[] = [];
  for (const value of jsonRows(text)) {
    const row = composeImage.safeParse(value).data;
    if (!row || !IMAGE_ID.test(row.ID) || !REF.test(row.Repository) || !REF.test(row.Tag)) return undefined;
    if (row.Repository === '<none>' || row.Tag === '<none>') return undefined;
    images.push({ id: row.ID, ref: `${row.Repository}:${row.Tag}` });
  }
  return images.length ? images : undefined;
}

/** One line per container: compose service, full image ID, running. */
export const SERVICE_FORMAT = '{{index .Config.Labels "com.docker.compose.service"}} {{.Image}} {{.State.Running}}';
const FULL_ID = /^sha256:[a-f0-9]{64}$/;

export interface ServiceState {
  image: string;
  running: number;
}

/**
 * `docker inspect --format SERVICE_FORMAT` → service → image ID + running replicas. Undefined when a line is odd or a
 * service's containers use different images, so nothing is recorded that couldn't be proved later.
 */
export function serviceStates(text: string | undefined) {
  const states = new Map<string, ServiceState>();
  for (const line of (text ?? '').split('\n').filter((l) => l.trim())) {
    const [service, image, running, ...rest] = line.trim().split(' ');
    if (!service || !NAME.test(service) || !image || !FULL_ID.test(image) || rest.length) return undefined;
    if (running !== 'true' && running !== 'false') return undefined;
    const state = states.get(service) ?? { image, running: 0 };
    if (state.image !== image) return undefined;
    state.running += running === 'true' ? 1 : 0;
    states.set(service, state);
  }
  return states.size ? states : undefined;
}

/** Every recorded service has the same running replicas, each on the recorded image. */
export function sameServices(before: Map<string, ServiceState>, after: Map<string, ServiceState> | undefined) {
  return [...before].every(([service, old]) => {
    const now = after?.get(service);
    return now?.image === old.image && now.running === old.running;
  });
}

/** Names of containers in the project that aren't running. */
export function notRunning(text: string | undefined) {
  const rows = jsonRows(text).flatMap((value) => composeContainer.safeParse(value).data ?? []);
  return rows.length ? rows.filter((row) => row.State !== 'running').map((row) => row.Name) : ['(no containers)'];
}

const updateInfo: Runbook = {
  id: 'update-containers',
  name: 'Update containers',
  icon: 'arrow-up',
  why: 'Rolls back on failure',
  risk: 'low',
  targets: [],
  params: [{ key: 'project', label: 'Project', kind: 'select', required: true }],
  snapshot: false,
};

export const updateContainers: RunbookImpl = {
  id: 'update-containers',
  describe(ctx) {
    const targets = dockerHosts(ctx);
    return { ...updateInfo, targets, unavailable: targets.length ? undefined : 'No Docker hosts' };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['project']);
    const project = name(params, 'project');
    const target = vmTarget(ctx, hostId);
    const clean = { project };
    if (!(await ctx.guest.available(target))) return blocked(updateInfo, hostId, clean, AGENT_OFF);
    const files = composeFiles(await probe(ctx, target, COMPOSE_LS), project);
    if (!files) return blocked(updateInfo, hostId, clean, 'Compose project not found');
    const compose = ['docker', 'compose', '-p', project, ...files.flatMap((file) => ['-f', file])];
    const images = [...compose, 'images', '--format', 'json'];
    const up = [...compose, 'up', '-d'];
    // Undo uses only the images already on the guest: never pull or build on the way back.
    const restore = [...up, '--pull', 'never', '--no-build'];
    const ps = [...compose, 'ps', '-a', '--format', 'json'];
    const ids = [...compose, 'ps', '-a', '-q'];
    /** The project's containers → service states, read with `docker inspect`. */
    const services = async (run: ActionContext) => {
      const found = (await exec(run, target, ids, 60_000, true)).split('\n').map((id) => id.trim());
      const containers = found.filter((id) => CONTAINER_ID.test(id));
      if (!containers.length || containers.length !== found.filter(Boolean).length) return undefined;
      return serviceStates(
        await exec(run, target, ['docker', 'inspect', '--format', SERVICE_FORMAT, ...containers], 60_000, true),
      );
    };
    let recorded: { id: string; ref: string }[] = [];
    let before = new Map<string, ServiceState>();
    const steps: ExecStep[] = [
      {
        label: 'Record current images',
        where: 'guest',
        command: show(images),
        run: async (run) => {
          const found = imageTags(await exec(run, target, images, 60_000, true));
          const states = await services(run);
          if (!found || !states) throw new Error('Cannot record every image');
          recorded = found;
          before = states;
          run.log(`${recorded.length} images recorded`);
        },
        // Undone last, so any later failure re-tags the old images and brings the project back up on them.
        undo: async (run) => {
          for (const image of recorded) await exec(run, target, ['docker', 'tag', image.id, image.ref], 60_000);
          await exec(run, target, restore, 5 * 60_000);
          // Proved, not assumed: every service runs as many replicas as before, each on its recorded image.
          if (!sameServices(before, await services(run))) throw new Error('Rollback did not restore every service');
        },
      },
      guestStep(target, 'Pull new images', [...compose, 'pull'], 15 * 60_000),
      guestStep(target, 'Recreate containers', up, 5 * 60_000),
      {
        label: 'Check containers stay up',
        where: 'guest',
        command: show(ps),
        run: async (run) => {
          await pause(run, waits.healthMs);
          const down = notRunning(await exec(run, target, ps, 60_000));
          if (down.length) throw new Error(`Not running: ${down.join(', ')}`);
        },
      },
    ];
    return {
      plan: planned(updateInfo, hostId, clean, steps, { estimate: 180 }),
      steps,
      result: async () => `Updated ${project}`,
    };
  },
};

/* ------------------------------------------------------------------------------------------- run-command */

const MAX_HOSTS = 20;
const MAX_COMMAND = 1000;

const runInfo: Runbook = {
  id: 'run-command',
  name: 'Run a command',
  icon: 'terminal',
  why: 'Many hosts at once',
  risk: 'data',
  targets: [],
  params: [
    { key: 'hosts', label: 'Hosts', kind: 'hosts', required: true },
    { key: 'command', label: 'Command', kind: 'text', required: true },
  ],
  snapshot: false,
};

/** Control characters other than tab/newline could hide part of the command from the preview. */
const hidden = (text: string) =>
  [...text].some((char) => {
    const code = char.charCodeAt(0);
    return (code < 32 && code !== 9 && code !== 10) || code === 127;
  });

function command(params: Params) {
  const value = params.command;
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_COMMAND || hidden(value))
    invalid('Invalid command');
  return value;
}

function hostList(params: Params, hostId: string) {
  const raw = params.hosts ?? [];
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string')) invalid('Invalid hosts');
  const hosts = [...new Set([hostId, ...raw])];
  if (hosts.length > MAX_HOSTS) invalid(`At most ${MAX_HOSTS} hosts`);
  return hosts;
}

export const runCommand: RunbookImpl = {
  id: 'run-command',
  describe(ctx) {
    const targets = runningVms(ctx).map((host) => host.id);
    return { ...runInfo, targets, unavailable: targets.length ? undefined : 'No running VMs' };
  },
  async plan(ctx, hostId, params) {
    onlyParams(params, ['hosts', 'command']);
    const text = command(params);
    const hosts = hostList(params, hostId);
    const targets: GuestTarget[] = hosts.map((id) => vmTarget(ctx, id));
    const clean = { hosts, command: text };
    const off = [];
    for (const target of targets) if (!(await ctx.guest.available(target))) off.push(target.name);
    if (off.length) return blocked(runInfo, hostId, clean, `${AGENT_OFF}: ${off.join(', ')}`);
    const argv = ['sh', '-c', text];
    const steps = targets.map((target) => guestStep(target, `Run on ${target.name}`, argv, 5 * 60_000));
    return {
      plan: planned(runInfo, hostId, clean, steps, { estimate: 10 * steps.length }),
      steps,
      hosts,
      result: async () => `Ran on ${steps.length} ${steps.length === 1 ? 'host' : 'hosts'}`,
    };
  },
};

export const containersRunbooks: RunbookImpl[] = [updateContainers, restartContainer, runCommand];
