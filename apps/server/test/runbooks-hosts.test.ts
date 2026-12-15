import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { HostDetail, SecurityScan } from '@keepwatch/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ActionEngine, ActionError } from '../src/actions/engine';
import { DOCKER_NAMES, restartContainer, waits } from '../src/actions/runbooks/containers';
import { hostWaits, journalSize, restartUnit, securityUpdates, vacuumJournal } from '../src/actions/runbooks/hosts';
import type { HostExec, SshTarget } from '../src/actions/types';
import { Assistant } from '../src/assistant';
import { parseConfig } from '../src/config';
import { createMcp, type McpLab } from '../src/mcp';
import { Keepwatch } from '../src/store/snapshot';
import { fake, host, runSteps } from './runbooks-disk.fakes';

const saved = { waits: { ...waits }, hostWaits: { ...hostWaits } };
beforeAll(() => {
  Object.assign(waits, { restartMs: 1, healthMs: 1 });
  Object.assign(hostWaits, { unitMs: 1 });
});
afterAll(() => {
  Object.assign(waits, saved.waits);
  Object.assign(hostWaits, saved.hostWaits);
});

const box = (id: string, overrides: Partial<HostDetail> = {}): HostDetail => ({
  id,
  name: id,
  kind: 'device',
  status: 'ok',
  ...overrides,
});

const web: SshTarget = {
  hostId: 'web1',
  name: 'web1',
  ssh: 'keepwatch@web1.example.test',
  sudo: true,
  units: ['nginx.service'],
  userUnits: ['syncthing.service'],
  docker: true,
};
const vps: SshTarget = { ...web, hostId: 'vps', name: 'vps', sudo: false, units: [], userUnits: [], docker: false };

const scan = (hostId: string, names: string[]): SecurityScan => ({
  hostId,
  attemptedAt: '2026-11-02T03:00:00Z',
  updates: [
    ...names.map((name) => ({ name, installed: '1.0', candidate: '1.1', security: true })),
    { name: 'vim', installed: '9.0', candidate: '9.1', security: false },
  ],
  targets: [],
  warnings: [],
});

const lab = (scans: SecurityScan[] = []) =>
  fake([box('web1'), box('vps'), box('gone', { status: 'down' }), host(101)], [], {
    targets: [web, vps, { ...web, hostId: 'gone', name: 'gone' }],
    scans,
  });

async function refused(promise: Promise<unknown>, status: ActionError['status']) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ActionError);
  expect((error as ActionError).status).toBe(status);
}

describe('restart-unit', () => {
  test('describe lists running SSH hosts with allowlisted units', () => {
    const info = restartUnit.describe(lab().ctx);
    expect(info.targets).toEqual(['web1']);
    expect(info.params[0]?.options).toEqual([
      { value: 'nginx.service', label: 'nginx.service' },
      { value: 'user/syncthing.service', label: 'syncthing.service (user)' },
    ]);
    expect(restartUnit.describe(fake([host(101)]).ctx).unavailable).toBe('No SSH hosts with services');
  });

  test('restarts a system unit with sudo and checks it is active', async () => {
    const f = lab();
    f.replies.set('systemctl show --property=LoadState --value -- nginx.service', { stdout: 'loaded\n' });
    f.replies.set('sudo -n systemctl restart -- nginx.service', {});
    f.replies.set('systemctl is-active -- nginx.service', { stdout: 'active\n' });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service' });
    expect(planned.plan.blockers).toBeUndefined();
    expect(planned.plan.steps).toEqual([
      { label: 'Restart nginx.service', where: 'host', command: 'sudo -n systemctl restart -- nginx.service' },
      { label: 'Check it is active', where: 'host', command: 'systemctl is-active -- nginx.service' },
    ]);
    // Planning only probed.
    expect(f.execs).toEqual(['web1: systemctl show --property=LoadState --value -- nginx.service']);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(f.execs).toContain('web1: sudo -n systemctl restart -- nginx.service');
    expect(await planned.result?.(f.ctx)).toBe('Restarted nginx.service');
  });

  test('user units run as the SSH user, without sudo', async () => {
    const f = lab();
    f.replies.set('systemctl --user show --property=LoadState --value -- syncthing.service', { stdout: 'loaded' });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'user/syncthing.service' });
    expect(planned.plan.steps.map((s) => s.command)).toEqual([
      'systemctl --user restart -- syncthing.service',
      'systemctl --user is-active -- syncthing.service',
    ]);
  });

  test("another user's units go through sudo and --machine", async () => {
    const f = fake([box('web1')], [], { targets: [{ ...web, unitUser: 'alice' }] });
    f.replies.set('sudo -n systemctl --machine=alice@ --user show --property=LoadState --value -- syncthing.service', {
      stdout: 'loaded',
    });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'user/syncthing.service' });
    expect(planned.plan.steps.map((s) => s.command)).toEqual([
      'sudo -n systemctl --machine=alice@ --user restart -- syncthing.service',
      'sudo -n systemctl --machine=alice@ --user is-active -- syncthing.service',
    ]);
  });

  test('fails when the unit does not come back', async () => {
    const f = lab();
    f.replies.set('systemctl show --property=LoadState --value -- nginx.service', { stdout: 'loaded' });
    f.replies.set('sudo -n systemctl restart -- nginx.service', {});
    f.replies.set('systemctl is-active -- nginx.service', { exitCode: 3, stdout: 'failed\n' });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service' });
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: false, error: 'nginx.service is failed' });
  });

  test('only allowlisted, loaded units; bad input never reaches the host', async () => {
    const f = lab();
    expect((await restartUnit.plan(f.ctx, 'web1', { unit: 'sshd.service' })).plan.blockers).toEqual([
      'Service not allowed on this host',
    ]);
    expect((await restartUnit.plan(f.ctx, 'web1', { unit: 'user/nginx.service' })).plan.blockers).toEqual([
      'Service not allowed on this host',
    ]);
    f.replies.set('systemctl show --property=LoadState --value -- nginx.service', { stdout: 'not-found' });
    expect((await restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service' })).plan.blockers).toEqual([
      'Service not found',
    ]);
    const before = f.execs.length;
    for (const unit of ['nginx', 'nginx.service; id', '-nginx.service', '$(id).service', 'root/nginx.service', ''])
      await refused(restartUnit.plan(f.ctx, 'web1', { unit }), 400);
    await refused(restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service', extra: 'x' }), 400);
    await refused(restartUnit.plan(f.ctx, 'pve:qemu:101', { unit: 'nginx.service' }), 404);
    await refused(restartUnit.plan(f.ctx, 'gone', { unit: 'nginx.service' }), 400);
    expect(f.execs.length).toBe(before);
  });
});

const APT = 'apt list --upgradable';
const aptList = (rows: string[]) => ({ stdout: ['Listing...', ...rows].join('\n') });
const pending = [
  'openssl/stable-security 3.0.15-1 amd64 [upgradable from: 3.0.14-1]',
  'libssl3/stable-security 3.0.15-1 amd64 [upgradable from: 3.0.14-1]',
  'curl/stable-security 8.0-2 amd64 [upgradable from: 8.0-1]',
  'vim/stable 9.1 amd64 [upgradable from: 9.0]',
];

describe('security-updates', () => {
  test('only hosts whose last scan found security updates', () => {
    expect(securityUpdates.describe(lab([scan('web1', ['openssl'])]).ctx).targets).toEqual(['web1']);
    expect(securityUpdates.describe(lab([scan('web1', [])]).ctx).unavailable).toBe('No security updates');
  });

  test('plans the scanned packages still pending, installs them, checks none are left', async () => {
    const f = lab([scan('web1', ['openssl', 'libssl3'])]);
    f.replies.set(APT, (count) => (count === 1 ? aptList(pending) : aptList([pending[3] ?? ''])));
    const install =
      'sudo -n DEBIAN_FRONTEND=noninteractive apt-get -q -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install --only-upgrade -- libssl3 openssl';
    f.replies.set(install, { stdout: 'Setting up openssl' });
    const planned = await securityUpdates.plan(f.ctx, 'web1', {});
    expect(planned.plan.params).toEqual({ packages: ['libssl3', 'openssl'] });
    expect(planned.plan.risk).toBe('downtime');
    expect(planned.plan.snapshot).toBe(false);
    // curl is pending but wasn't in the scan; vim isn't a security update.
    expect(planned.plan.dryRun?.map((row) => row.label)).toEqual([
      'openssl 3.0.14-1 → 3.0.15-1',
      'libssl3 3.0.14-1 → 3.0.15-1',
    ]);
    expect(planned.plan.steps.map((s) => s.command)).toEqual([install, APT]);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(await planned.result?.(f.ctx)).toBe('2 packages updated');
  });

  test('without sudo, env sets the frontend', async () => {
    const f = lab([scan('vps', ['openssl'])]);
    f.replies.set(APT, aptList(pending));
    const planned = await securityUpdates.plan(f.ctx, 'vps', {});
    expect(planned.plan.steps[0]?.command).toStartWith('env DEBIAN_FRONTEND=noninteractive apt-get ');
  });

  test('fails when a package is still pending afterwards', async () => {
    const f = lab([scan('web1', ['openssl'])]);
    f.replies.set(APT, aptList(pending));
    f.replies.set(
      'sudo -n DEBIAN_FRONTEND=noninteractive apt-get -q -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install --only-upgrade -- openssl',
      {},
    );
    const planned = await securityUpdates.plan(f.ctx, 'web1', {});
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: false, error: 'Still pending: openssl' });
  });

  test('blocks when nothing is left, APT is unreadable, or a name looks odd', async () => {
    const f = lab([scan('web1', ['openssl', 'Odd_Name'])]);
    f.replies.set(APT, aptList([pending[3] ?? '']));
    expect((await securityUpdates.plan(f.ctx, 'web1', {})).plan.blockers).toEqual(['Already up to date']);
    f.replies.set(APT, { stdout: 'garbage' });
    expect((await securityUpdates.plan(f.ctx, 'web1', {})).plan.blockers).toEqual([
      'Cannot read APT updates on the host',
    ]);
    f.replies.set(APT, { ...aptList(pending), truncated: true });
    expect((await securityUpdates.plan(f.ctx, 'web1', {})).plan.blockers).toEqual([
      'Cannot read APT updates on the host',
    ]);
    expect((await securityUpdates.plan(lab([]).ctx, 'web1', {})).plan.blockers).toEqual([
      'No security updates in the last scan',
    ]);
    await refused(securityUpdates.plan(f.ctx, 'web1', { packages: ['openssl'] }), 400);
  });
});

describe('vacuum-journal', () => {
  const usage = (size: string) => ({ stdout: `Archived and active journals take up ${size} in the file system.` });

  test('vacuums to a fixed size and reports the result', async () => {
    const f = lab();
    f.replies.set('sudo -n journalctl --disk-usage', (count) => usage(count === 1 ? '3.9G' : '498.1M'));
    f.replies.set('sudo -n journalctl --vacuum-size=500M', { stderr: 'Vacuuming done, freed 3.4G' });
    const planned = await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' });
    expect(planned.plan.dryRun).toEqual([{ label: 'Journal uses 3.9G' }]);
    expect(planned.plan.steps.map((s) => s.command)).toEqual([
      'sudo -n journalctl --vacuum-size=500M',
      'sudo -n journalctl --disk-usage',
    ]);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(f.logs).toContain('Vacuuming done, freed 3.4G');
    expect(await planned.result?.(f.ctx)).toBe('Journal 3.9G → 498.1M');
  });

  test('only the fixed sizes', async () => {
    const f = lab();
    for (const size of ['5M', '500M --rotate', '1T', 500])
      await refused(vacuumJournal.plan(f.ctx, 'web1', { size }), 400);
    expect(f.execs).toEqual([]);
    expect(journalSize('nothing')).toBeUndefined();
  });

  test('describe offers every running SSH host', () => {
    expect(vacuumJournal.describe(lab().ctx).targets).toEqual(['web1', 'vps']);
  });
});

describe('restart-container over SSH', () => {
  test('uses the SSH host when docker is on, through sudo', async () => {
    const f = lab();
    expect(restartContainer.describe(f.ctx).targets).toEqual(['web1']);
    f.replies.set(['sudo', '-n', ...DOCKER_NAMES].join(' '), { stdout: 'app\nredis\n' });
    f.replies.set('sudo -n docker restart -- app', { stdout: 'app' });
    f.replies.set('sudo -n docker inspect -f {{.State.Running}} -- app', { stdout: 'true' });
    const planned = await restartContainer.plan(f.ctx, 'web1', { container: 'app' });
    expect(planned.plan.steps).toEqual([
      { label: 'Restart app', where: 'host', command: 'sudo -n docker restart -- app' },
      { label: 'Check it is running', where: 'host', command: "sudo -n docker inspect -f '{{.State.Running}}' -- app" },
    ]);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect((await restartContainer.plan(f.ctx, 'web1', { container: 'ghost' })).plan.blockers).toEqual([
      'Container not found',
    ]);
  });

  test('a host without docker: true is not an SSH docker host', async () => {
    await refused(restartContainer.plan(lab().ctx, 'vps', { container: 'app' }), 404);
  });
});

describe('assistant flow over MCP', () => {
  test('actions.plan → actions.request waits in Needs you; the owner approves and it runs over SSH', async () => {
    const config = parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
    hosts:
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
`);
    const ran: string[] = [];
    const ssh: HostExec = {
      run: async (target, argv) => {
        const command = argv.join(' ');
        ran.push(`${target.ssh}: ${command}`);
        if (command.includes('LoadState')) return { exitCode: 0, stdout: 'loaded\n', stderr: '' };
        if (command.includes('is-active')) return { exitCode: 0, stdout: 'active\n', stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const engine = new ActionEngine(
      config,
      {
        dataDir: '/nonexistent',
        memory: true,
        demoSet: () => 'typical',
        details: () => [box('web1')],
        services: () => [],
        changed: () => {},
      },
      { ssh },
    );
    const watch = new Keepwatch(parseConfig(''), { memory: true });
    const assistant = new Assistant(parseConfig('mode: live'), { dataDir: '', memory: true });
    assistant.setTool('actions.request', true);
    const lab: McpLab = {
      read: () => watch.read(),
      host: (id) => watch.host(id),
      metrics: (...args) => watch.metrics(...args),
      drifts: () => watch.drifts(),
      actions: engine,
    };
    const server = createMcp(lab, { assistant, client: 'desk-agent' });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const [first] = result.content as { text: string }[];
      if (result.isError) throw new Error(first?.text);
      return JSON.parse(first?.text ?? '{}');
    };
    try {
      const plan = await call('actions.plan', {
        runbookId: 'restart-unit',
        hostId: 'web1',
        params: { unit: 'nginx.service' },
      });
      expect(plan.steps[0].command).toBe('sudo -n systemctl restart -- nginx.service');
      const requested = await call('actions.request', { planId: plan.id });
      expect(requested.run.status).toBe('awaiting-approval');
      // Nothing but the read-only probe has run.
      expect(ran).toEqual([
        'keepwatch@web1.example.test: systemctl show --property=LoadState --value -- nginx.service',
      ]);
      const [approval] = engine.approvals();
      expect(approval?.status).toBe('pending');
      await engine.decide(approval?.id ?? '', 'approve');
      await engine.idle();
      expect(engine.get(requested.run.id)?.status).toBe('done');
      expect(ran.slice(1)).toEqual([
        'keepwatch@web1.example.test: sudo -n systemctl restart -- nginx.service',
        'keepwatch@web1.example.test: systemctl is-active -- nginx.service',
      ]);
    } finally {
      await client.close();
      await server.close();
      assistant.close();
      await watch.close();
      await engine.close();
    }
  });
});
