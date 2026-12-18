import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionEngine, ActionError, NO_OWNER } from '../src/actions/engine';
import { limitProbes, TOO_MANY_PROBES } from '../src/actions/probe-limit';
import type { HostExec, SshTarget } from '../src/actions/types';
import { createApi } from '../src/api';
import { newCredential, writePrivate } from '../src/auth';
import { parseConfig } from '../src/config';
import { Keepwatch } from '../src/store/snapshot';
import { DEST, SSH_FILES } from './runbooks-disk.fakes';

const dir = mkdtempSync(join(tmpdir(), 'kw-probes-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sshYaml = (enabled: boolean, extra = '') => `mode: live
server: {data_dir: ${dir}}
${extra}actions:
  enabled: ${enabled}
  ssh:
    identity_file: /srv/kw/id_ed25519
    hosts:
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
      - { host_id: web2, ssh: keepwatch@web2.example.test, units: [nginx.service] }
collectors: {checks: {enabled: false}}
`;

/** An SSH executor that records every call and counts how many probes are in flight, per host and overall. */
function counting(hold: () => Promise<void> = () => Bun.sleep(5)) {
  const ran: string[] = [];
  const peak = { total: 0, host: 0 };
  let now = 0;
  const perHost = new Map<string, number>();
  const exec: HostExec = {
    resolve: async (target) => {
      ran.push(`${target.hostId}: resolve`);
      return DEST;
    },
    run: async (target, argv) => {
      ran.push(`${target.hostId}: ${argv.join(' ')}`);
      now++;
      const here = (perHost.get(target.hostId) ?? 0) + 1;
      perHost.set(target.hostId, here);
      peak.total = Math.max(peak.total, now);
      peak.host = Math.max(peak.host, here);
      await hold();
      now--;
      perHost.set(target.hostId, here - 1);
      return { exitCode: 0, stdout: 'loaded\n', stderr: '' };
    },
  };
  return { exec, ran, peak };
}

const deps = {
  dataDir: '/nonexistent',
  memory: true,
  demoSet: () => 'typical' as const,
  details: () => [
    { id: 'web1', name: 'web1', kind: 'device' as const, status: 'ok' as const },
    { id: 'web2', name: 'web2', kind: 'device' as const, status: 'ok' as const },
  ],
  services: () => [],
  changed: () => {},
};
const restart = (hostId: string) => ({ runbookId: 'restart-unit', hostId, params: { unit: 'nginx.service' } }) as const;

test('without an owner password, planning on an SSH host is refused before any probe, actions on or off', async () => {
  for (const enabled of [true, false]) {
    const { exec, ran } = counting();
    // No `ownerLogin` option: read from config, which has no password file.
    const engine = new ActionEngine(parseConfig(sshYaml(enabled)), deps, { ssh: exec });
    try {
      for (const createdBy of ['assistant', 'owner'] as const) {
        const error = await engine.plan(restart('web1'), createdBy).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ActionError);
        expect((error as ActionError).status).toBe(403);
        expect((error as Error).message).toBe(NO_OWNER);
      }
      expect(ran).toEqual([]);
    } finally {
      await engine.close();
    }
  }
});

test('with an owner password configured, the same plan probes the host', async () => {
  const hash = join(dir, 'password.hash');
  writePrivate(
    hash,
    await Bun.password.hash(newCredential(), { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const { exec, ran } = counting();
  const engine = new ActionEngine(parseConfig(sshYaml(true, `auth: {password_hash_file: ${hash}}\n`)), deps, {
    ssh: exec,
  });
  try {
    const plan = await engine.plan(restart('web1'));
    expect(plan.blockers).toBeUndefined();
    expect(ran).toEqual([
      'web1: resolve',
      'web1: systemctl --no-pager show --property=LoadState --value -- nginx.service',
    ]);
  } finally {
    await engine.close();
  }
});

test('MCP over HTTP on loopback without a token: actions.plan on an SSH host is refused', async () => {
  const watch = new Keepwatch(parseConfig(sshYaml(false)), { memory: true });
  const api = createApi(watch);
  try {
    const response = await api.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'actions.plan', arguments: restart('web1') },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: { content: [{ type: 'text', text: NO_OWNER }], isError: true },
    });
  } finally {
    await watch.close();
  }
});

const target = (hostId: string): SshTarget => ({
  hostId,
  name: hostId,
  ssh: `keepwatch@${hostId}.example.test`,
  sudo: true,
  units: [],
  userUnits: [],
  docker: false,
  ...SSH_FILES,
  bound: DEST,
});

test('the probe cap: one at a time per host, a few overall, a short queue, then refused', async () => {
  const gates: (() => void)[] = [];
  const { exec, peak } = counting(() => new Promise<void>((resolve) => gates.push(resolve)));
  const limited = limitProbes(exec, { total: 2, perHost: 1, queue: 2 });
  const run = (hostId: string) => limited.run(target(hostId), ['journalctl', '--no-pager', '--disk-usage'], 1000);
  const a1 = run('a');
  const b1 = run('b');
  // Two in flight (the total); two more wait (the queue); the fifth is refused at once.
  const a2 = run('a');
  const c1 = run('c');
  const refused = await run('d').catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(ActionError);
  expect((refused as ActionError).status).toBe(429);
  expect((refused as Error).message).toBe(TOO_MANY_PROBES);
  await Bun.sleep(1);
  expect(gates.length).toBe(2);
  // Finishing a's probe lets the oldest waiter that fits go: a2 (same host, now free).
  gates.shift()?.();
  await a1;
  await Bun.sleep(1);
  expect(gates.length).toBe(2);
  while (gates.length) {
    gates.shift()?.();
    await Bun.sleep(1);
  }
  await Promise.all([b1, a2, c1]);
  expect(peak).toEqual({ total: 2, host: 1 });
  expect(await limited.resolve(target('a'))).toEqual(DEST);
});

test('a burst of plans on one host never has more than one probe in flight there', async () => {
  const { exec, peak } = counting(() => Bun.sleep(10));
  const engine = new ActionEngine(parseConfig(sshYaml(true)), deps, {
    ssh: exec,
    ownerLogin: true,
    probeLimits: { total: 4, perHost: 1, queue: 8 },
  });
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => engine.plan(restart(i % 2 ? 'web1' : 'web2'))),
    );
    expect(peak.host).toBe(1);
    expect(peak.total).toBeLessThanOrEqual(2);
    const refused = results.filter((r) => r.status === 'rejected');
    // Past the queue, plans are refused with the cap's message, not planned as unreachable.
    expect(refused.length).toBeGreaterThan(0);
    for (const r of refused) expect((r as PromiseRejectedResult).reason.message).toBe(TOO_MANY_PROBES);
    for (const r of results) if (r.status === 'fulfilled') expect(r.value.blockers).toBeUndefined();
  } finally {
    await engine.close();
  }
});
