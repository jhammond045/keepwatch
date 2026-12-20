/**
 * Pure parsers for each read-only source. Each takes command output and returns report fields; nothing here runs a
 * command. Anything that could carry a secret (env, command lines, arbitrary labels) is never requested or is dropped.
 */
import { createHash } from 'node:crypto';
import { redact } from '../../server/src/actions/redact';
import type { Container, FirewallSummary, JournalLine, Listening, Protocol, SmartDisk } from './report';

export type Json = Record<string, unknown>;
export const obj = (value: unknown): Json | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
export const str = (value: unknown, max = 128) =>
  typeof value === 'string' && value ? value.slice(0, max) : undefined;
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
/** A whole number the report can carry: the server rejects a count outside 0..2^53. */
const count = (value: unknown) => {
  const n = num(value);
  const whole = n === undefined ? undefined : Math.round(n);
  return whole !== undefined && whole >= 0 && Number.isSafeInteger(whole) ? whole : undefined;
};
/** The server's temperature bounds. smartctl prints 255 (or other junk) for a sensor that isn't there. */
const celsius = (value: unknown) => {
  const n = num(value);
  return n !== undefined && n >= -40 && n <= 150 ? n : undefined;
};

export function jsonLines(stdout: string): Json[] {
  return stdout.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const value = obj(JSON.parse(line));
      return value ? [value] : [];
    } catch {
      return [];
    }
  });
}

const isLoopback = (ip: string) => /^127\./.test(ip) || ip === '::1';
const plainIp = (ip: string) =>
  ip
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .replace(/^::ffff:(\d+\.)/i, '$1');

/* ------------------------------------------------------------- docker */

/**
 * Only the two Compose identity labels, plus the project's working folder when `inventory.compose_dirs` is on. Never
 * print the full set, command, mounts or env.
 */
export const dockerArgvFor = (composeDirs = false) => [
  'docker',
  'ps',
  '--all',
  '--no-trunc',
  '--format',
  `{"id":{{json .ID}},"name":{{json .Names}},"image":{{json .Image}},"state":{{json .State}},"ports":{{json .Ports}},"composeProject":{{json (.Label "com.docker.compose.project")}},"composeService":{{json (.Label "com.docker.compose.service")}}${composeDirs ? ',"composeDir":{{json (.Label "com.docker.compose.project.working_dir")}}' : ''}}`,
];
export const dockerArgv = dockerArgvFor();

const portPattern = /^(?:(\[[^\]]+\]|[^:[\]]+):)?(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/(tcp|udp)$/;

export function dockerPorts(value: string): Container['ports'] {
  const out = new Map<string, Container['ports'][number]>();
  for (const part of value.split(',')) {
    const match = portPattern.exec(part.trim());
    if (!match) continue;
    const [, ip, first, last, protocol] = match;
    const from = Number(first);
    const to = Math.min(Number(last ?? first), from + 99, 65535);
    for (let port = from; port <= to && out.size < 100; port++) {
      if (port < 1) continue;
      const address = ip ? plainIp(ip) : undefined;
      out.set(`${address}|${port}/${protocol}`, { port, protocol: protocol as Protocol, ip: address });
    }
  }
  return [...out.values()];
}

const composeName = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) ? value : undefined;

const folder = (value: unknown) =>
  typeof value === 'string' && /^\/[^\0\r\n]{0,510}$/.test(value) && !value.split('/').includes('..')
    ? value
    : undefined;

export function parseDocker(stdout: string): Container[] {
  return jsonLines(stdout)
    .flatMap((row) => {
      const id = str(row.id, 64);
      const name = str(row.name);
      if (!id || !name) return [];
      return [
        {
          id: id.slice(0, 12),
          name,
          image: str(row.image, 256),
          composeProject: composeName(row.composeProject),
          composeService: composeName(row.composeService),
          composeDir: folder(row.composeDir),
          state: str(row.state, 20) ?? 'unknown',
          ports: dockerPorts(str(row.ports, 4096) ?? ''),
        },
      ];
    })
    .slice(0, 300);
}

/* ------------------------------------------------------------ sockets */

export const listeningArgv = ['ss', '-H', '-t', '-u', '-l', '-n', '-p'];
export const establishedArgv = ['ss', '-H', '-t', '-n', 'state', 'established'];

export function endpoint(value: string | undefined) {
  const at = value?.lastIndexOf(':') ?? -1;
  if (!value || at < 1) return;
  const port = Number(value.slice(at + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  return { ip: plainIp(value.slice(0, at)), port };
}

/** A process name as sent: letters, digits and `._@+-` only, at most 32 characters. */
export const processName = (name: string | undefined) => name?.replace(/[^\w.@+-]/g, '').slice(0, 32) || undefined;

/** One entry per protocol + port + process; loopback only when every address it listens on is loopback. */
export function groupListening(
  sockets: { protocol: Protocol; local: { ip: string; port: number }; process?: string }[],
): Listening[] {
  const byKey = new Map<string, Listening>();
  for (const { protocol, local, process } of sockets) {
    const key = `${protocol}/${local.port}/${process ?? ''}`;
    const loopback = isLoopback(local.ip);
    const previous = byKey.get(key);
    byKey.set(key, { protocol, port: local.port, process, loopback: (previous?.loopback ?? true) && loopback });
  }
  return [...byKey.values()].sort((a, b) => a.port - b.port).slice(0, 500);
}

/** `ss -Htulnp` lines → one entry per protocol + port + process. Keeps the process name only. */
export function parseListening(stdout: string): Listening[] {
  return groupListening(
    stdout.split('\n').flatMap((line) => {
      const cols = line.trim().split(/\s+/);
      const protocol = cols[0] === 'tcp' || cols[0] === 'udp' ? cols[0] : undefined;
      const local = endpoint(cols[4]);
      if (!protocol || !local) return [];
      return [{ protocol, local, process: processName(/users:\(\("([^"]{1,64})"/.exec(line)?.[1]) }];
    }),
  );
}

/** Adds remote addresses of established TCP connections to the listening ports they arrived on. */
export function addPeers(listening: Listening[], stdout: string): Listening[] {
  const peers = new Map<number, Set<string>>();
  const tcpPorts = new Set(listening.filter((l) => l.protocol === 'tcp' && !l.loopback).map((l) => l.port));
  for (const line of stdout.split('\n')) {
    const cols = line.trim().split(/\s+/);
    const local = endpoint(cols.at(-2));
    const peer = endpoint(cols.at(-1));
    if (!local || !peer || !tcpPorts.has(local.port) || isLoopback(peer.ip)) continue;
    const set = peers.get(local.port) ?? new Set();
    if (set.size < 32) set.add(peer.ip);
    peers.set(local.port, set);
  }
  return listening.map((l) => {
    const set = l.protocol === 'tcp' ? peers.get(l.port) : undefined;
    return set?.size ? { ...l, peers: [...set].sort() } : l;
  });
}

/* ----------------------------------------------------------- firewall */

export const nftArgv = ['nft', '-j', 'list', 'ruleset'];
export const iptablesArgv = ['iptables-save', '-t', 'filter'];

export type Rule = FirewallSummary['rules'][number];
export const maxRules = 300;
const hooks: Record<string, Rule['direction']> = { input: 'in', forward: 'in', output: 'out' };

function nftValue(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  const o = obj(value);
  const prefix = obj(o?.prefix);
  if (prefix) return `${nftValue(prefix.addr)}/${nftValue(prefix.len)}`;
  if (Array.isArray(o?.range)) return o.range.map(nftValue).join('-');
  if (Array.isArray(o?.set)) return o.set.map(nftValue).filter(Boolean).join(',');
  if (Array.isArray(value)) return value.map(nftValue).filter(Boolean).join(',');
}

/** Rule comments are free text (often credentials or names): they never leave the host. */
function nftRule(chain: string, direction: Rule['direction'], expr: unknown[]): Rule | undefined {
  let action: Rule['action'] | undefined;
  let from = 'any';
  let to = 'any';
  let port = 'any';
  let proto: string | undefined;
  const notes: string[] = [];
  for (const item of expr.map(obj)) {
    if (!item) continue;
    if ('accept' in item) action = 'allow';
    if ('drop' in item || 'reject' in item) action = 'deny';
    const match = obj(item.match);
    if (!match) continue;
    const left = obj(match.left);
    const payload = obj(left?.payload);
    const right = nftValue(match.right)?.slice(0, 60);
    const negate = match.op === '!=' ? '!' : '';
    if (!right) continue;
    if (payload?.field === 'saddr') from = negate + right;
    else if (payload?.field === 'daddr') to = negate + right;
    else if (payload?.field === 'dport') {
      port = negate + right;
      proto = str(payload.protocol, 8);
    } else if (obj(left?.meta)?.key === 'l4proto') proto = right;
    else if (obj(left?.meta)?.key === 'iifname') notes.push(`in ${right}`);
    else if (obj(left?.ct)?.key === 'state') notes.push(`ct ${right}`);
  }
  if (!action) return;
  if (proto && port !== 'any') port = `${port}/${proto}`;
  else if (proto) port = `any/${proto}`;
  return { chain, direction, action, from, to, port, note: notes.join(' · ').slice(0, 80) || undefined };
}

/**
 * `nft -j list ruleset` → rule summaries for base chains hooked on input, forward and output (rules inside chains
 * they jump to are not followed). A drop policy becomes a final "default policy" deny.
 */
export function parseNft(stdout: string): FirewallSummary | undefined {
  let items: unknown[];
  try {
    const root = obj(JSON.parse(stdout));
    if (!Array.isArray(root?.nftables)) return;
    items = root.nftables;
  } catch {
    return;
  }
  const chains = new Map<string, { name: string; direction: Rule['direction']; policy?: string }>();
  const rules: Rule[] = [];
  for (const item of items.map(obj)) {
    const chain = obj(item?.chain);
    const hook = str(chain?.hook);
    const direction = hook ? hooks[hook] : undefined;
    if (chain && direction) {
      const name = `${str(chain.family)} ${str(chain.table)} ${str(chain.name)}`;
      chains.set(name, {
        name: `${str(chain.table)}/${str(chain.name)}`.slice(0, 64),
        direction,
        policy: str(chain.policy),
      });
    }
    const rule = obj(item?.rule);
    const base = rule && chains.get(`${str(rule.family)} ${str(rule.table)} ${str(rule.chain)}`);
    if (rule && base && Array.isArray(rule.expr) && rules.length < maxRules) {
      const summary = nftRule(base.name, base.direction, rule.expr);
      if (summary) rules.push(summary);
    }
  }
  for (const chain of chains.values()) {
    if (chain.policy === 'drop' && rules.length < maxRules)
      rules.push({
        chain: chain.name,
        direction: chain.direction,
        action: 'deny',
        from: 'any',
        to: 'any',
        port: 'any',
        note: 'default policy',
      });
  }
  return { backend: 'nft', rules };
}

const builtin: Record<string, Rule['direction']> = { INPUT: 'in', FORWARD: 'in', OUTPUT: 'out' };
const targets: Record<string, Rule['action']> = { ACCEPT: 'allow', DROP: 'deny', REJECT: 'deny' };

/** `iptables-save -t filter` → rule summaries for the built-in INPUT, FORWARD and OUTPUT chains. */
export function parseIptables(stdout: string): FirewallSummary | undefined {
  if (!/^\*filter$/m.test(stdout)) return;
  const rules: Rule[] = [];
  const policies: Rule[] = [];
  for (const line of stdout.split('\n')) {
    const policy = /^:(INPUT|FORWARD|OUTPUT) (DROP|REJECT)\b/.exec(line);
    const direction = policy?.[1] ? builtin[policy[1]] : undefined;
    if (policy?.[1] && direction)
      policies.push({
        chain: policy[1],
        direction,
        action: 'deny',
        from: 'any',
        to: 'any',
        port: 'any',
        note: 'default policy',
      });
    const words = line.match(/"[^"]*"|\S+/g) ?? [];
    const chain = words[1] ?? '';
    if (words[0] !== '-A' || !builtin[chain] || rules.length >= maxRules) continue;
    const rule: Rule = {
      chain,
      direction: builtin[chain] ?? 'in',
      action: 'allow',
      from: 'any',
      to: 'any',
      port: 'any',
    };
    let proto: string | undefined;
    let target: string | undefined;
    const notes: string[] = [];
    for (let i = 2; i < words.length; i++) {
      const negate = words[i] === '!' ? '!' : '';
      if (negate) i++;
      const flag = words[i];
      const value = words[i + 1]?.replace(/^"|"$/g, '').slice(0, 60);
      if (!value) continue;
      if (flag === '-s') rule.from = negate + value;
      else if (flag === '-d') rule.to = negate + value;
      else if (flag === '-p') proto = value;
      else if (flag === '--dport' || flag === '--dports') rule.port = negate + value.replace(/:/g, '-');
      else if (flag === '-i') notes.push(`in ${value}`);
      else if (flag === '--state' || flag === '--ctstate') notes.push(`ct ${value.toLowerCase()}`);
      else if (flag === '-j') target = value;
      else continue;
      i++;
    }
    const action = target ? targets[target] : undefined;
    if (!action) continue;
    rule.action = action;
    if (proto) rule.port = `${rule.port}/${proto}`;
    if (notes.length) rule.note = notes.join(' · ').slice(0, 80);
    rules.push(rule);
  }
  return { backend: 'iptables', rules: [...rules, ...policies].slice(0, maxRules) };
}

/* ------------------------------------------------------------ journal */

/** Only these fields leave journald: never _CMDLINE, _EXE or environment-bearing fields. */
export const journalArgv = (since: Date) => [
  'journalctl',
  '--priority=warning',
  `--since=@${Math.floor(since.getTime() / 1000)}`,
  '--output=json',
  '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER',
  '--lines=200',
  '--no-pager',
  '--quiet',
];

/** An `Authorization` header or field: the whole value goes (Basic, Bearer, Digest, anything), to the end of the line. */
const authorizationValue = /(\bauthorization"?\s*[:=]\s*)[^\r\n]+/gi;
/** `scheme://user:pass@host` → `scheme://•••@host`. */
const urlUserinfo = /(\b[a-z][\w+.-]*:\/\/)[^\s/@]+@/gi;

/**
 * Masks secrets with the server's rules (actions/redact.ts: `key=value`, `key: value`, JSON keys, `Bearer …`), plus
 * any Authorization value in full and URL credentials, then turns control characters (newlines too) into spaces.
 */
export function scrub(message: string) {
  return redact(message.replace(authorizationValue, '$1•••').replace(urlUserinfo, '$1•••@'))
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
}

function journalMessage(value: unknown) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((b) => typeof b === 'number')) return Buffer.from(value).toString('utf8');
}

export function parseJournal(stdout: string): JournalLine[] {
  return jsonLines(stdout)
    .flatMap((row) => {
      const micros = Number(row.__REALTIME_TIMESTAMP);
      const cursor = str(row.__CURSOR, 512);
      const message = journalMessage(row.MESSAGE);
      const priority = Number(row.PRIORITY);
      if (
        !cursor ||
        !message ||
        !Number.isFinite(micros) ||
        !Number.isInteger(priority) ||
        priority < 0 ||
        priority > 7
      )
        return [];
      const text = scrub(message).slice(0, 500);
      if (!text) return [];
      return [
        {
          id: createHash('sha256').update(cursor).digest('hex').slice(0, 32),
          time: new Date(Math.floor(micros / 1000)).toISOString(),
          priority,
          unit: str(row._SYSTEMD_UNIT) ?? str(row.SYSLOG_IDENTIFIER),
          message: text,
        },
      ];
    })
    .slice(-200);
}

/* -------------------------------------------------------------- smart */

export const smartScanArgv = ['smartctl', '--scan', '--json'];
/** `-n standby` leaves sleeping disks asleep (they are skipped this round). */
export const smartArgv = (device: { name: string; type: string }) => [
  'smartctl',
  '--json',
  '--all',
  '-n',
  'standby',
  '-d',
  device.type,
  device.name,
];

export function parseSmartScan(stdout: string): { name: string; type: string }[] {
  try {
    const devices = obj(JSON.parse(stdout))?.devices;
    if (!Array.isArray(devices)) return [];
    return devices
      .flatMap((d) => {
        const name = str(obj(d)?.name, 64);
        const type = str(obj(d)?.type, 32);
        return name && type && /^\/dev\/[\w/.-]+$/.test(name) && /^[\w,+-]+$/.test(type) ? [{ name, type }] : [];
      })
      .slice(0, 32);
  } catch {
    return [];
  }
}

export function parseSmart(device: string, stdout: string): SmartDisk | undefined {
  let root: Json | undefined;
  try {
    root = obj(JSON.parse(stdout));
  } catch {
    return;
  }
  if (!root || (!obj(root.smart_status) && !root.model_name)) return;
  const attributes = obj(root.ata_smart_attributes)?.table;
  const raw = (id: number) =>
    Array.isArray(attributes) ? count(obj(obj(attributes.map(obj).find((a) => a?.id === id))?.raw)?.value) : undefined;
  const nvme = obj(root.nvme_smart_health_information_log);
  const passed = obj(root.smart_status)?.passed;
  return {
    device,
    model: str(root.model_name),
    sizeBytes: count(obj(root.user_capacity)?.bytes),
    passed: typeof passed === 'boolean' ? passed : undefined,
    reallocated: raw(5),
    pending: raw(197),
    mediaErrors: count(nvme?.media_errors),
    tempC: celsius(obj(root.temperature)?.current),
    powerOnHours: count(obj(root.power_on_time)?.hours),
  };
}
