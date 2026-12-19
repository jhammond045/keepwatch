import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
  alfStateArgv,
  alfStealthArgv,
  darwinFirewall,
  diskInfoArgv,
  diskListArgv,
  logArgv,
  lsofEstablishedArgv,
  lsofListeningArgv,
  lsofPeers,
  parseAlf,
  parseDiskInfo,
  parseDiskList,
  parseLsofListening,
  parsePfRules,
  parseUnifiedLog,
  pfEnabled,
  pfInfoArgv,
  pfRulesArgv,
} from './darwin';
import type { MetricsReader } from './metrics';
import {
  type AgentReport,
  type Container,
  type FirewallSummary,
  fitReport,
  type HostMetrics,
  type JournalLine,
  type Listening,
  type SmartDisk,
  type Source,
} from './report';
import type { Platform, Run, RunResult } from './run';
import {
  addPeers,
  dockerArgvFor,
  establishedArgv,
  iptablesArgv,
  journalArgv,
  listeningArgv,
  nftArgv,
  parseDocker,
  parseIptables,
  parseJournal,
  parseListening,
  parseNft,
  parseSmart,
  parseSmartScan,
  smartArgv,
  smartScanArgv,
} from './sources';

export const agentVersion = '0.1.0';

/**
 * Local interface names, addresses and MACs. Skips loopback and veth pairs (short-lived Docker plumbing, not host
 * identities), keeps at most 64 addresses, and never throws: an unreadable list is simply left out.
 */
export function hostInterfaces(
  read: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
): AgentReport['interfaces'] {
  try {
    const records: NonNullable<AgentReport['interfaces']> = [];
    for (const [name, addresses] of Object.entries(read())) {
      if (!name || name.length > 128 || /^veth[a-f0-9]+$/i.test(name)) continue;
      for (const { address, internal, mac } of addresses ?? []) {
        if (internal || !isIP(address)) continue;
        const validMac = /^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(mac) && mac !== '00:00:00:00:00:00';
        records.push({ name, ip: address, mac: validMac ? mac.toUpperCase() : undefined });
        if (records.length === 64) return records;
      }
    }
    return records;
  } catch {
    return undefined;
  }
}

export interface CollectOptions {
  hostId: string;
  hostname?: string;
  intervalSeconds: number;
  /** Journal lines since this time (the last successful send). */
  since: Date;
  now: Date;
  /** CPU, memory, load, uptime and file systems. Created once and reused: it keeps the last CPU sample. */
  metrics?: MetricsReader;
  /** Which commands to run. Linux unless set. */
  platform?: Platform;
  /** Reads local interfaces. `hostInterfaces` unless set (tests pass a fake). */
  interfaces?: () => AgentReport['interfaces'];
  /** Ask docker for each Compose project's folder too (`inventory.compose_dirs`). */
  composeDirs?: boolean;
  /** The inventory to carry (see `InventorySchedule.attach`), if any. */
  inventory?: AgentReport['inventory'];
}

type Skip = { source: Source; reason: string };

type Ran = Extract<RunResult, { ok: true }>;
/** Ran and exited 0. smartctl reports disk state in its exit bits, so it passes `anyExit`. */
const ran = (result: RunResult, anyExit = false): result is Ran => result.ok && (anyExit || result.code === 0);
const reason = (result: RunResult) =>
  result.ok ? (result.code ? `exit ${result.code}` : 'unreadable output') : result.reason;

/** A source's data, or why it couldn't be read. */
type Read<T> = Promise<T | string>;

/** Runs one source; anything it throws becomes a skip reason, so one source can't sink the report. */
const isolate = async <T>(read: () => Read<T>): Read<T> => {
  try {
    return await read();
  } catch {
    return 'failed';
  }
};

/** A runner that never throws, whatever the one it wraps does. */
const safe =
  (run: Run): Run =>
  async (argv) => {
    try {
      return await run(argv);
    } catch {
      return { ok: false, reason: 'cannot run' };
    }
  };

async function containers(run: Run, composeDirs?: boolean): Read<Container[]> {
  const docker = await run(dockerArgvFor(composeDirs));
  return ran(docker) ? parseDocker(docker.stdout) : reason(docker);
}

interface Sources {
  sockets(): Read<Listening[]>;
  firewall(): Read<FirewallSummary>;
  journal(since: Date, now: Date): Read<JournalLine[]>;
  disks(): Read<SmartDisk[]>;
}

/** smartctl: a scan, then each device. */
async function smart(run: Run): Promise<SmartDisk[] | string> {
  const scan = await run(smartScanArgv);
  if (!ran(scan, true)) return reason(scan);
  const results = await Promise.all(
    parseSmartScan(scan.stdout).map(async (device) => {
      const result = await run(smartArgv(device));
      return ran(result, true) ? parseSmart(device.name, result.stdout) : undefined;
    }),
  );
  return results.filter((disk) => disk !== undefined);
}

const linux = (run: Run): Sources => ({
  async sockets() {
    const [listening, established] = await Promise.all([run(listeningArgv), run(establishedArgv)]);
    if (!ran(listening)) return reason(listening);
    return addPeers(parseListening(listening.stdout), ran(established) ? established.stdout : '');
  },
  async firewall() {
    const nft = await run(nftArgv);
    const fromNft = ran(nft) ? parseNft(nft.stdout) : undefined;
    if (fromNft?.rules.length) return fromNft;
    const iptables = await run(iptablesArgv);
    const fromIptables = ran(iptables) ? parseIptables(iptables.stdout) : undefined;
    return fromIptables ?? fromNft ?? `nft ${reason(nft)}, iptables ${reason(iptables)}`;
  },
  async journal(since) {
    const journal = await run(journalArgv(since));
    return ran(journal) ? parseJournal(journal.stdout) : reason(journal);
  },
  disks: () => smart(run),
});

/** lsof exits 1 when nothing matches. */
const lsofRan = (result: RunResult): result is Ran => result.ok && (result.code === 0 || result.code === 1);

const darwin = (run: Run): Sources => ({
  async sockets() {
    const [listening, established] = await Promise.all([run(lsofListeningArgv), run(lsofEstablishedArgv)]);
    if (!lsofRan(listening)) return reason(listening);
    return addPeers(parseLsofListening(listening.stdout), lsofRan(established) ? lsofPeers(established.stdout) : '');
  },
  async firewall() {
    const [info, state, stealth] = await Promise.all([run(pfInfoArgv), run(alfStateArgv), run(alfStealthArgv)]);
    // pfctl needs root. Its rules only count when pf is enabled.
    let pf: ReturnType<typeof parsePfRules> | undefined;
    if (ran(info) && pfEnabled(info.stdout)) {
      const rules = await run(pfRulesArgv);
      pf = ran(rules) ? parsePfRules(rules.stdout) : undefined;
    }
    const alf = ran(state) ? parseAlf(state.stdout, ran(stealth) ? stealth.stdout : '') : undefined;
    return darwinFirewall(pf, alf) ?? `pfctl ${reason(info)}, socketfilterfw ${reason(state)}`;
  },
  async journal(since, now) {
    const log = await run(logArgv(since, now));
    return ran(log) ? parseUnifiedLog(log.stdout) : reason(log);
  },
  async disks() {
    // smartctl when installed (Homebrew), else diskutil's SMART status.
    const fromSmart = await smart(run);
    if (typeof fromSmart !== 'string' && fromSmart.length) return fromSmart;
    const list = await run(diskListArgv);
    if (!ran(list))
      return typeof fromSmart === 'string' ? `smartctl ${fromSmart}, diskutil ${reason(list)}` : reason(list);
    const disks = await Promise.all(
      parseDiskList(list.stdout).map(async (disk) => {
        const info = await run(diskInfoArgv(disk));
        return ran(info) ? parseDiskInfo(info.stdout) : undefined;
      }),
    );
    return disks.filter((disk) => disk !== undefined);
  },
});

/**
 * Reads every source (in parallel, each bounded by the runner) and builds one report under the size cap. Never
 * throws: a source that fails or throws is listed under `skipped` and the others are still sent.
 */
export async function collect(unsafeRun: Run, options: CollectOptions): Promise<AgentReport> {
  const run = safe(unsafeRun);
  const skipped: Skip[] = [];
  const keep = <T>(source: Source, value: T | string | undefined) => {
    if (typeof value !== 'string') return value;
    skipped.push({ source, reason: value.slice(0, 120) });
    return undefined;
  };
  const sources = options.platform === 'darwin' ? darwin(run) : linux(run);
  const metrics = options.metrics;
  const [docker, sockets, firewall, journal, disks, usage] = await Promise.all([
    isolate(() => containers(run, options.composeDirs)),
    isolate(() => sources.sockets()),
    isolate(() => sources.firewall()),
    isolate(() => sources.journal(options.since, options.now)),
    isolate(() => sources.disks()),
    metrics ? isolate(metrics) : undefined,
  ]);
  // Metrics can be partly there: what was read is sent, and why the rest is missing goes under `skipped`.
  const { metrics: hostMetrics, skipped: metricsSkipped } =
    typeof usage === 'string' ? { skipped: usage } : (usage ?? {});
  return fitReport({
    hostId: options.hostId,
    hostname: options.hostname,
    interfaces: (options.interfaces ?? hostInterfaces)(),
    at: options.now.toISOString(),
    agent: agentVersion,
    intervalSeconds: options.intervalSeconds,
    containers: keep('docker', docker),
    listening: keep('sockets', sockets),
    firewall: keep('firewall', firewall),
    journal: keep('journal', journal),
    disks: keep('smart', disks),
    metrics: keep<HostMetrics>('metrics', metricsSkipped) ?? hostMetrics,
    skipped: skipped.length ? skipped : undefined,
    inventory: options.inventory,
  });
}
