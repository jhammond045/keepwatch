/**
 * A cap on read-only SSH probes (planning and reconciliation): each one is its own ssh process on the Keepwatch server
 * and a login on the host. At most `perHost` run on one host and `total` overall; a few more wait their turn, and
 * past that a probe is refused, so a burst of previews (from MCP, say) can't pile up ssh processes or logins.
 */
import { ActionError, type HostExec } from './types';

export interface ProbeLimits {
  total: number;
  perHost: number;
  /** Probes that may wait for a slot, overall. */
  queue: number;
}

export const PROBE_LIMITS: ProbeLimits = { total: 4, perHost: 1, queue: 8 };

export const TOO_MANY_PROBES = 'Too many host checks at once: try again shortly';

export function limitProbes(exec: HostExec, limits: ProbeLimits = PROBE_LIMITS): HostExec {
  let running = 0;
  const perHost = new Map<string, number>();
  const waiting: { hostId: string; start: () => void }[] = [];
  const fits = (hostId: string) => running < limits.total && (perHost.get(hostId) ?? 0) < limits.perHost;
  const take = (hostId: string) => {
    running++;
    perHost.set(hostId, (perHost.get(hostId) ?? 0) + 1);
  };
  const give = (hostId: string) => {
    running--;
    const left = (perHost.get(hostId) ?? 1) - 1;
    if (left) perHost.set(hostId, left);
    else perHost.delete(hostId);
    // The oldest waiter that fits now goes next.
    const next = waiting.findIndex((w) => fits(w.hostId));
    if (next >= 0) waiting.splice(next, 1)[0]?.start();
  };
  const slot = (hostId: string) =>
    new Promise<void>((resolve, reject) => {
      if (fits(hostId)) {
        take(hostId);
        return resolve();
      }
      if (waiting.length >= limits.queue) return reject(new ActionError(TOO_MANY_PROBES, 429));
      waiting.push({
        hostId,
        start: () => {
          take(hostId);
          resolve();
        },
      });
    });
  return {
    resolve: (target) => exec.resolve(target),
    async run(target, argv, timeoutMs) {
      await slot(target.hostId);
      try {
        return await exec.run(target, argv, timeoutMs);
      } finally {
        give(target.hostId);
      }
    },
  };
}
