import type { MetricsReader } from './metrics';
import {
  type AgentReport,
  type Container,
  type FirewallSummary,
  fitReport,
  type JournalLine,
  type Listening,
  type SmartDisk,
  type Source,
} from './report';
import type { Run, RunResult } from './run';
import {
  addPeers,
  dockerArgv,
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

export interface CollectOptions {
  hostId: string;
  hostname?: string;
  intervalSeconds: number;
  /** Journal lines since this time (the last successful send). */
  since: Date;
  now: Date;
  /** CPU, memory, load, uptime and file systems. Created once and reused: it keeps the last CPU sample. */
  metrics?: MetricsReader;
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

async function containers(run: Run): Read<Container[]> {
  const docker = await run(dockerArgv);
  return ran(docker) ? parseDocker(docker.stdout) : reason(docker);
}

async function sockets(run: Run): Read<Listening[]> {
  const [listening, established] = await Promise.all([run(listeningArgv), run(establishedArgv)]);
  if (!ran(listening)) return reason(listening);
  return addPeers(parseListening(listening.stdout), ran(established) ? established.stdout : '');
}

async function firewall(run: Run): Read<FirewallSummary> {
  const nft = await run(nftArgv);
  const fromNft = ran(nft) ? parseNft(nft.stdout) : undefined;
  if (fromNft?.rules.length) return fromNft;
  const iptables = await run(iptablesArgv);
  const fromIptables = ran(iptables) ? parseIptables(iptables.stdout) : undefined;
  return fromIptables ?? fromNft ?? `nft ${reason(nft)}, iptables ${reason(iptables)}`;
}

async function journal(run: Run, since: Date): Read<JournalLine[]> {
  const result = await run(journalArgv(since));
  return ran(result) ? parseJournal(result.stdout) : reason(result);
}

async function disks(run: Run): Read<SmartDisk[]> {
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
  const metrics = options.metrics;
  const [docker, listening, fw, lines, smart, usage] = await Promise.all([
    isolate(() => containers(run)),
    isolate(() => sockets(run)),
    isolate(() => firewall(run)),
    isolate(() => journal(run, options.since)),
    isolate(() => disks(run)),
    metrics ? isolate(metrics) : undefined,
  ]);
  return fitReport({
    hostId: options.hostId,
    hostname: options.hostname,
    at: options.now.toISOString(),
    agent: agentVersion,
    intervalSeconds: options.intervalSeconds,
    containers: keep('docker', docker),
    listening: keep('sockets', listening),
    firewall: keep('firewall', fw),
    journal: keep('journal', lines),
    disks: keep('smart', smart),
    metrics: keep('metrics', usage),
    skipped: skipped.length ? skipped : undefined,
  });
}
