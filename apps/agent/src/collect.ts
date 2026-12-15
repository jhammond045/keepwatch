import type { MetricsReader } from './metrics';
import { type AgentReport, type FirewallSummary, fitReport, type SmartDisk, type Source } from './report';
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

async function firewall(run: Run): Promise<FirewallSummary | string> {
  const nft = await run(nftArgv);
  const fromNft = ran(nft) ? parseNft(nft.stdout) : undefined;
  if (fromNft?.rules.length) return fromNft;
  const iptables = await run(iptablesArgv);
  const fromIptables = ran(iptables) ? parseIptables(iptables.stdout) : undefined;
  return fromIptables ?? fromNft ?? `nft ${reason(nft)}, iptables ${reason(iptables)}`;
}

async function disks(run: Run): Promise<SmartDisk[] | string> {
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

/** Reads every source (in parallel, each bounded by the runner) and builds one report under the size cap. */
export async function collect(run: Run, options: CollectOptions): Promise<AgentReport> {
  const skipped: Skip[] = [];
  const skip = (source: Source, reason: string) => {
    skipped.push({ source, reason: reason.slice(0, 120) });
    return undefined;
  };
  const [docker, listening, established, fw, journal, smart, usage] = await Promise.all([
    run(dockerArgv),
    run(listeningArgv),
    run(establishedArgv),
    firewall(run),
    run(journalArgv(options.since)),
    disks(run),
    options.metrics?.(),
  ]);
  const sockets = ran(listening)
    ? addPeers(parseListening(listening.stdout), ran(established) ? established.stdout : '')
    : skip('sockets', reason(listening));
  return fitReport({
    hostId: options.hostId,
    hostname: options.hostname,
    at: options.now.toISOString(),
    agent: agentVersion,
    intervalSeconds: options.intervalSeconds,
    containers: ran(docker) ? parseDocker(docker.stdout) : skip('docker', reason(docker)),
    listening: sockets,
    firewall: typeof fw === 'string' ? skip('firewall', fw) : fw,
    journal: ran(journal) ? parseJournal(journal.stdout) : skip('journal', reason(journal)),
    disks: typeof smart === 'string' ? skip('smart', smart) : smart,
    metrics: typeof usage === 'string' ? skip('metrics', usage) : usage,
    skipped: skipped.length ? skipped : undefined,
  });
}
