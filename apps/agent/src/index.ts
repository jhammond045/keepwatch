#!/usr/bin/env bun
/**
 * keepwatch-agent: reads this Linux or macOS host (read-only) and pushes a report to Keepwatch every interval.
 *
 *   keepwatch-agent           run forever
 *   keepwatch-agent --once    collect and send one report
 *   keepwatch-agent --print   collect one report and print it (nothing is sent; needs only KEEPWATCH_HOST_ID)
 */
import { hostname } from 'node:os';
import { collect } from './collect';
import { type AgentConfig, loadConfig, loadInventory, loadTools } from './config';
import { type InventoryConfig, InventorySchedule, type RootCommits, scanInventory } from './inventory';
import { metricsFor } from './metrics';
import type { AgentReport } from './report';
import { commandRunner, currentPlatform, type Run, resolveTool, type ToolPaths } from './run';

const platform = currentPlatform();

/** The runner and usage reader for this host. As root, macOS tools outside the system directories need a safe path. */
function host(tools: ToolPaths) {
  const trust = { root: process.getuid?.() === 0, paths: tools };
  const run = commandRunner(undefined, undefined, (command) => resolveTool(command, undefined, platform, trust));
  return { run, metrics: metricsFor(platform, run) };
}
type Host = ReturnType<typeof host>;
/** Never look further back than this for journal lines (e.g. after the server was unreachable). */
const maxJournalLookback = 3600 * 1000;

/** Posts one report. `resend`: the server didn't know the inventory hash it got and wants the whole inventory. */
export async function sendReport(config: AgentConfig, report: AgentReport, fetcher: typeof fetch = fetch) {
  const response = await fetcher(`${config.url}/api/agent/report`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  return { status: response.status, resend: response.headers.get('keepwatch-inventory') === 'resend' };
}

export async function send(config: AgentConfig, report: AgentReport, fetcher: typeof fetch = fetch) {
  return (await sendReport(config, report, fetcher)).status;
}

/** The inventory schedule for this config, or undefined when inventory is off. */
function inventoryFor(config: InventoryConfig | undefined, run: Run) {
  if (!config || (!config.units && !config.roots)) return;
  const git = resolveTool('git', undefined, platform);
  const cache: RootCommits = new Map();
  const uid = process.getuid?.() ?? -1;
  return new InventorySchedule(() =>
    scanInventory({ run, config, platform, uid, git: typeof git === 'string' ? git : undefined, cache }),
  );
}

async function once(
  config: AgentConfig,
  since: Date,
  { run, metrics }: Host,
  extra: { composeDirs?: boolean; inventory?: InventorySchedule } = {},
) {
  const now = new Date();
  extra.inventory?.tick(now.getTime());
  const inventory = extra.inventory?.attach(now.getTime());
  // collect() isolates each source; this is a last guard so one bad round can't stop the loop.
  const report = await collect(run, {
    hostId: config.hostId,
    hostname: hostname().slice(0, 128),
    intervalSeconds: config.intervalSeconds,
    since,
    now,
    metrics,
    platform,
    composeDirs: extra.composeDirs,
    inventory,
  }).catch(() => undefined);
  if (!report) {
    console.error('keepwatch-agent: could not collect a report');
    return;
  }
  try {
    const { status, resend } = await sendReport(config, report);
    if (status >= 200 && status < 300) {
      extra.inventory?.sent(report.inventory, now.getTime());
      if (resend) extra.inventory?.resend();
      return now;
    }
    console.error(`keepwatch-agent: server answered ${status}`);
  } catch {
    console.error('keepwatch-agent: cannot reach the Keepwatch server');
  }
}

async function main(args: string[]) {
  // macOS only: on Linux the config's `tools` is never read, so a bad entry there can't stop the agent.
  const reader = host(loadTools(process.env, undefined, undefined, platform));
  const { run, metrics } = reader;
  const inventoryConfig = loadInventory(process.env, undefined, undefined, platform);
  const extra = { composeDirs: inventoryConfig?.composeDirs, inventory: inventoryFor(inventoryConfig, run) };
  if (args[0] === '--print') {
    const hostId = process.env.KEEPWATCH_HOST_ID ?? hostname();
    const now = new Date();
    const since = new Date(now.getTime() - 3600 * 1000);
    extra.inventory?.tick();
    await extra.inventory?.settle();
    const report = await collect(run, {
      hostId,
      intervalSeconds: 60,
      since,
      now,
      metrics,
      platform,
      composeDirs: extra.composeDirs,
      inventory: extra.inventory?.attach(),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const config = loadConfig();
  let since = new Date(Date.now() - config.intervalSeconds * 1000);
  if (args[0] === '--once') {
    extra.inventory?.tick();
    await extra.inventory?.settle();
    if (!(await once(config, since, reader, extra))) process.exitCode = 1;
    return;
  }
  if (args.length) throw new Error('Usage: keepwatch-agent [--once | --print]');
  for (;;) {
    const started = Date.now();
    since =
      (await once(config, since, reader, extra)) ?? new Date(Math.max(since.getTime(), started - maxJournalLookback));
    await Bun.sleep(Math.max(1000, config.intervalSeconds * 1000 - (Date.now() - started)));
  }
}

if (import.meta.main) {
  process.on('SIGTERM', () => process.exit(0));
  await main(Bun.argv.slice(2)).catch((error: unknown) => {
    console.error(`keepwatch-agent: ${error instanceof Error ? error.message : 'failed'}`);
    process.exitCode = 1;
  });
}
