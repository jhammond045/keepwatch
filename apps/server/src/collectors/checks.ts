import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { connect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { App, Monitor, Status } from '@keepwatch/shared';
import { stableKey } from '../apps';
import { type Config, httpUrl } from '../config';
import type { CheckChange, CheckSample } from '../store/db';
import { calendarDay, DAY, epoch } from '../time';
import { batch } from './http';
import type { CheckResult, Collector } from './types';

type Spec = Pick<Monitor, 'id' | 'name' | 'kind' | 'target' | 'hostId'> & { appId?: string; downAfter?: number };
type Probe = { status: Status; responseMs?: number; certDays?: number };

function appSpecs(app: App): Spec[] {
  return [...new Set(app.urls.map(({ url }) => url))].map((target) => ({
    id: `check-${stableKey(JSON.stringify([app.id, target]))}`,
    name: app.name,
    kind: 'http',
    target,
    hostId: app.hostId,
    appId: app.id,
  }));
}

/** Days until the TLS certificate expires, from a separate bounded handshake (Bun's https responses don't expose it). */
function certDaysOf(target: URL, signal: AbortSignal, now: Date): Promise<number | undefined> {
  return new Promise((resolve) => {
    const port = Number(target.port || 443);
    const socket = tlsConnect({
      host: target.hostname,
      port,
      servername: isIP(target.hostname) ? undefined : target.hostname,
      rejectUnauthorized: false,
    });
    const done = (days?: number) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      socket.destroy();
      resolve(days);
    };
    const abort = () => done();
    const timer = setTimeout(() => done(), 5000);
    signal.addEventListener('abort', abort, { once: true });
    socket.once('error', () => done());
    socket.once('secureConnect', () => {
      try {
        const expiry = Date.parse(socket.getPeerCertificate()?.valid_to ?? '');
        done(Number.isFinite(expiry) ? Math.floor((expiry - now.getTime()) / (DAY * 1000)) : undefined);
      } catch {
        done();
      }
    });
  });
}

function checkHttp(target: string, signal: AbortSignal, now: Date): Promise<Probe> {
  const parsed = httpUrl.safeParse(target);
  if (!parsed.success) return Promise.resolve({ status: 'unknown' });
  const url = new URL(target);
  const secure = url.protocol === 'https:';
  const reach = new Promise<Omit<Probe, 'certDays'>>((resolve) => {
    const start = performance.now();
    const request = (secure ? https : http)(
      target,
      {
        method: 'GET',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        agent: false,
        // Reachability only: LAN admin UIs often use self-signed certificates. Expiry is checked separately.
        rejectUnauthorized: false,
      },
      (response) => {
        const code = response.statusCode ?? 0;
        const responseMs = Math.round(performance.now() - start);
        resolve({
          status: code < 200 || code >= 500 ? 'down' : code >= 400 && code !== 401 && code !== 403 ? 'warn' : 'ok',
          responseMs,
        });
        // Uptime and latency only need the headers. Avoid downloading the response body.
        response.destroy();
      },
    );
    request.on('error', () => resolve({ status: 'down' }));
    request.end();
  });
  return Promise.all([reach, secure ? certDaysOf(url, signal, now) : Promise.resolve(undefined)]).then(
    ([probe, certDays]) => ({
      ...probe,
      certDays,
      status: probe.status === 'ok' && certDays !== undefined && certDays < 14 ? 'warn' : probe.status,
    }),
  );
}

function checkTcp(target: string, signal: AbortSignal): Promise<Probe> {
  const match = /^(\[[0-9a-f:.]+\]|[a-zA-Z0-9._-]+):(\d+)$/.exec(target);
  const port = Number(match?.[2]);
  if (!match?.[1] || port < 1 || port > 65535) return Promise.resolve({ status: 'unknown' });
  const host = match[1].replace(/^\[|\]$/g, '');
  if (signal.aborted) return Promise.resolve({ status: 'unknown' });
  return new Promise((resolve) => {
    const start = performance.now();
    const socket = connect({ host, port });
    const finish = (result: Probe) => {
      signal.removeEventListener('abort', abort);
      socket.destroy();
      resolve(result);
    };
    const abort = () => finish({ status: 'unknown' });
    signal.addEventListener('abort', abort, { once: true });
    socket.setTimeout(5000);
    socket.once('timeout', () => finish({ status: 'down' }));
    socket.once('error', () => finish({ status: 'down' }));
    socket.once('connect', () => finish({ status: 'ok', responseMs: Math.round(performance.now() - start) }));
  });
}

async function checkPing(target: string, signal: AbortSignal, ping: string | null): Promise<Probe> {
  if (!ping || (!isIP(target) && !/^[a-z0-9][a-z0-9.-]*$/i.test(target))) return { status: 'unknown' };
  try {
    const proc = Bun.spawn([ping, '-c1', '-W2', target], {
      stdout: 'pipe',
      stderr: 'ignore',
      signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      env: { ...process.env, LC_ALL: 'C' },
    });
    const result = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    if (exit !== 0) return { status: 'down' };
    const response = /time[=<]([0-9.]+)\s*ms/.exec(result)?.[1];
    return { status: 'ok', responseMs: response ? Number(response) : undefined };
  } catch {
    return { status: 'unknown' };
  }
}

/** What a check shows between probes: its status and how many probes in a row have failed. */
export interface CheckState {
  status: Status;
  failures: number;
}

/**
 * The status after one probe (not 'unknown'). A failed probe counts as down once `downAfter` probes in a row have
 * failed, or at once if the check is already down; until then the check keeps the status it had ('unknown' if none).
 */
export function nextCheckState(previous: CheckState | undefined, probe: Status, downAfter: number): CheckState {
  if (probe !== 'down') return { status: probe, failures: 0 };
  const failures = (previous?.failures ?? 0) + 1;
  const down = failures >= downAfter || previous?.status === 'down';
  return { status: down ? 'down' : (previous?.status ?? 'unknown'), failures };
}

/** Up (ok or degraded), down, or not yet known. */
const confirmedUp = (status: Status | undefined) =>
  status === 'down' ? false : status === 'ok' || status === 'warn' ? true : undefined;

/**
 * Uptime checks. `restore` is each check's last confirmed status from history (true: up): a check that was down when
 * Keepwatch stopped is still down after a restart, until a probe succeeds, so an ongoing outage is not resolved.
 *
 * Confirmed changes go out in `checkChanges` until the server calls `saved` after writing them, so a failed write loses
 * none: they are sent again with the next run. Writing one twice is harmless, as (check, time) is its key.
 */
export function checksCollector(
  config: Config['collectors']['checks'],
  timeZone: string,
  downAfter = 1,
  restore = new Map<string, boolean>(),
): Collector {
  const extra = config.extra.map(
    ({ down_after, ...spec }): Spec => ({
      ...spec,
      id: `check-${stableKey(JSON.stringify([spec.name, spec.kind, spec.target]))}`,
      downAfter: down_after,
    }),
  );
  const states = new Map<string, CheckState>(
    [...restore].map(([id, up]) => [id, { status: up ? 'ok' : 'down', failures: 0 }]),
  );
  const unsaved = new Map<string, CheckChange>();
  return {
    id: 'checks',
    name: 'Uptime checks',
    kind: 'checks',
    intervalSeconds: config.interval,
    async run(ctx) {
      const specs = [...new Map([...ctx.apps().flatMap(appSpecs), ...extra].map((spec) => [spec.id, spec])).values()];
      const ping = specs.some(({ kind }) => kind === 'ping') ? Bun.which('ping') : null;
      const probes = await batch(specs, 12, async (spec): Promise<CheckResult> => {
        const result = await (spec.kind === 'http'
          ? checkHttp(spec.target, ctx.signal, ctx.now)
          : spec.kind === 'tcp'
            ? checkTcp(spec.target, ctx.signal)
            : checkPing(spec.target, ctx.signal, ping));
        return {
          ...spec,
          ...result,
          days: '',
          responseMs: result.responseMs ?? null,
          downAfter: spec.downAfter ?? downAfter,
        };
      });
      // Daily uptime records every probe as it was. The status shown, the down finding and flapping wait for
      // failures in a row: only confirmed changes are kept for them.
      const ts = epoch(ctx.now);
      const checks = probes.map((probe): CheckResult => {
        const previous = states.get(probe.id);
        // An inconclusive probe (no ping binary, a bad target) changes nothing. A confirmed outage stays down, with its
        // finding, instead of turning unknown and letting the notifier call it resolved.
        if (probe.status === 'unknown') return previous?.status === 'down' ? { ...probe, status: 'down' } : probe;
        const state = nextCheckState(previous, probe.status, probe.downAfter ?? downAfter);
        states.set(probe.id, state);
        const up = confirmedUp(state.status);
        if (up !== undefined && up !== confirmedUp(previous?.status))
          unsaved.set(`${probe.id}@${ts}`, { id: probe.id, ts, up });
        return { ...probe, status: state.status };
      });
      const changes = [...unsaved];
      const current = new Set(specs.map(({ id }) => id));
      for (const id of states.keys()) if (!current.has(id)) states.delete(id);
      const day = calendarDay(ctx.now, timeZone);
      return {
        checks,
        metrics: probes.flatMap(({ id, responseMs }) =>
          responseMs == null ? [] : [{ hostId: id, metric: 'latencyMs', ts, value: responseMs }],
        ),
        checkSamples: probes.flatMap(({ id, status }): CheckSample[] =>
          status === 'unknown' ? [] : [{ id, day, state: status === 'ok' ? 'u' : status === 'warn' ? 'd' : 'x' }],
        ),
        checkChanges: changes.map(([, change]) => change),
        saved: () => {
          for (const [key] of changes) unsaved.delete(key);
        },
        warning: specs.some(({ kind }) => kind === 'ping') && !ping ? 'Ping is unavailable' : undefined,
        items: `${checks.length} checks`,
      };
    },
  };
}
