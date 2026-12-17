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
import { type AgentConfig, loadConfig, loadTools } from './config';
import { metricsFor } from './metrics';
import type { AgentReport } from './report';
import { commandRunner, currentPlatform, resolveTool, type ToolPaths } from './run';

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

export async function send(config: AgentConfig, report: AgentReport, fetcher: typeof fetch = fetch) {
  const response = await fetcher(`${config.url}/api/agent/report`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  return response.status;
}

async function once(config: AgentConfig, since: Date, { run, metrics }: Host) {
  const now = new Date();
  // collect() isolates each source; this is a last guard so one bad round can't stop the loop.
  const report = await collect(run, {
    hostId: config.hostId,
    hostname: hostname().slice(0, 128),
    intervalSeconds: config.intervalSeconds,
    since,
    now,
    metrics,
    platform,
  }).catch(() => undefined);
  if (!report) {
    console.error('keepwatch-agent: could not collect a report');
    return;
  }
  try {
    const status = await send(config, report);
    if (status >= 200 && status < 300) return now;
    console.error(`keepwatch-agent: server answered ${status}`);
  } catch {
    console.error('keepwatch-agent: cannot reach the Keepwatch server');
  }
}

async function main(args: string[]) {
  // macOS only: on Linux the config's `tools` is never read, so a bad entry there can't stop the agent.
  const reader = host(loadTools(process.env, undefined, undefined, platform));
  const { run, metrics } = reader;
  if (args[0] === '--print') {
    const hostId = process.env.KEEPWATCH_HOST_ID ?? hostname();
    const now = new Date();
    const since = new Date(now.getTime() - 3600 * 1000);
    console.log(
      JSON.stringify(await collect(run, { hostId, intervalSeconds: 60, since, now, metrics, platform }), null, 2),
    );
    return;
  }
  const config = loadConfig();
  let since = new Date(Date.now() - config.intervalSeconds * 1000);
  if (args[0] === '--once') {
    if (!(await once(config, since, reader))) process.exitCode = 1;
    return;
  }
  if (args.length) throw new Error('Usage: keepwatch-agent [--once | --print]');
  for (;;) {
    const started = Date.now();
    since = (await once(config, since, reader)) ?? new Date(Math.max(since.getTime(), started - maxJournalLookback));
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
