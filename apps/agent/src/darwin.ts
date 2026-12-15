/**
 * Pure parsers for macOS: lsof for sockets, pf and the Application Firewall, the unified log and diskutil. Like
 * sources.ts, nothing here runs a command, and anything that could carry a secret is never requested or is dropped.
 */
import { createHash } from 'node:crypto';
import type { FirewallSummary, JournalLine, Listening, Protocol, SmartDisk } from './report';
import { endpoint, groupListening, jsonLines, maxRules, processName, type Rule, scrub, str } from './sources';

/* ------------------------------------------------------------ sockets */

/** TCP listeners and bound UDP sockets: command name (`+c 0`: not cut at 9 characters), protocol and address. */
export const lsofListeningArgv = ['lsof', '-nP', '+c', '0', '-iTCP', '-sTCP:LISTEN', '-iUDP', '-F', 'cPn'];
export const lsofEstablishedArgv = ['lsof', '-nP', '-iTCP', '-sTCP:ESTABLISHED', '-F', 'n'];

/** `lsof -F cPn` → one entry per protocol + port + process. Connected UDP sockets (`a->b`) and `*:*` are skipped. */
export function parseLsofListening(stdout: string): Listening[] {
  const sockets: Parameters<typeof groupListening>[0] = [];
  let command: string | undefined;
  let protocol: Protocol | undefined;
  for (const line of stdout.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') command = undefined;
    else if (field === 'c') command = processName(value.slice(0, 64));
    else if (field === 'f') protocol = undefined;
    else if (field === 'P') protocol = value === 'TCP' ? 'tcp' : value === 'UDP' ? 'udp' : undefined;
    else if (field === 'n' && protocol && !value.includes('->')) {
      const local = endpoint(value);
      if (local) sockets.push({ protocol, local, process: command });
    }
  }
  return groupListening(sockets);
}

/** `lsof -F n` established connections (`nLOCAL->PEER`) → `LOCAL PEER` lines, the shape `addPeers` reads. */
export function lsofPeers(stdout: string) {
  return stdout
    .split('\n')
    .flatMap((line) => {
      const match = /^n(\S+)->(\S+)$/.exec(line);
      return match ? [`${match[1]} ${match[2]}`] : [];
    })
    .join('\n');
}

/* ----------------------------------------------------------- firewall */

export const pfInfoArgv = ['pfctl', '-s', 'info'];
export const pfRulesArgv = ['pfctl', '-s', 'rules'];
export const alfStateArgv = ['socketfilterfw', '--getglobalstate'];
export const alfStealthArgv = ['socketfilterfw', '--getstealthmode'];

export const pfEnabled = (info: string) => /^Status: Enabled\b/m.test(info);

const portOps = new Set(['=', '!=', '<', '>', '<=', '>=', '<>', '><', ':']);

/**
 * `pfctl -s rules` → summaries of the main ruleset's pass and block rules (rules inside anchors are not followed).
 * Labels are free text and never leave the host. A rule without `in` or `out` applies both ways.
 */
export function parsePfRules(stdout: string): Rule[] {
  const rules: Rule[] = [];
  for (const line of stdout.split('\n')) {
    const words = line.match(/"[^"]*"|\S+/g) ?? [];
    const action = words[0] === 'pass' ? 'allow' : words[0] === 'block' ? 'deny' : undefined;
    if (!action || rules.length >= maxRules) continue;
    let i = 1;
    /** One value: `x`, `! x` or `{ a b }`. */
    const value = () => {
      const negate = words[i] === '!' ? '!' : '';
      if (negate) i++;
      if (words[i] !== '{') return negate + (words[i++] ?? '');
      const list: string[] = [];
      for (i++; i < words.length && words[i] !== '}'; i++) list.push(words[i]?.replace(/,$/, '') ?? '');
      i++;
      return negate + list.join(',');
    };
    const port = () => {
      const op = words[i] && portOps.has(words[i] as string) ? words[i++] : undefined;
      const v = value();
      return op && op !== '=' ? `${op}${v}` : v;
    };
    let direction: Rule['direction'] | undefined;
    let proto: string | undefined;
    let from = 'any';
    let to = 'any';
    let dport = 'any';
    const notes: string[] = [];
    while (i < words.length) {
      const word = words[i++];
      if (word === 'in' || word === 'out') direction ??= word;
      else if (word === 'on') notes.push(`on ${value()}`);
      else if (word === 'proto') proto = value();
      else if (word === 'from') {
        from = value();
        // The source port is read past, not sent.
        if (words[i] === 'port') {
          i++;
          port();
        }
      } else if (word === 'to') {
        to = value();
        if (words[i] === 'port') {
          i++;
          dport = port();
        }
      } else if (word === 'label' || word === 'tag' || word === 'tagged') i++;
    }
    if (!direction) notes.push('in and out');
    const clip = (text: string) => text.slice(0, 60);
    rules.push({
      chain: 'pf',
      direction: direction ?? 'in',
      action,
      from: clip(from),
      to: clip(to),
      port: clip(proto ? `${dport}/${proto}` : dport),
      note: notes.join(' · ').slice(0, 80) || undefined,
    });
  }
  return rules;
}

/**
 * Application Firewall state (`socketfilterfw --getglobalstate`): 0 off, 1 on (signed and allowed apps may accept
 * connections), 2 block all. Becomes one inbound deny rule when on.
 */
export function parseAlf(state: string, stealth = ''): Rule[] | undefined {
  const value = /\(State = (\d)\)/.exec(state)?.[1] ?? (/\bdisabled\b/i.test(state) ? '0' : undefined);
  if (value === undefined) return;
  if (value === '0') return [];
  const notes = [value === '2' ? 'application firewall, block all' : 'application firewall, allowed apps only'];
  if (/stealth mode is on/i.test(stealth)) notes.push('stealth');
  return [
    { chain: 'alf', direction: 'in', action: 'deny', from: 'any', to: 'any', port: 'any', note: notes.join(' · ') },
  ];
}

/** pf rules when pf is enabled (needs root), plus the Application Firewall. */
export function darwinFirewall(pf: Rule[] | undefined, alf: Rule[] | undefined): FirewallSummary | undefined {
  if (pf) return { backend: 'pf', rules: [...pf, ...(alf ?? [])].slice(0, maxRules) };
  if (alf) return { backend: 'alf', rules: alf };
}

/* ---------------------------------------------------------------- log */

/** At most the last two minutes: macOS logs hundreds of errors a minute, and the report keeps only 200 lines. */
export const logWindowMs = 2 * 60_000;

/** Errors and faults since `since` (at most two minutes back), without backtraces. Only the listed fields are read. */
export const logArgv = (since: Date, now: Date) => [
  'log',
  'show',
  '--start',
  `@${Math.floor(Math.max(since.getTime(), now.getTime() - logWindowMs) / 1000)}`,
  '--predicate',
  'messageType == error OR messageType == fault',
  '--style',
  'ndjson',
  '--no-backtrace',
  '--no-pager',
];

const logPriority: Record<string, number> = { Fault: 2, Error: 3 };

/** `2026-10-15 10:58:00.123456-0700` → ISO time. */
function logTime(value: string | undefined) {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d{1,3})?\d*([+-]\d{2})(\d{2})$/.exec(value ?? '');
  if (!match) return;
  const time = Date.parse(`${match[1]}T${match[2]}${match[3] ?? ''}${match[4]}:${match[5]}`);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** `log show --style ndjson` → journal lines. The unit is the subsystem, else the process file name (never its path). */
export function parseUnifiedLog(stdout: string): JournalLine[] {
  return jsonLines(stdout)
    .flatMap((row) => {
      const priority = logPriority[String(row.messageType)];
      const time = logTime(str(row.timestamp, 40));
      const message = str(row.eventMessage, 4096);
      if (priority === undefined || !time || !message) return [];
      const text = scrub(message).slice(0, 500);
      if (!text) return [];
      const key = [row.bootUUID, row.machTimestamp, row.threadID, row.processID].map(String).join('|');
      const process = str(row.processImagePath, 1024)?.split('/').at(-1);
      return [
        {
          id: createHash('sha256').update(key).digest('hex').slice(0, 32),
          time,
          priority,
          unit: str(row.subsystem) ?? str(process),
          message: text,
        },
      ];
    })
    .slice(-200);
}

/* -------------------------------------------------------------- disks */

/** Physical whole disks only; APFS containers and disk images are synthesized or virtual. */
export const diskListArgv = ['diskutil', 'list', '-plist', 'physical'];
export const diskInfoArgv = (disk: string) => ['diskutil', 'info', '-plist', disk];

/** A top-level string, integer or boolean from a plist. Enough for diskutil's flat dictionaries. */
function plistValue(xml: string, key: string): string | number | boolean | undefined {
  const match = new RegExp(`<key>${key}</key>\\s*<(string|integer|true|false)\\s*/?>(?:([^<]*)</\\1>)?`).exec(xml);
  if (!match) return;
  if (match[1] === 'true' || match[1] === 'false') return match[1] === 'true';
  if (match[1] === 'integer') return Number(match[2]);
  return match[2];
}

export function parseDiskList(xml: string): string[] {
  const array = /<key>WholeDisks<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1] ?? '';
  return [...array.matchAll(/<string>(disk\d+)<\/string>/g)].map((m) => m[1] as string).slice(0, 32);
}

const smartStatus: Record<string, boolean> = { Verified: true, Failing: false };

/** `diskutil info -plist diskN` → model, size and SMART status. No serial numbers or volume names. */
export function parseDiskInfo(xml: string): SmartDisk | undefined {
  const id = plistValue(xml, 'DeviceIdentifier');
  if (typeof id !== 'string' || !/^disk\d+$/.test(id) || plistValue(xml, 'VirtualOrPhysical') === 'Virtual') return;
  const size = plistValue(xml, 'TotalSize') ?? plistValue(xml, 'Size');
  const model = plistValue(xml, 'MediaName');
  const smart = plistValue(xml, 'SMARTStatus');
  return {
    device: `/dev/${id}`,
    model: typeof model === 'string' ? model.trim().slice(0, 128) || undefined : undefined,
    sizeBytes: typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : undefined,
    passed: typeof smart === 'string' ? smartStatus[smart] : undefined,
  };
}
