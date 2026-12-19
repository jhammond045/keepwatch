import type { HostDetail, Usage } from '@keepwatch/shared';
import { type DiskThresholds, diskCheck, diskReason } from '../rules';

// Down outranks a full disk: the disk figure never brings a stopped guest back up.
const rank = { ok: 0, unknown: 0, warn: 1, crit: 2, down: 3 } as const;

export function uniqueHost(hosts: HostDetail[], predicate: (host: HostDetail) => boolean) {
  const [first, second] = hosts.filter(predicate);
  return second ? undefined : first;
}

/**
 * A running guest's disk status and reason for the disk reading it shows. Proxmox judged the guest on its own disk
 * figure; once Beszel's replaces it, the status must follow. A stopped, paused or unknown guest keeps its state.
 */
function judgeDisk(
  guest: HostDetail,
  disk: Usage | number,
  thresholds?: DiskThresholds,
): Pick<HostDetail, 'status' | 'reason'> {
  if (guest.status === 'down' || guest.status === 'unknown') return { status: guest.status, reason: guest.reason };
  const check = diskCheck(disk, thresholds);
  return {
    status: check.status === 'warn' || check.status === 'crit' ? check.status : 'ok',
    reason: diskReason(check),
  };
}

export function mergeLiveHosts(proxmox: HostDetail[], beszel: HostDetail[], disk?: DiskThresholds) {
  const guests = proxmox.filter(({ kind }) => kind === 'vm' || kind === 'lxc');
  const hosts = new Map(proxmox.map((host) => [host.id, host]));
  const guestIds = new Map<string, string>();
  const metricIds = new Map<string, string>();
  for (const system of beszel) {
    const guest =
      uniqueHost(guests, ({ ip }) => ip !== undefined && ip === system.ip) ??
      uniqueHost(guests, ({ name }) => name.toLowerCase() === system.name.toLowerCase());
    if (!guest) {
      hosts.set(system.id, system);
      continue;
    }
    guestIds.set(system.id, guest.id);
    if (metricIds.has(guest.id)) continue;
    metricIds.set(guest.id, system.id);
    // Beszel's byte counts win. A percentage alone is used only when neither side has byte counts.
    const diskPct = system.disk || guest.disk ? undefined : (system.diskPct ?? guest.diskPct);
    const reading = system.disk ?? (system.diskPct === undefined ? undefined : diskPct);
    hosts.set(guest.id, {
      ...guest,
      ip: guest.ip ?? system.ip,
      model: system.model ?? guest.model,
      cpuPct: system.cpuPct ?? guest.cpuPct,
      memory: system.memory ?? guest.memory,
      disk: system.disk ?? guest.disk,
      diskPct,
      ...(reading === undefined ? {} : judgeDisk(guest, reading, disk)),
    });
  }
  return { hosts: [...hosts.values()], guestIds, metricIds };
}

/**
 * Lays a keepwatch-agent host over the same host from another collector: the agent's SMART disks, and its usage
 * only where the other collector has none (a Proxmox guest without Beszel or the QEMU guest agent has no disk usage).
 * A disk figure the agent fills in is judged on `rules.disk`, like Beszel's on a Proxmox guest; it can only make the
 * host's status worse, since the other collector judged everything else.
 */
export function withAgent(host: HostDetail, agent: HostDetail, thresholds?: DiskThresholds): HostDetail {
  const filled = !host.disk && host.diskPct === undefined && agent.disk && judgeDisk(host, agent.disk, thresholds);
  const worse = filled && rank[filled.status] > rank[host.status] ? filled : undefined;
  return {
    ...host,
    ...worse,
    interfaces: agent.interfaces ?? host.interfaces,
    agentReport: agent.agentReport,
    disks: agent.disks?.length ? agent.disks : host.disks,
    cpuPct: host.cpuPct ?? agent.cpuPct,
    memory: host.memory ?? agent.memory,
    disk: host.disk ?? agent.disk,
    uptimeSeconds: host.uptimeSeconds ?? agent.uptimeSeconds,
    pools: host.pools?.length ? host.pools : agent.pools,
  };
}
