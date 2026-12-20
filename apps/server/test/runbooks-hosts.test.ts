import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type HostDetail, isContainer, type ServiceSummary } from '@keepwatch/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ActionEngine, ActionError } from '../src/actions/engine';
import { CONTAINER_FORMAT, containerState, restartContainer, waits } from '../src/actions/runbooks/containers';
import {
  hostWaits,
  journalSize,
  logLine,
  restartUnit,
  unitState,
  VACUUM_STATE,
  vacuumCommand,
  vacuumJournal,
} from '../src/actions/runbooks/hosts';
import { isReadOnly } from '../src/actions/ssh-exec';
import { type HostExec, type SshTarget, UnknownStateError } from '../src/actions/types';
import { Assistant } from '../src/assistant';
import { parseConfig } from '../src/config';
import { createMcp, type McpLab } from '../src/mcp';
import { Keepwatch } from '../src/store/snapshot';
import { fake, host, resolved, runSteps, SSH_FILES } from './runbooks-disk.fakes';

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
  ...SSH_FILES,
};
const vps: SshTarget = { ...web, hostId: 'vps', name: 'vps', sudo: false, units: [], userUnits: [], docker: false };

/** Containers the agent reports on web1. */
const reported: ServiceSummary[] = ['app', 'redis', 'stopped'].map((name) => ({
  id: `web1:${name}`,
  hostId: 'web1',
  name,
  state: 'running',
  ports: [],
  source: 'agent',
}));

/** systemd's answer for the vacuum's unit once it is gone (`--collect`) or never ran. */
const unitGone = { stdout: 'ActiveState=inactive\nSubState=dead\nJob=\n' };
const lab = (services: ServiceSummary[] = reported) => {
  const f = fake([box('web1'), box('vps'), box('gone', { status: 'down' }), host(101)], services, {
    targets: [web, vps, { ...web, hostId: 'gone', name: 'gone' }],
  });
  f.replies.set(VACUUM_STATE.join(' '), unitGone);
  return f;
};

async function refused(promise: Promise<unknown>, status: ActionError['status']) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ActionError);
  expect((error as ActionError).status).toBe(status);
}

describe('restart-unit', () => {
  test('describe lists running SSH hosts with allowlisted units, each with only its own', () => {
    const info = restartUnit.describe(lab().ctx);
    expect(info.targets).toEqual(['web1']);
    expect(info.params[0]?.hostOptions).toEqual({
      web1: [
        { value: 'nginx.service', label: 'nginx.service' },
        { value: 'user/syncthing.service', label: 'syncthing.service (user keepwatch)' },
      ],
    });
    const two = fake([box('web1'), box('db1')], [], {
      targets: [web, { ...vps, hostId: 'db1', name: 'db1', units: ['postgresql.service'] }],
    });
    expect(restartUnit.describe(two.ctx).params[0]?.hostOptions).toEqual({
      web1: [
        { value: 'nginx.service', label: 'nginx.service' },
        { value: 'user/syncthing.service', label: 'syncthing.service (user keepwatch)' },
      ],
      db1: [{ value: 'postgresql.service', label: 'postgresql.service' }],
    });
    expect(restartUnit.describe(fake([host(101)]).ctx).unavailable).toBe('No SSH hosts with services');
  });

  test('restarts a system unit with sudo and checks it is active', async () => {
    const f = lab();
    f.replies.set('systemctl --no-pager show --property=LoadState --value -- nginx.service', { stdout: 'loaded\n' });
    f.replies.set('sudo -n systemctl --no-pager restart -- nginx.service', {});
    f.replies.set('systemctl --no-pager is-active -- nginx.service', { stdout: 'active\n' });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service' });
    expect(planned.plan.blockers).toBeUndefined();
    expect(planned.plan.steps).toEqual([
      {
        label: 'Restart nginx.service',
        where: 'host',
        command: 'sudo -n systemctl --no-pager restart -- nginx.service',
        irreversible: true,
      },
      { label: 'Check it is active', where: 'host', command: 'systemctl --no-pager is-active -- nginx.service' },
    ]);
    // Planning only probed.
    expect(f.execs).toEqual(['web1: systemctl --no-pager show --property=LoadState --value -- nginx.service']);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(f.execs).toContain('web1: sudo -n systemctl --no-pager restart -- nginx.service');
    expect(await planned.result?.(f.ctx)).toBe('Restarted nginx.service');
  });

  test('user units run as the SSH user, without sudo', async () => {
    const f = lab();
    f.replies.set('systemctl --no-pager --user show --property=LoadState --value -- syncthing.service', {
      stdout: 'loaded',
    });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'user/syncthing.service' });
    expect(planned.plan.steps.map((s) => s.command)).toEqual([
      'systemctl --no-pager --user restart -- syncthing.service',
      'systemctl --no-pager --user is-active -- syncthing.service',
    ]);
  });

  test("another user's units go through sudo and --machine", async () => {
    const f = fake([box('web1')], [], { targets: [{ ...web, unitUser: 'alice' }] });
    f.replies.set(
      'sudo -n systemctl --no-pager --machine=alice@ --user show --property=LoadState --value -- syncthing.service',
      {
        stdout: 'loaded',
      },
    );
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'user/syncthing.service' });
    expect(planned.plan.steps.map((s) => s.command)).toEqual([
      'sudo -n systemctl --no-pager --machine=alice@ --user restart -- syncthing.service',
      'sudo -n systemctl --no-pager --machine=alice@ --user is-active -- syncthing.service',
    ]);
  });

  test("a user_units entry that names its user restarts that user's unit through sudo and --machine", async () => {
    // fleet3-like: plain entries are unit_user's; `user/alice/…` is alice's whatever unit_user says.
    const target = {
      ...web,
      unitUser: 'jhammond',
      userUnits: ['syncthing.service', 'user/alice/x.service'],
    };
    const f = fake([box('web1')], [], { targets: [target] });
    expect(restartUnit.describe(f.ctx).params[0]?.hostOptions?.web1).toEqual([
      { value: 'nginx.service', label: 'nginx.service' },
      { value: 'user/syncthing.service', label: 'syncthing.service (user jhammond)' },
      { value: 'user/alice/x.service', label: 'x.service (user alice)' },
    ]);
    const probe = 'sudo -n systemctl --no-pager --machine=alice@ --user show --property=LoadState --value -- x.service';
    f.replies.set(probe, { stdout: 'loaded\n' });
    f.replies.set('sudo -n systemctl --no-pager --machine=alice@ --user restart -- x.service', {});
    f.replies.set('sudo -n systemctl --no-pager --machine=alice@ --user is-active -- x.service', {
      stdout: 'active\n',
    });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'user/alice/x.service' });
    expect(planned.plan.blockers).toBeUndefined();
    expect(planned.plan.params).toEqual({ unit: 'user/alice/x.service' });
    expect(planned.plan.steps).toEqual([
      {
        label: 'Restart x.service (user alice)',
        where: 'host',
        command: 'sudo -n systemctl --no-pager --machine=alice@ --user restart -- x.service',
        irreversible: true,
      },
      {
        label: 'Check it is active',
        where: 'host',
        command: 'sudo -n systemctl --no-pager --machine=alice@ --user is-active -- x.service',
      },
    ]);
    expect(f.execs).toEqual([`web1: ${probe}`]);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(await planned.result?.(f.ctx)).toBe('Restarted x.service (user alice)');
    // The same unit is allowed only as listed: not as unit_user's, not as another user's.
    for (const unit of ['user/x.service', 'user/bob/x.service', 'user/jhammond/x.service'])
      expect((await restartUnit.plan(f.ctx, 'web1', { unit })).plan.blockers).toEqual([
        'Service not allowed on this host',
      ]);
    // The plain entry stays unit_user's, word for word as before.
    f.replies.set(
      'sudo -n systemctl --no-pager --machine=jhammond@ --user show --property=LoadState --value -- syncthing.service',
      { stdout: 'loaded\n' },
    );
    const plain = await restartUnit.plan(f.ctx, 'web1', { unit: 'user/syncthing.service' });
    expect(plain.plan.steps.map((s) => [s.label, s.command])).toEqual([
      [
        'Restart syncthing.service (user jhammond)',
        'sudo -n systemctl --no-pager --machine=jhammond@ --user restart -- syncthing.service',
      ],
      ['Check it is active', 'sudo -n systemctl --no-pager --machine=jhammond@ --user is-active -- syncthing.service'],
    ]);
  });

  test("another user's unit is refused without sudo, before anything reaches the host", async () => {
    const f = fake([box('web1')], [], {
      targets: [{ ...web, sudo: false, userUnits: ['user/alice/x.service'] }],
    });
    expect((await restartUnit.plan(f.ctx, 'web1', { unit: 'user/alice/x.service' })).plan.blockers).toEqual([
      "Another user's service needs sudo",
    ]);
    expect(f.execs).toEqual([]);
  });

  test('fails when the unit does not come back', async () => {
    const f = lab();
    f.replies.set('systemctl --no-pager show --property=LoadState --value -- nginx.service', { stdout: 'loaded' });
    f.replies.set('sudo -n systemctl --no-pager restart -- nginx.service', {});
    f.replies.set('systemctl --no-pager is-active -- nginx.service', { exitCode: 3, stdout: 'failed\n' });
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
    f.replies.set('systemctl --no-pager show --property=LoadState --value -- nginx.service', { stdout: 'not-found' });
    expect((await restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service' })).plan.blockers).toEqual([
      'Service not found',
    ]);
    const before = f.execs.length;
    for (const unit of [
      'nginx',
      'nginx.service; id',
      '-nginx.service',
      '$(id).service',
      'root/nginx.service',
      'user/Alice/nginx.service',
      'user/a;id/nginx.service',
      'user/alice/bob/nginx.service',
      'user//nginx.service',
      '',
    ])
      await refused(restartUnit.plan(f.ctx, 'web1', { unit }), 400);
    await refused(restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service', extra: 'x' }), 400);
    await refused(restartUnit.plan(f.ctx, 'pve:qemu:101', { unit: 'nginx.service' }), 404);
    await refused(restartUnit.plan(f.ctx, 'gone', { unit: 'nginx.service' }), 400);
    expect(f.execs.length).toBe(before);
  });
});

describe('vacuum-journal', () => {
  const usage = (size: string) => ({ stdout: `Archived and active journals take up ${size} in the file system.` });

  const VACUUM = `sudo -n ${vacuumCommand('500M').join(' ')}`;

  test('vacuums to a fixed size in a transient unit and reports the result', async () => {
    const f = lab();
    f.replies.set('sudo -n journalctl --no-pager --disk-usage', (count) => usage(count === 1 ? '3.9G' : '498.1M'));
    f.replies.set(VACUUM, { stderr: 'Vacuuming done, freed 3.4G' });
    const planned = await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' });
    expect(planned.plan.dryRun).toEqual([{ label: 'Journal uses 3.9G' }]);
    expect(planned.plan.steps.map((s) => s.command)).toEqual([
      'sudo -n systemd-run --unit=keepwatch-journal-vacuum.service --collect --wait --quiet --property=RuntimeMaxSec=240 --property=TimeoutStopSec=30 -- journalctl --no-pager --vacuum-size=500M',
      'sudo -n journalctl --no-pager --disk-usage',
    ]);
    // Planning read the size and checked no earlier vacuum is still going, as the SSH user (no sudo).
    expect(f.execs).toEqual([
      'web1: sudo -n journalctl --no-pager --disk-usage',
      'web1: systemctl --no-pager show --property=ActiveState,SubState,Job -- keepwatch-journal-vacuum.service',
    ]);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(f.logs).toContain('Vacuuming done, freed 3.4G');
    expect(await planned.result?.(f.ctx)).toBe('Journal 3.9G → 498.1M');
    expect(planned.plan.steps[0]?.irreversible).toBe(true);
  });

  test('refuses to plan while an earlier vacuum unit is still there', async () => {
    const f = lab();
    f.replies.set('sudo -n journalctl --no-pager --disk-usage', usage('3.9G'));
    f.replies.set(VACUUM_STATE.join(' '), { stdout: 'ActiveState=deactivating\nSubState=final-sigkill\nJob=\n' });
    expect((await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' })).plan.blockers).toEqual([
      'A vacuum is still running',
    ]);
    f.replies.set(VACUUM_STATE.join(' '), { exitCode: 1 });
    expect((await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' })).plan.blockers).toEqual([
      'Cannot reach the host',
    ]);
  });

  test('after an unknown end, settled only when systemd says the vacuum unit stopped', async () => {
    const f = lab();
    f.replies.set('sudo -n journalctl --no-pager --disk-usage', usage('3.9G'));
    const planned = await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' });
    const reconcile = planned.steps[0]?.reconcile;
    const reply = (text: string) => f.replies.set(VACUUM_STATE.join(' '), { stdout: text });
    // Still running, being stopped (a child stuck in I/O keeps it here), or a job queued: held.
    for (const [text, note] of [
      ['ActiveState=active\nSubState=running\nJob=\n', 'vacuum still active'],
      ['ActiveState=deactivating\nSubState=stop-sigterm\nJob=\n', 'vacuum still deactivating'],
      ['ActiveState=deactivating\nSubState=final-sigkill\nJob=\n', 'vacuum still deactivating'],
      ['ActiveState=inactive\nSubState=dead\nJob=812\n', 'vacuum still inactive'],
    ] as const) {
      reply(text);
      expect(await reconcile?.(f.ctx), text).toEqual({ settled: false, note });
    }
    // No answer, or one we can't read, is never evidence.
    f.replies.set(VACUUM_STATE.join(' '), { exitCode: 255 });
    expect(await reconcile?.(f.ctx)).toEqual({ settled: false, note: 'cannot check the host' });
    reply('garbage');
    expect(await reconcile?.(f.ctx)).toEqual({ settled: false, note: 'cannot check the host' });
    // Gone (collected) or failed (stopped at RuntimeMaxSec): every process of it has exited.
    reply('ActiveState=failed\nSubState=failed\nJob=\n');
    expect(await reconcile?.(f.ctx)).toEqual({ settled: true, note: 'journal uses 3.9G' });
    f.replies.set(VACUUM_STATE.join(' '), unitGone);
    expect(await reconcile?.(f.ctx)).toEqual({ settled: true, note: 'journal uses 3.9G' });
    // Never a process listing: that can't see root's processes under hidepid.
    expect(f.execs.some((line) => /pgrep|\bps\b/.test(line))).toBe(false);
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

  test('journal size: a bounded number and unit, nothing else from the host', async () => {
    const line = (size: string) => `Archived and active journals take up ${size} in the file system.`;
    for (const [size, want] of [
      ['0B', '0B'],
      ['512B', '512B'],
      ['8.0K', '8.0K'],
      ['498.1M', '498.1M'],
      ['3.9G', '3.9G'],
      ['1.25T', '1.25T'],
    ] as const)
      expect(journalSize(line(size))).toBe(want);
    // Another line before it (a warning on stderr merged in, say) doesn't matter; the size line must be whole.
    expect(journalSize(`Hint: something\n${line('3.9G')}\n`)).toBe('3.9G');
    for (const odd of [
      'hunter2',
      '12345G',
      '3.9',
      '3.9GB',
      '3.9G;id',
      '1.234G',
      'x'.repeat(5000),
      '$(id)',
      '-1G',
      '3,9G',
    ])
      expect(journalSize(line(odd)), odd).toBeUndefined();
    expect(journalSize(`prefix ${line('3.9G')}`)).toBeUndefined();
    expect(journalSize(`${'x'.repeat(5000)}\n${line('3.9G')}`)).toBeUndefined();
    // A plan whose probe printed something odd is blocked; the text appears nowhere.
    const f = lab();
    f.replies.set('sudo -n journalctl --no-pager --disk-usage', usage('SECRET-TOKEN-abc'));
    const planned = await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' });
    expect(planned.plan.blockers).toEqual(['Cannot read journal size']);
    expect(JSON.stringify(planned.plan)).not.toContain('SECRET');
  });

  test('host output in the step log: printable, short lines, at most 20', async () => {
    expect(logLine(`a\u0000b\u001b[31mc\u00e9`)).toBe('a?b?[31mc?');
    expect(logLine('x'.repeat(500))).toHaveLength(200);
    const f = lab();
    f.replies.set('sudo -n journalctl --no-pager --disk-usage', (count) => usage(count === 1 ? '3.9G' : '498.1M'));
    f.replies.set(VACUUM, {
      stdout: Array.from({ length: 50 }, (_, i) => `line ${i} ${'y'.repeat(300)}`).join('\n'),
    });
    const planned = await vacuumJournal.plan(f.ctx, 'web1', { size: '500M' });
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    const kept = f.logs.filter((l) => l.startsWith('line '));
    expect(kept).toHaveLength(20);
    expect(kept[0]).toStartWith('line 30 ');
    expect(kept.every((l) => l.length <= 200)).toBe(true);
  });
});

describe('unit state from systemctl show', () => {
  test('only plain state words and a job id', () => {
    expect(unitState('ActiveState=active\nSubState=running\nJob=\n')).toEqual({
      active: 'active',
      sub: 'running',
      job: '',
    });
    expect(unitState('ActiveState=activating\nSubState=start-pre\nJob=123\n')).toEqual({
      active: 'activating',
      sub: 'start-pre',
      job: '123',
    });
    for (const odd of [
      'ActiveState=active\nSubState=running\n',
      'ActiveState=SECRET token\nSubState=running\nJob=\n',
      `ActiveState=${'a'.repeat(40)}\nSubState=running\nJob=\n`,
      'ActiveState=active\nSubState=running\nJob=start\n',
      '',
    ])
      expect(unitState(odd), odd).toBeUndefined();
  });

  test('an odd is-active answer is reported as unknown, not echoed', async () => {
    const f = lab();
    f.replies.set('systemctl --no-pager show --property=LoadState --value -- nginx.service', { stdout: 'loaded\n' });
    f.replies.set('sudo -n systemctl --no-pager restart -- nginx.service', {});
    f.replies.set('systemctl --no-pager is-active -- nginx.service', {
      exitCode: 3,
      stdout: 'SECRET=hunter2 and more\n',
    });
    const planned = await restartUnit.plan(f.ctx, 'web1', { unit: 'nginx.service' });
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: false, error: 'nginx.service is unknown' });
    expect(f.logs.join('\n')).not.toContain('hunter2');
  });
});

const ID = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const inspect = (ref: string) => `sudo -n docker inspect --type container --format ${CONTAINER_FORMAT} -- ${ref}`;
const state = (id: string, name: string, status: string, started = '2026-12-01T00:00:00.1Z') => ({
  stdout: `${id} /${name} ${status} ${started}\n`,
});

describe('restart-container over SSH', () => {
  test('restarts a reported, running container by the full ID the plan recorded', async () => {
    const f = lab();
    expect(restartContainer.describe(f.ctx).targets).toEqual(['web1']);
    f.replies.set(inspect('app'), state(ID, 'app', 'running'));
    f.replies.set(inspect(ID), (count) =>
      count === 1 ? state(ID, 'app', 'running') : state(ID, 'app', 'running', '2026-12-17T00:00:00.1Z'),
    );
    f.replies.set(`sudo -n docker restart -- ${ID}`, { stdout: ID });
    const planned = await restartContainer.plan(f.ctx, 'web1', { container: 'app' });
    expect(planned.plan.params).toEqual({ container: 'app', id: ID });
    expect(planned.plan.dryRun).toEqual([{ label: `app · ${ID.slice(0, 12)} · running` }]);
    expect(planned.plan.steps.map((s) => [s.label, s.command, s.irreversible])).toEqual([
      [
        'Check it is the same container',
        `sudo -n docker inspect --type container --format '${CONTAINER_FORMAT}' -- ${ID}`,
        undefined,
      ],
      ['Restart app', `sudo -n docker restart -- ${ID}`, true],
      [
        'Check it is running',
        `sudo -n docker inspect --type container --format '${CONTAINER_FORMAT}' -- ${ID}`,
        undefined,
      ],
    ]);
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: true });
    expect(f.execs).toContain(`web1: sudo -n docker restart -- ${ID}`);
  });

  test('refuses containers the agent does not report, missing ones and stopped ones', async () => {
    const f = lab();
    const blockers = async (container: string) =>
      (await restartContainer.plan(f.ctx, 'web1', { container })).plan.blockers;
    // On the host, but not in the agent's inventory: never probed.
    expect(await blockers('sidecar')).toEqual(['Container not reported by the agent']);
    expect(f.execs).toEqual([]);
    expect(await blockers('redis')).toEqual(['Container not found']);
    f.replies.set(inspect('stopped'), state(OTHER, 'stopped', 'exited'));
    expect(await blockers('stopped')).toEqual(['Container is not running']);
    // A name that resolves to a different container (an ID prefix, say) is not this one.
    f.replies.set(inspect('app'), state(ID, 'other', 'running'));
    expect(await blockers('app')).toEqual(['Container not found']);
  });

  test('stops before restarting when the container changed since the plan', async () => {
    const f = lab();
    f.replies.set(inspect('app'), state(ID, 'app', 'running'));
    const planned = await restartContainer.plan(f.ctx, 'web1', { container: 'app' });
    // Recreated under the same name: the recorded ID is gone.
    f.replies.set(inspect(ID), { exitCode: 1, stderr: 'No such container' });
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: false, error: 'Container changed since the plan' });
    f.replies.set(inspect(ID), state(ID, 'app', 'exited'));
    expect(await runSteps(f.ctx, planned.steps)).toEqual({ ok: false, error: 'app is exited, not running' });
    expect(f.execs.some((line) => line.includes('docker restart'))).toBe(false);
  });

  test('after an unknown end, settled only when it runs with a newer start', async () => {
    const f = lab();
    f.replies.set(inspect('app'), state(ID, 'app', 'running'));
    const planned = await restartContainer.plan(f.ctx, 'web1', { container: 'app' });
    const reconcile = planned.steps[1]?.reconcile;
    f.replies.set(inspect(ID), state(ID, 'app', 'running'));
    expect(await reconcile?.(f.ctx)).toEqual({ settled: false, note: 'app is running' });
    f.replies.set(inspect(ID), state(ID, 'app', 'exited', '2026-12-17T00:00:00.1Z'));
    expect(await reconcile?.(f.ctx)).toEqual({ settled: false, note: 'app is exited' });
    f.replies.set(inspect(ID), state(ID, 'app', 'running', '2026-12-17T00:00:00.1Z'));
    expect(await reconcile?.(f.ctx)).toEqual({ settled: true, note: 'app is running' });
  });

  test('the form offers each host only the containers reported there, never a listening daemon', () => {
    const daemon: ServiceSummary = { ...reported[0], id: 'web1:proc:sshd', name: 'sshd' } as ServiceSummary;
    const vmContainer: ServiceSummary = { ...daemon, id: 'pve:qemu:101:web', hostId: 'pve:qemu:101', name: 'web' };
    const f = lab([...reported, daemon, { ...vmContainer, source: 'docker' }]);
    const info = restartContainer.describe(f.ctx);
    expect(info.targets).toEqual(['pve:qemu:101', 'web1']);
    const names = (hostId: string) => info.params[0]?.hostOptions?.[hostId]?.map((option) => option.value);
    expect(names('web1')).toEqual(['app', 'redis', 'stopped']);
    expect(names('pve:qemu:101')).toEqual(['web']);
    expect(isContainer(daemon)).toBe(false);
    expect(isContainer({ id: 'web1:app', source: 'agent' })).toBe(true);
    expect(isContainer({ id: 'x', source: 'config' })).toBe(false);
  });

  test('a host without docker: true is not an SSH docker host', async () => {
    await refused(restartContainer.plan(lab().ctx, 'vps', { container: 'app' }), 404);
    expect(restartContainer.describe(lab([]).ctx).targets).toEqual([]);
    expect(containerState(`${ID} /app running x\nmore`)).toBeUndefined();
    // Every field must have Docker's shape, so nothing else reaches the run's log or result.
    const T = '2026-12-01T00:00:00.123456789Z';
    expect(containerState(`${ID} /app running ${T}`)).toEqual({ id: ID, name: 'app', status: 'running', startedAt: T });
    expect(containerState(`${ID} /app exited 0001-01-01T00:00:00Z`)?.status).toBe('exited');
    for (const odd of [
      `${ID} /app running not-a-time`,
      `${ID} /app SECRET ${T}`,
      `${ID} /a$b running ${T}`,
      `${ID} /${'a'.repeat(200)} running ${T}`,
      `${ID.slice(1)} /app running ${T}`,
    ])
      expect(containerState(odd), odd).toBeUndefined();
  });
});

describe('read-only probes', () => {
  test('every probe the runbooks issue while planning or reconciling passes the read-only executor', async () => {
    const sent: string[][] = [];
    const record = (f: ReturnType<typeof lab>) => ({
      ...f.ctx,
      ssh: {
        resolve: resolved,
        run: (target: SshTarget, argv: string[], ms: number) => {
          sent.push(argv);
          return f.ctx.ssh.run(target, argv, ms);
        },
      },
    });
    const ok = { stdout: 'loaded\n' };
    for (const target of [web, { ...web, sudo: false }, { ...web, unitUser: 'alice' }]) {
      const f = fake([box('web1')], reported, { targets: [target] });
      for (const unit of ['nginx.service', 'user/syncthing.service']) {
        f.replies.clear();
        for (const prefix of ['', 'sudo -n ']) {
          for (const scope of ['', '--user ', '--machine=alice@ --user ']) {
            const name = unit.replace('user/', '');
            f.replies.set(`${prefix}systemctl --no-pager ${scope}show --property=LoadState --value -- ${name}`, ok);
          }
        }
        const planned = await restartUnit.plan(record(f), 'web1', { unit });
        expect(planned.plan.blockers).toBeUndefined();
        await planned.steps[0]?.reconcile?.(record(f));
      }
      f.replies.set(VACUUM_STATE.join(' '), unitGone);
      f.replies.set(`${target.sudo ? 'sudo -n ' : ''}journalctl --no-pager --disk-usage`, {
        stdout: 'Archived and active journals take up 1G in the file system.',
      });
      const vacuum = await vacuumJournal.plan(record(f), 'web1', { size: '500M' });
      expect(vacuum.plan.blockers).toBeUndefined();
      await vacuum.steps[0]?.reconcile?.(record(f));
      f.replies.set(inspect('app').replace('sudo -n ', target.sudo ? 'sudo -n ' : ''), state(ID, 'app', 'running'));
      const container = await restartContainer.plan(record(f), 'web1', { container: 'app' });
      expect(container.plan.blockers).toBeUndefined();
      await container.steps[1]?.reconcile?.(record(f));
    }
    expect(sent.length).toBeGreaterThan(20);
    for (const argv of sent) expect(isReadOnly(argv), argv.join(' ')).toBe(true);
    // Every systemctl and journalctl, probe or step, never pages: --no-pager right after the binary.
    for (const argv of sent) {
      const at = argv.findIndex((word) => word === 'systemctl' || word === 'journalctl');
      if (at >= 0) expect(argv[at + 1], argv.join(' ')).toBe('--no-pager');
    }
  });
});

describe('assistant flow over MCP', () => {
  test('actions.plan → actions.request waits in Needs you; the owner approves and it runs over SSH', async () => {
    const config = parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
    identity_file: /srv/kw/id_ed25519
    known_hosts_file: /srv/kw/known_hosts
    hosts:
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
`);
    const ran: string[] = [];
    const ssh: HostExec = {
      resolve: resolved,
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
      { ssh, ownerLogin: true },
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
      expect(plan.steps[0].command).toBe('sudo -n systemctl --no-pager restart -- nginx.service');
      const requested = await call('actions.request', { planId: plan.id });
      expect(requested.run.status).toBe('awaiting-approval');
      // Nothing but the read-only probe has run.
      expect(ran).toEqual([
        'keepwatch@web1.example.test: systemctl --no-pager show --property=LoadState --value -- nginx.service',
      ]);
      const [approval] = engine.approvals();
      expect(approval?.status).toBe('pending');
      await engine.decide(approval?.id ?? '', 'approve');
      await engine.idle();
      expect(engine.get(requested.run.id)?.status).toBe('done');
      expect(ran.slice(1)).toEqual([
        'keepwatch@web1.example.test: sudo -n systemctl --no-pager restart -- nginx.service',
        'keepwatch@web1.example.test: systemctl --no-pager is-active -- nginx.service',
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

describe('unknown outcomes and what a run reports', () => {
  const STATE = 'systemctl --no-pager show --property=ActiveState,SubState,Job -- nginx.service';
  type Reply = { exitCode?: number; stdout?: string };
  type Script = (command: string) => Reply | Error | Promise<Reply>;

  /** An engine over one SSH host whose replies come from `script`; records every command. */
  function sshEngine(script: Script, dataDir?: string) {
    const ran: string[] = [];
    const ssh: HostExec = {
      resolve: resolved,
      run: async (_target, argv) => {
        const command = argv.join(' ');
        ran.push(command);
        if (command.includes('LoadState')) return { exitCode: 0, stdout: 'loaded\n', stderr: '' };
        const reply = await script(command);
        if (reply instanceof Error) throw reply;
        return { exitCode: reply.exitCode ?? 0, stdout: reply.stdout ?? '', stderr: '' };
      },
    };
    const make = () =>
      new ActionEngine(
        parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
    identity_file: /srv/kw/id_ed25519
    known_hosts_file: /srv/kw/known_hosts
    hosts:
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
`),
        {
          dataDir: dataDir ?? '/nonexistent',
          memory: !dataDir,
          demoSet: () => 'typical',
          details: () => [box('web1')],
          services: () => [],
          changed: () => {},
        },
        { ssh, reconcileTries: 2, reconcileMs: 1, drainMs: 20, ownerLogin: true },
      );
    const engine = make();
    const input = { runbookId: 'restart-unit', hostId: 'web1', params: { unit: 'nginx.service' } } as const;
    const start = async (on = engine) => on.run((await on.plan(input, 'owner')).id);
    return { engine, ran, start, make };
  }

  const lost = () => new UnknownStateError(Promise.resolve(), 'State unknown: check the host');
  const timedOut = () => new UnknownStateError(Promise.resolve(), 'Timed out after 180 s: check the host');

  test('a timed-out restart is probed: settled, the host is free again', async () => {
    const { engine, ran, start } = sshEngine((command) =>
      command.includes('restart') ? timedOut() : { stdout: 'ActiveState=active\nSubState=running\nJob=\n' },
    );
    try {
      const run = await start();
      await engine.idle();
      const done = engine.get(run.id);
      expect(done?.status).toBe('failed');
      expect(done?.held).toBeUndefined();
      expect(done?.result).toBe('State unknown, now nginx.service is active');
      // Never undone, never checked as if it had finished: only the read-only probe ran after it.
      expect(ran.slice(1)).toEqual(['sudo -n systemctl --no-pager restart -- nginx.service', STATE]);
      expect((await start()).status).toBe('running');
      await engine.idle();
    } finally {
      await engine.close();
    }
  });

  test('a lost connection while systemd still has a job holds the host until the owner releases it', async () => {
    const { engine, ran, start } = sshEngine((command) =>
      command.includes('restart') ? lost() : { stdout: 'ActiveState=activating\nSubState=start\nJob=42\n' },
    );
    try {
      const run = await start();
      await engine.idle();
      const held = engine.get(run.id);
      expect(held?.held).toBe('awaiting-release');
      expect(held?.result).toBe('State unknown: nginx.service is still activating');
      expect(ran.filter((command) => command === STATE)).toHaveLength(2);
      await expect(start()).rejects.toThrow('Host held after an unknown result: check it, then release it');
      const released = await engine.release(run.id);
      expect(released.held).toBeUndefined();
      expect(released.result).toBe('State unknown · released by owner');
      await refused(engine.release(run.id), 409);
      expect((await start()).status).toBe('running');
      await engine.idle();
    } finally {
      await engine.close();
    }
  });

  test('a host that stays unreachable stays held, across a restart of Keepwatch too', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-held-'));
    const { engine, start } = sshEngine(() => lost(), dataDir);
    const again = sshEngine(() => ({}), dataDir);
    try {
      const run = await start();
      await engine.idle();
      expect(engine.get(run.id)?.held).toBe('awaiting-release');
      expect(engine.get(run.id)?.result).toBe('State unknown: cannot read the service');
      await engine.close();
      const restarted = again.make();
      await expect(again.start(restarted)).rejects.toThrow('Host held after an unknown result');
      await restarted.release(run.id);
      expect((await again.start(restarted)).status).toBe('running');
      await restarted.idle();
      await restarted.close();
    } finally {
      await engine.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a run cut off by a Keepwatch restart comes back held', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kw-cut-'));
    let started = () => {};
    const inRestart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { engine, start } = sshEngine(async () => {
      started();
      return new Promise<never>(() => {});
    }, dataDir);
    const again = sshEngine(() => ({}), dataDir);
    try {
      const run = await start();
      await inRestart;
      // The process dies here; the next one finds the run still marked running.
      const restarted = again.make();
      const cut = restarted.get(run.id);
      expect(cut?.status).toBe('failed');
      expect(cut?.held).toBe('awaiting-release');
      expect(cut?.result).toBe('Interrupted by restart: check the host');
      await expect(again.start(restarted)).rejects.toThrow('Host held after an unknown result');
      await restarted.close();
    } finally {
      await engine.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('the restart worked, then the host became unreachable: applied, check failed, not held', async () => {
    const { engine, start } = sshEngine((command) => (command.includes('is-active') ? lost() : {}));
    try {
      const run = await start();
      await engine.idle();
      const done = engine.get(run.id);
      expect(done?.status).toBe('failed');
      expect(done?.result).toBe('Applied, but the check failed');
      expect(done?.held).toBeUndefined();
      expect(done?.steps.map((s) => s.state)).toEqual(['done', 'failed']);
      expect(done?.steps[1]?.output).toContain('Lost the host while checking');
      // A read-only check leaves nothing running: the host is free.
      expect((await start()).status).toBe('running');
      await engine.idle();
    } finally {
      await engine.close();
    }
  });

  test('cancelled during the restart: it finishes, nothing after it runs, the result says a change was made', async () => {
    let finish = () => {};
    const restarting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started = () => {};
    const inRestart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { engine, ran, start } = sshEngine(async (command) => {
      if (!command.includes('restart')) return { stdout: 'active' };
      started();
      await restarting;
      return {};
    });
    try {
      const run = await start();
      await inRestart;
      await engine.cancel(run.id);
      finish();
      await engine.idle();
      const done = engine.get(run.id);
      expect(done?.status).toBe('cancelled');
      expect(done?.result).toBe('Cancelled after a change was made');
      expect(done?.steps.map((s) => s.state)).toEqual(['done', 'skipped']);
      expect(ran.some((command) => command.includes('is-active'))).toBe(false);
    } finally {
      await engine.close();
    }
  });

  test('the plan from the engine warns that the restart cannot be undone', async () => {
    const { engine } = sshEngine(() => ({}));
    try {
      const plan = await engine.plan({ runbookId: 'restart-unit', hostId: 'web1', params: { unit: 'nginx.service' } });
      expect(plan.steps.map((s) => s.irreversible)).toEqual([true, undefined]);
    } finally {
      await engine.close();
    }
  });
});
