/** Findings from the network model: doors opened by UPnP, public sites without a login, and spikes in blocked traffic. */
import type { Finding, NetworkView } from '@keepwatch/shared';

/** Blocked attempts per kind on a typical day (e.g. the 7-day median), to tell a spike from the usual noise. */
export type BlockedBaseline = Record<string, number>;

const SPIKE_FACTOR = 3;
const SPIKE_MIN = 100;

export function networkFindings(view: NetworkView, baseline: BlockedBaseline = {}): Finding[] {
  const findings: Finding[] = [];
  const add = (id: string, title: string, basedOn: string[], hostId?: string, linkId?: string) =>
    findings.push({
      id: `network:${id}`,
      severity: 'warn',
      title,
      hostId,
      source: 'rule',
      basedOn,
      link: { page: 'network', id: linkId },
    });
  const label = (ref: string) => view.nodes.find((n) => n.id === ref)?.label ?? ref;
  const list = (items: string[]) => (items.length > 4 ? [...items.slice(0, 4), `+${items.length - 4} more`] : items);

  // Findings below that cover many hosts (UPnP, public sites) carry no host: a host mute never hides another
  // host's part of them. Only a mute on the finding itself does. Notifications also ignore by id any host an older
  // release recorded for them (`HOSTLESS_FINDINGS` in notify/).

  // Doors devices opened themselves through UPnP: one finding, grouped by device in the evidence.
  const upnp = view.forwards.filter((f) => f.source === 'upnp');
  const [firstUpnp] = upnp;
  if (firstUpnp) {
    // By device id, so two devices with the same name stay two lines.
    const byDevice = new Map<string, number[]>();
    for (const f of upnp) {
      const device = f.targetHostId ?? f.targetIp ?? 'unknown';
      byDevice.set(device, [...(byDevice.get(device) ?? []), f.externalPort]);
    }
    add(
      'upnp',
      upnp.length === 1 ? `UPnP opened port ${firstUpnp.externalPort}` : `UPnP opened ${upnp.length} ports`,
      list([...byDevice].map(([device, ports]) => `${label(device)}: ${ports.sort((a, b) => a - b).join(', ')}`)),
      undefined,
      firstUpnp.id,
    );
  }

  // Public sites with no login at the proxy (the app may still have its own): one finding, each site once.
  const open = new Map<string, (typeof view.forwards)[number]>();
  for (const f of view.forwards) {
    for (const v of f.vhosts ?? []) if (!v.login && !v.publicOk && !open.has(v.host)) open.set(v.host, f);
  }
  const [firstOpen] = open;
  if (firstOpen) {
    const [host, forward] = firstOpen;
    add(
      'nologin',
      open.size === 1 ? `${host} public, no login` : `${open.size} public sites, no login`,
      list([...open.keys()]),
      undefined,
      forward.id,
    );
  }
  for (const f of view.forwards) {
    if (!f.vhosts?.length && f.auth === 'none') {
      add(
        `nologin:${f.id}`,
        `Port ${f.externalPort} open, no login`,
        [`${f.externalPort}/${f.protocol}`, f.service ?? 'No login seen'],
        f.targetHostId,
        f.id,
      );
    }
  }
  for (const { kind, count } of view.traffic.blocked) {
    const usual = baseline[kind];
    if (usual === undefined || count < SPIKE_MIN || count < usual * SPIKE_FACTOR) continue;
    add(`blocked:${kind}`, `${kind} spiking`, [`${count} blocked in 24 h`, `Usually about ${Math.round(usual)}`]);
  }
  return findings;
}
