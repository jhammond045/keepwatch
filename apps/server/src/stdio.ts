import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ActionError } from './actions/engine';
import { loadConfig } from './config';
import { createMcp, type McpLab } from './mcp';
import { Keepwatch } from './store/snapshot';

async function main() {
  const config = await loadConfig();
  if (!config.mcp.enabled) {
    console.error('Keepwatch MCP is disabled');
    process.exitCode = 1;
    return;
  }
  // The store opens the same assistant.db as the web server (WAL), so switches and the call log are shared.
  // Passive actions: only the server's engine recovers, sweeps and runs; this one reads and plans.
  const watch = new Keepwatch(config, { actionsPassive: true });
  const assistant = watch.assistantStore;
  // A run requested here would wait in this process, where the owner can't approve it: writes go over HTTP.
  const lab: McpLab = {
    inventory: watch.inventory,
    read: watch.read.bind(watch),
    host: watch.host.bind(watch),
    metrics: watch.metrics.bind(watch),
    drifts: watch.drifts.bind(watch),
    actions: {
      view: watch.actions.view.bind(watch.actions),
      plan: watch.actions.plan.bind(watch.actions),
      run: async () => {
        throw new ActionError('Actions need the Keepwatch server: use its HTTP MCP endpoint', 409);
      },
    },
  };
  const server = createMcp(lab, { assistant, client: 'stdio', inventoryReadOnly: true });
  const transport = new StdioServerTransport();
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= watch.close();
    return closing;
  };
  // Stdio uses stdout for MCP messages. Diagnostics always go to stderr.
  const stop = async () => {
    await server.close();
    await close();
  };
  process.stdin.once('end', () => {
    void stop();
  });
  process.once('SIGINT', () => {
    void stop();
  });
  process.once('SIGTERM', () => {
    void stop();
  });
  try {
    await server.connect(transport);
    watch.start();
  } catch (error) {
    await close();
    throw error;
  }
}

await main().catch(() => {
  console.error('Could not start Keepwatch MCP');
  process.exitCode = 1;
});
