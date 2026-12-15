import type { HostDetail } from '@keepwatch/shared';

export function uniqueHost(hosts: HostDetail[], predicate: (host: HostDetail) => boolean) {
  const [first, second] = hosts.filter(predicate);
  return second ? undefined : first;
}

export function mergeLiveHosts(proxmox: HostDetail[], beszel: HostDetail[]) {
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
    hosts.set(guest.id, {
      ...guest,
      ip: guest.ip ?? system.ip,
      model: system.model ?? guest.model,
      cpuPct: system.cpuPct ?? guest.cpuPct,
      memory: system.memory ?? guest.memory,
      disk: system.disk ?? guest.disk,
    });
  }
  return { hosts: [...hosts.values()], guestIds, metricIds };
}

/**
 * Lays a keepwatch-agent host over the same host from another collector: the agent's SMART disks, and its usage
 * only where the other collector has none (a Proxmox guest without Beszel or the QEMU guest agent has no disk usage).
 */
export function withAgent(host: HostDetail, agent: HostDetail): HostDetail {
  return {
    ...host,
    agentReport: agent.agentReport,
    disks: agent.disks?.length ? agent.disks : host.disks,
    cpuPct: host.cpuPct ?? agent.cpuPct,
    memory: host.memory ?? agent.memory,
    disk: host.disk ?? agent.disk,
    uptimeSeconds: host.uptimeSeconds ?? agent.uptimeSeconds,
    pools: host.pools?.length ? host.pools : agent.pools,
  };
}
