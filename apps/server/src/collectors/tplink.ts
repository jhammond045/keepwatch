/**
 * TP-Link router collector. `model: deco` (the default and, for now, the only one) reads a Deco mesh over its local web
 * API (collectors/deco-api.ts). Each run: login → device list, WAN, performance and client list reads → logout, never
 * more often than the interval. The mesh's main Deco becomes the router on the network map and satellites become
 * devices linked to it. The Deco web API has no port-forwarding or WAN byte counters, so forwards come from UPnP IGD
 * (collectors/igd.ts, no login) and traffic is not reported.
 *
 * A rejected password is never retried with the same credentials, even after a restart: the Deco locks its login after
 * a few failures. The marker that remembers it is a salted scrypt hash of router + username + password, so changing the
 * credentials file clears it.
 *
 * Answers are checked for the lists and objects the collector needs. A malformed answer fails the run (the last good
 * data stays) instead of turning into an empty mesh. Only CPU is optional.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { FleetObservation, HostDetail, PortForward, SecurityEvent, TopologyEdge } from '@keepwatch/shared';
import { z } from 'zod';
import { type Config, readSecret } from '../config';
import { EVENT_DAYS } from '../network';
import type { MetricSample } from '../store/db';
import { DAY, epoch, iso } from '../time';
import { DecoAuthError, DecoClient, type DecoCredentials, DecoSessionError } from './deco-api';
import { type Fetch, num, obj, type RecordData, record, str } from './http';
import { readUpnpForwards } from './igd';
import { type Collection, type Collector, CollectorError, type NetworkPart } from './types';

export type TplinkConfig = Extract<Config['collectors']['tplink'], { enabled: true }>;

const MAC = /^[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}$/i;
const MAX_EVENTS = 50;
const MAX_CLIENTS = 1024;
const MAX_NODES = 32;

const credentials = z.object({ username: z.string().min(1).default('admin'), password: z.string().min(1) });

const ipv4 = (value: unknown) => {
  const address = str(value)?.trim();
  if (address && isIP(address) === 4 && address !== '0.0.0.0') return address;
};
const mac = (value: unknown) => {
  const text = str(value)?.trim();
  if (text && MAC.test(text)) return text.replace(/-/g, ':').toUpperCase();
};
const label = (value: unknown, max = 40) =>
  str(value)
    ?.replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, max) || undefined;
const words = (text: string, count = 6) => text.split(/\s+/).filter(Boolean).slice(0, count).join(' ');
const unexpected = () => new CollectorError('TP-Link router returned unexpected data');

/** Deco client names are base64 (the web UI decodes them); fall back to the raw value when they are not. */
export function decodeName(value: unknown): string | undefined {
  const text = str(value)?.trim();
  if (!text) return;
  if (text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    try {
      const bytes = Buffer.from(text, 'base64');
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (bytes.toString('base64') === text && !/\p{Cc}/u.test(decoded)) return label(decoded);
    } catch {
      // not UTF-8: use the raw value
    }
  }
  return label(text);
}

export interface DecoNode {
  mac: string;
  main: boolean;
  /** MAC of the node this one connects through (satellites only). */
  parent?: string;
  name?: string;
  model?: string;
  firmware?: string;
  hardware?: string;
  ip?: string;
  online: boolean;
  internet?: boolean;
}

/** Throws when the list is missing or has no valid unit: the Deco answering is always part of its own mesh. */
export function parseDevices(data: RecordData): DecoNode[] {
  if (!Array.isArray(data.device_list)) throw unexpected();
  const nodes = data.device_list.slice(0, MAX_NODES).flatMap((raw): DecoNode[] => {
    const node = obj(raw);
    const address = mac(node.mac);
    if (!address) return [];
    const group = str(node.group_status);
    const nickname = str(node.nickname) === 'custom' ? node.custom_nickname : node.nickname;
    return [
      {
        mac: address,
        main: str(node.role) === 'master',
        parent: mac(node.previous),
        name: label(nickname),
        model: label(node.device_model, 24),
        firmware: label(node.software_ver, 60),
        hardware: label(node.hardware_ver, 12),
        ip: ipv4(node.device_ip),
        online: node.online !== false && (group === undefined || group === 'connected'),
        internet: node.inet_status === undefined ? undefined : str(node.inet_status) === 'online',
      },
    ];
  });
  if (!nodes.length) throw unexpected();
  return nodes;
}

export interface LanDevice {
  mac: string;
  name?: string;
  kind?: string;
  ip?: string;
  online: boolean;
  wired: boolean;
}

/** Throws when the list is missing or has entries but no valid client; an empty list is a valid answer. */
export function parseClients(data: RecordData): LanDevice[] {
  if (!Array.isArray(data.client_list)) throw unexpected();
  const clients = data.client_list.slice(0, MAX_CLIENTS).flatMap((raw): LanDevice[] => {
    const client = obj(raw);
    const address = mac(client.mac);
    if (!address) return [];
    return [
      {
        mac: address,
        name: decodeName(client.name),
        kind: label(client.client_type, 20),
        ip: ipv4(client.ip),
        online: client.online !== false,
        wired: str(client.wire_type) === 'wired',
      },
    ];
  });
  if (data.client_list.length && !clients.length) throw unexpected();
  return clients;
}

/**
 * WAN and LAN addresses from `wan_ipv4` (LTE units report the WAN under `mobile_cpe`). Throws when the `wan` object is
 * missing; its addresses may be absent while the WAN is down.
 */
export function parseWan(data: RecordData) {
  if (!record.safeParse(data.wan).success) throw unexpected();
  const wan = obj(data.wan);
  const info = str(wan.dial_type) === 'lte' ? obj(wan.mobile_cpe) : obj(wan.ip_info);
  return { wanIp: ipv4(info.ip), lanIp: ipv4(obj(obj(data.lan).ip_info).ip) };
}

/**
 * Which Deco node each online wireless client is associated with. Per-node reads can overlap during roaming, or return
 * the entire mesh on older firmware: a client two nodes both report gets no access point rather than a guess. When
 * any online node's report is missing (`complete` false), nobody gets one: the client could be on that node.
 */
export function associateClients(clients: LanDevice[], reports: Map<string, LanDevice[]>, complete = true) {
  const access = new Map<string, string | undefined>();
  const all = new Map(clients.map((c) => [c.mac, c]));
  for (const [node, rows] of reports)
    for (const c of rows) {
      if (!c.online || c.wired) continue;
      if (!all.has(c.mac)) all.set(c.mac, c);
      if (access.has(c.mac) && access.get(c.mac) !== node) access.set(c.mac, undefined);
      else access.set(c.mac, node);
    }
  return [...all.values()].map((c) => ({
    ...c,
    ap: complete && c.online && !c.wired ? access.get(c.mac) : undefined,
  }));
}

interface RouterRead {
  nodes: DecoNode[];
  clients: (LanDevice & { ap?: string })[];
  wanIp?: string;
  lanIp?: string;
  cpuPct?: number;
}

async function readRouter(
  config: TplinkConfig,
  login: DecoCredentials,
  fetcher: Fetch,
  signal: AbortSignal,
  inventory: boolean,
): Promise<RouterRead> {
  const client = new DecoClient({
    url: config.url,
    credentials: login,
    fetcher,
    signal,
    insecureTls: config.insecure_tls,
  });
  await client.login();
  try {
    const nodes = parseDevices(await client.read('admin/device?form=device_list'));
    const wan = parseWan(await client.read('admin/network?form=wan_ipv4'));
    // CPU is a nice-to-have; some firmware does not answer it.
    const cpu: RecordData = await client.read('admin/network?form=performance').catch((error: unknown) => {
      if (error instanceof DecoSessionError) throw error;
      return {};
    });
    const clients = parseClients(await client.read('admin/client?form=client_list', { device_mac: 'default' }));
    const reports = new Map<string, LanDevice[]>();
    let complete = true;
    if (inventory)
      for (const node of nodes) {
        if (!node.online) continue;
        if (signal.aborted) {
          complete = false;
          break;
        }
        try {
          const data = await client.read('admin/client?form=client_list', {
            device_mac: node.mac.replaceAll(':', '-'),
          });
          reports.set(node.mac, parseClients(data));
        } catch (error) {
          // A missing node report must not discard the main router snapshot, but it voids this poll's associations.
          complete = false;
          if (error instanceof DecoSessionError || signal.aborted) break;
        }
      }
    const usage = num(cpu.cpu_usage);
    return {
      nodes,
      clients: associateClients(clients, reports, complete),
      ...wan,
      cpuPct: usage !== undefined && usage >= 0 && usage <= 1 ? Math.round(usage * 100) : undefined,
    };
  } finally {
    // Always end the admin session, even when a read failed or the run was cancelled.
    await client.logout();
  }
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9.-]+/g, '-');

function hostsFor(read: RouterRead, url: string) {
  const main = read.nodes.find((n) => n.main) ?? read.nodes[0];
  const routerLabel = main?.model ?? read.lanIp ?? URL.parse(url)?.hostname ?? 'tplink';
  const routerId = `router:${slug(routerLabel)}`;
  const nodeId = (node: DecoNode) => (node === main ? routerId : `deco:${node.mac.replace(/:/g, '').toLowerCase()}`);
  const name = (node: DecoNode) => {
    const model = node.model ? `Deco ${node.model}` : 'Deco';
    return node.name ? `${model} (${node.name})` : model;
  };
  const os = (node: DecoNode) => (node.firmware ? `Deco ${node.firmware}` : 'Deco');
  const router: HostDetail = {
    id: routerId,
    name: main ? name(main) : 'TP-Link router',
    kind: 'router',
    status: main?.internet === false ? 'warn' : 'ok',
    reason: main?.internet === false ? 'No internet' : undefined,
    ip: read.lanIp ?? main?.ip,
    model: main?.model,
    os: main ? os(main) : undefined,
    cpuPct: read.cpuPct,
  };
  if (!router.reason) delete router.reason;
  if (router.cpuPct === undefined) delete router.cpuPct;
  const byMac = new Map(read.nodes.map((n) => [n.mac, n]));
  const satellites = read.nodes.filter((n) => n !== main);
  const hosts: HostDetail[] = [
    router,
    ...satellites.map(
      (node): HostDetail => ({
        id: nodeId(node),
        name: name(node),
        kind: 'device',
        status: node.online ? 'ok' : 'down',
        ip: node.ip,
        model: node.model,
        os: os(node),
      }),
    ),
  ];
  const edges: TopologyEdge[] = satellites.map((node) => {
    const parent = node.parent ? byMac.get(node.parent) : undefined;
    return {
      id: `deco:mesh:${node.mac.replace(/:/g, '').toLowerCase()}`,
      from: parent ? nodeId(parent) : routerId,
      to: nodeId(node),
      ports: 'any',
      allowed: true,
      via: 'Deco mesh',
    };
  });
  return { routerId, hosts, edges, accessPoints: new Map(read.nodes.map((n) => [n.mac, nodeId(n)])) };
}

/** Where the rejected-credentials marker lives. The server keeps it in its database so it survives a restart. */
export interface RejectionStore {
  get(): string | undefined;
  set(marker: string | undefined): void;
}

export interface TplinkDeps {
  /**
   * Receives LAN clients (with their access point) and mesh links for the fleet map, and the poll time: anything this
   * poll left out loses its association. Also turns on per-node reads.
   */
  observe?: (items: FleetObservation[], polled: number) => void;
  fetcher?: Fetch;
  upnp?: (signal: AbortSignal, preferHost?: string) => Promise<PortForward[]>;
  rejections?: RejectionStore;
}

const fingerprintInput = (url: string, login: DecoCredentials) => `${url}\n${login.username}\n${login.password}`;

/** A salted scrypt hash: the stored marker makes guessing the password offline slow and expensive, not impossible. */
export function rejectionMarker(url: string, login: DecoCredentials, salt = randomBytes(16)): string {
  const hash = scryptSync(fingerprintInput(url, login), salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function matchesRejection(marker: string | undefined, url: string, login: DecoCredentials): boolean {
  const [salt, hash] = marker?.split(':') ?? [];
  if (!salt || !hash || !/^[0-9a-f]{32}$/.test(salt) || !/^[0-9a-f]{64}$/.test(hash)) return false;
  const expected = Buffer.from(hash, 'hex');
  return timingSafeEqual(scryptSync(fingerprintInput(url, login), Buffer.from(salt, 'hex'), 32), expected);
}

function memoryRejections(): RejectionStore {
  let marker: string | undefined;
  return {
    get: () => marker,
    set: (value) => {
      marker = value;
    },
  };
}

export function tplinkCollector(config: TplinkConfig, deps: TplinkDeps = {}): Collector {
  const fetcher = deps.fetcher ?? fetch;
  const upnp = deps.upnp ?? ((signal, preferHost) => readUpnpForwards({ signal, preferHost }));
  const rejections = deps.rejections ?? memoryRejections();
  const state: {
    nextRun: number;
    routerId?: string;
    lanIp?: string;
    wanIp?: string;
    edges: TopologyEdge[];
    upnpForwards: PortForward[];
    events: SecurityEvent[];
    knownMacs?: Set<string>;
    knownUpnp?: Set<string>;
  } = { nextRun: -Infinity, edges: [], upnpForwards: [], events: [] };

  const prune = (now: number) => {
    state.events = state.events.filter((e) => Date.parse(e.time) / 1000 > now - EVENT_DAYS * DAY).slice(0, MAX_EVENTS);
  };
  const remember = (event: SecurityEvent) => {
    state.events = [event, ...state.events.filter((e) => e.id !== event.id)].slice(0, MAX_EVENTS);
  };

  const readCredentials = async () => {
    try {
      return credentials.parse(JSON.parse(await readSecret(config.credentials_file)));
    } catch {
      throw new CollectorError('TP-Link credentials file must be JSON with a password');
    }
  };

  return {
    id: 'tplink',
    name: 'TP-Link router',
    kind: 'tplink',
    intervalSeconds: config.interval,
    async run({ now, signal }) {
      const ts = epoch(now);
      // One admin session per interval at most, including after a failure.
      if (ts < state.nextRun) return {};
      state.nextRun = ts + Math.max(60, config.interval - 30);

      const warnings: string[] = [];
      const result: Collection = {};
      let read: RouterRead | undefined;
      let routerFailed = false;
      try {
        const login = await readCredentials();
        const marker = rejections.get();
        if (matchesRejection(marker, config.url, login)) {
          throw new DecoAuthError('TP-Link router rejected these credentials; update the credentials file');
        }
        try {
          read = await readRouter(config, login, fetcher, signal, !!deps.observe);
        } catch (error) {
          if (error instanceof DecoAuthError) rejections.set(rejectionMarker(config.url, login));
          throw error;
        }
        if (marker) rejections.set(undefined);
      } catch (error) {
        const message = error instanceof CollectorError ? error.message : 'TP-Link router read failed';
        if (!config.upnp) throw new CollectorError(message);
        routerFailed = true;
        warnings.push(message);
      }

      if (read) {
        const { routerId, hosts, edges, accessPoints } = hostsFor(read, config.url);
        Object.assign(state, { routerId, lanIp: read.lanIp, wanIp: read.wanIp, edges });
        const online = read.clients.filter((c) => c.online);
        const expires = now.getTime() + Math.max(120, config.interval * 2) * 1000;
        try {
          deps.observe?.(
            [
              ...online.map((client) => ({
                id: `lan:${client.mac.toLowerCase().replaceAll('-', ':')}`,
                source: 'Deco',
                via: client.ap ? accessPoints.get(client.ap) : undefined,
                expires: client.ap ? expires : undefined,
                name: client.name,
                ip: client.ip,
                mac: client.mac,
                medium: client.wired ? 'Ethernet' : 'Wi-Fi',
                seen: now.getTime(),
              })),
              ...edges.map((edge) => ({ id: edge.to, source: 'Deco', via: edge.from, expires, seen: now.getTime() })),
            ],
            now.getTime(),
          );
        } catch {
          // The fleet map is a side output: a failed write there must not cost the router's own collection.
        }
        const metrics: MetricSample[] = [{ hostId: routerId, metric: 'lanClients', ts, value: online.length }];
        if (state.knownMacs) {
          for (const client of read.clients) {
            if (state.knownMacs.has(client.mac)) continue;
            const known = [client.name, client.kind && client.kind !== 'other' ? client.kind : undefined]
              .filter(Boolean)
              .join(', ');
            remember({
              id: `tplink:device:${client.mac.replace(/:/g, '').toLowerCase()}`,
              time: iso(ts),
              severity: client.name ? 'info' : 'warn',
              kind: 'device',
              title: 'New device on LAN',
              verdict: words(known || 'Unknown device, no name'),
              hostId: routerId,
            });
          }
        }
        // The first read only learns what is already there (no flood of "new device" events after a restart).
        state.knownMacs = new Set([...(state.knownMacs ?? []), ...read.clients.map((c) => c.mac)].slice(-4096));
        Object.assign(result, {
          hosts,
          metrics,
          items: `${read.nodes.length} Deco units, ${online.length} clients online`,
        });
      }

      if (config.upnp) {
        try {
          state.upnpForwards = await upnp(signal, state.lanIp);
          if (state.knownUpnp) {
            for (const forward of state.upnpForwards) {
              if (state.knownUpnp.has(forward.id)) continue;
              remember({
                id: `tplink:upnp:${forward.id}:${ts}`,
                time: iso(ts),
                severity: 'warn',
                kind: 'upnp',
                title: `UPnP opened port ${forward.externalPort}`,
                verdict: words(`${forward.service ?? 'An app'} on ${forward.targetIp}`),
                hostId: state.routerId,
              });
            }
          }
          state.knownUpnp = new Set(state.upnpForwards.map((f) => f.id));
        } catch (error) {
          const message = error instanceof CollectorError ? error.message : 'UPnP read failed';
          if (routerFailed) throw new CollectorError(`${warnings.join('; ')}; ${message}`);
          warnings.push(message);
        }
      }

      prune(ts);
      if (read || config.upnp) {
        const network: NetworkPart = {
          forwards: state.upnpForwards,
          edges: state.edges,
          wan: { ip: state.wanIp },
          events: state.events,
        };
        result.network = network;
      }
      if (warnings.length) result.warning = warnings.join('; ');
      return result;
    },
  };
}
