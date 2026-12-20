import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionEngine } from '../src/actions/engine';
import { show } from '../src/actions/runbooks/disk';
import { createSshExec, isReadOnly, readOnlyExec, sshArgs } from '../src/actions/ssh-exec';
import { type SshTarget, UnknownStateError } from '../src/actions/types';
import { parseConfig } from '../src/config';
import { DEST, resolved, SSH_FILES } from './runbooks-disk.fakes';

const dir = mkdtempSync(join(tmpdir(), 'kw-ssh-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in for /usr/bin/ssh: never contacts anything. */
function fakeSsh(name: string, body: string) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const target: SshTarget = {
  hostId: 'web1',
  name: 'web1',
  ssh: 'keepwatch@web1.example.test',
  sudo: true,
  units: ['nginx.service'],
  userUnits: [],
  docker: false,
  ...SSH_FILES,
  bound: DEST,
};

const config = (hosts: string) =>
  parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
    identity_file: /srv/kw/id_ed25519
    known_hosts_file: /srv/kw/known_hosts
    hosts:
${hosts}
`);

test('config accepts SSH hosts with allowlisted units', () => {
  const parsed = config(`
      - host_id: web1
        ssh: keepwatch@web1.example.test
        units: [nginx.service, certbot.timer]
        user_units: [syncthing.service]
        unit_user: alice
      - host_id: vps
        ssh: vps-alias
        sudo: false
`);
  const [web, vps] = parsed.actions.ssh.hosts;
  expect(web).toEqual({
    host_id: 'web1',
    ssh: 'keepwatch@web1.example.test',
    sudo: true,
    units: ['nginx.service', 'certbot.timer'],
    user_units: ['syncthing.service'],
    unit_user: 'alice',
    docker: false,
  });
  expect(vps?.sudo).toBe(false);
  expect(parseConfig('mode: live').actions.ssh.hosts).toEqual([]);
});

test("config: a user_units entry may name its user; it's kept as written, and needs sudo", () => {
  const parsed = config(`
      - host_id: fleet3
        ssh: keepwatch@fleet3
        unit_user: jhammond
        user_units: [syncthing.service, t3code.service, user/alice/x.service, user/notes.service]
`);
  expect(parsed.actions.ssh.hosts[0]?.user_units).toEqual([
    'syncthing.service',
    't3code.service',
    'user/alice/x.service',
    'notes.service',
  ]);
  const bad = [
    '      - { host_id: web1, ssh: keepwatch@web1, sudo: false, user_units: [user/alice/x.service] }',
    '      - { host_id: web1, ssh: keepwatch@web1, sudo: false, user_units: [user/keepwatch/x.service] }',
    '      - { host_id: web1, ssh: web1, user_units: [user/Alice/x.service] }',
    '      - { host_id: web1, ssh: web1, user_units: ["user/a;id/x.service"] }',
    '      - { host_id: web1, ssh: web1, user_units: [user/alice/x] }',
    '      - { host_id: web1, ssh: web1, user_units: [user/alice/bob/x.service] }',
    '      - { host_id: web1, ssh: web1, user_units: [x.service, user/x.service] }',
    '      - { host_id: web1, ssh: web1, user_units: [user/alice/x.service, user/alice/x.service] }',
  ];
  for (const hosts of bad) expect(() => config(hosts), hosts).toThrow('Invalid Keepwatch config');
});

test('config refuses destinations, units and keys that could smuggle options or shell', () => {
  const bad = [
    '      - { host_id: web1, ssh: "-oProxyCommand=sh" }',
    '      - { host_id: web1, ssh: "web1 -p 22" }',
    '      - { host_id: web1, ssh: "web1;id" }',
    '      - { host_id: web1, ssh: web1, units: ["nginx"] }',
    '      - { host_id: web1, ssh: web1, units: ["nginx.service;id"] }',
    '      - { host_id: web1, ssh: web1, units: ["-nginx.service"] }',
    '      - { host_id: web1, ssh: web1, units: ["a\\\\x2d.service"] }',
    '      - { host_id: web1, ssh: web1, units: [a.service], user_units: [a.service] }',
    '      - { host_id: web1, ssh: web1, password: hunter2 }',
    '      - { host_id: web1, ssh: web1, unit_user: "root;id" }',
    '      - { host_id: web1, ssh: web1, sudo: false, unit_user: alice }',
    '      - { host_id: web1, ssh: web1 }\n      - { host_id: web1, ssh: web2 }',
    // One machine, one host id: two ids for one destination could run two actions on it at once.
    '      - { host_id: web1, ssh: keepwatch@web1 }\n      - { host_id: web-one, ssh: keepwatch@web1 }',
    '      - { host_id: web1, ssh: web1 }\n      - { host_id: web-one, ssh: WEB1 }',
  ];
  for (const hosts of bad) expect(() => config(hosts), hosts).toThrow('Invalid Keepwatch config');
});

test('ssh argv: strict options, quoted argv, remote timeout', () => {
  const args = sshArgs(target, ['systemctl', '--no-pager', 'is-active', '--', 'x; rm -rf / $(id)'], 30);
  expect(args.slice(0, -2)).toEqual([
    '-T',
    '-F',
    '/dev/null',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'PasswordAuthentication=no',
    '-o',
    'KbdInteractiveAuthentication=no',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'RequestTTY=no',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ControlPersist=no',
    // Only the configured key, only the configured known_hosts, never written to.
    '-o',
    'PreferredAuthentications=publickey',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityFile=/srv/kw/id_ed25519',
    '-o',
    'CertificateFile=none',
    '-o',
    'UserKnownHostsFile=/srv/kw/known_hosts',
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'CheckHostIP=no',
    // Where the plan resolved to, explicitly: a repointed alias can't redirect the command.
    '-o',
    'HostName=192.0.2.10',
    '-o',
    'Port=22',
    '-o',
    'User=keepwatch',
    '--',
  ]);
  expect(args.at(-2)).toBe('keepwatch@web1.example.test');
  expect(args.at(-1)).toEndWith(` LC_ALL=C timeout -k 10 30s systemctl --no-pager is-active -- 'x; rm -rf / $(id)'`);
  expect(sshArgs({ ...target, ssh: 'h' }, ["it's"], 1).at(-1)).toEndWith(`'it'\\''s'`);
  expect(() => sshArgs({ ...target, ssh: 'h' }, ['echo', 'a\nb'], 1)).toThrow('Invalid command');
  expect(() => sshArgs({ ...target, ssh: 'h' }, [], 1)).toThrow('Invalid command');
  expect(() => sshArgs({ ...target, ssh: '-oProxyCommand=sh' }, ['true'], 1)).toThrow('Invalid destination');
  // Never without a plan's binding.
  expect(() => sshArgs({ ...target, bound: undefined }, ['true'], 1)).toThrow('SSH host not resolved');
  for (const identityFile of ['relative/key', '/srv/a b', '/srv/%d/key', '/srv/k=v', "/srv/it's"])
    expect(() => sshArgs({ ...target, identityFile }, ['true'], 1), identityFile).toThrow('Invalid SSH file path');
});

test('the plan preview and the executor quote argv with one function', () => {
  const argv = ['systemctl', '--no-pager', 'restart', '--', "it's $(id) `x` a b", 'a\\b', '', '-x=1,2'];
  const line = sshArgs({ ...target, ssh: 'h' }, argv, 7).at(-1) ?? '';
  // What the owner approves (the preview) is exactly what the executor sends after its fixed prefix.
  expect(line).toEndWith(` LC_ALL=C ${show(['timeout', '-k', '10', '7s', ...argv])}`);
  expect(show(argv)).toBe(`systemctl --no-pager restart -- 'it'\\''s $(id) \`x\` a b' 'a\\b' '' -x=1,2`);
});

test('runs through ssh and returns exit code and output', async () => {
  const ssh = fakeSsh('echo', 'for a; do dest=$prev; prev=$a; done; echo "dest=$dest"; echo warn >&2; exit 3');
  const out = await createSshExec({ ssh, resolve: resolved }).run(
    target,
    ['systemctl', '--no-pager', 'is-active', '--', 'nginx.service'],
    5000,
  );
  expect(out).toEqual({ exitCode: 3, stdout: 'dest=keepwatch@web1.example.test', stderr: 'warn', truncated: false });
});

test('keeps only the tail of long output', async () => {
  const ssh = fakeSsh('long', 'head -c 2500000 /dev/zero | tr "\\0" "a"; echo; echo end');
  const out = await createSshExec({ ssh, resolve: resolved }).run(target, ['true'], 5000);
  expect(out.truncated).toBe(true);
  expect(out.stdout.length).toBeLessThanOrEqual(1024 * 1024);
  expect(out.stdout).toEndWith('end');
});

test('only a failure to start ssh at all proves nothing ran', async () => {
  const error = await createSshExec({ ssh: join(dir, 'missing'), resolve: resolved })
    .run(target, ['true'], 5000)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(UnknownStateError);
  expect((error as Error).message).toStartWith('SSH failed:');
});

test('exit 255 is always unknown, even when stderr looks like a failure before login', async () => {
  // The remote command's stderr arrives on the same stream as ssh's own, so this text proves nothing.
  const looksEarly = fakeSsh('refused', 'echo "ssh: connect to host web1 port 22: Connection refused" >&2; exit 255');
  const early = await createSshExec({ ssh: looksEarly, resolve: resolved, settleMs: 1 })
    .run(target, ['true'], 5000)
    .catch((e: unknown) => e);
  expect(early).toBeInstanceOf(UnknownStateError);
  expect((early as Error).message).toBe('State unknown: check the host');

  const lost = fakeSsh('lost', 'echo started; exit 255');
  const error = await createSshExec({ ssh: lost, resolve: resolved, graceMs: 10 })
    .run(target, ['true'], 1000)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UnknownStateError);

  const hang = fakeSsh('hang', 'exec sleep 5');
  const killed = await createSshExec({ ssh: hang, resolve: resolved, graceMs: 50 })
    .run(target, ['true'], 100)
    .catch((e: unknown) => e);
  expect(killed).toBeInstanceOf(UnknownStateError);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('the deadline kills ssh and everything in its process group', async () => {
  const pids = join(dir, 'group.pids');
  // A ProxyCommand-like child in ssh's group, then ssh itself hangs.
  const ssh = fakeSsh('group', `sleep 30 & echo $! > ${pids}; exec sleep 30`);
  const error = await createSshExec({ ssh, resolve: resolved, graceMs: 50, settleMs: 1 })
    .run(target, ['true'], 100)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UnknownStateError);
  const child = Number(await Bun.file(pids).text());
  for (let i = 0; i < 50 && alive(child); i++) await Bun.sleep(10);
  expect(alive(child)).toBe(false);
});

test('the deadline settles the step even when a straggler outside the group keeps stderr open', async () => {
  const pids = join(dir, 'straggler.pids');
  // setsid: a new session, out of reach of the group kill, still holding ssh's stdout and stderr.
  const ssh = fakeSsh('straggler', `setsid sleep 30 & echo $! > ${pids}; exec sleep 30`);
  const started = Date.now();
  const error = await createSshExec({ ssh, resolve: resolved, graceMs: 50, settleMs: 1 })
    .run(target, ['true'], 100)
    .catch((e: unknown) => e);
  try {
    expect(error).toBeInstanceOf(UnknownStateError);
    expect((error as Error).message).toBe('State unknown: check the host');
    // 1 s (the minimum remote timeout) plus grace: never waits for the straggler.
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    const pid = Number(await Bun.file(pids).text());
    if (pid > 1) process.kill(pid, 'SIGKILL');
  }
});

test('a remote timeout (124, or 137 after -k) is unknown: a daemon may still be doing the work', async () => {
  for (const code of [124, 137]) {
    const ssh = fakeSsh(`timeout${code}`, `exit ${code}`);
    const error = await createSshExec({ ssh, resolve: resolved, settleMs: 1 })
      .run(target, ['sleep', '9'], 2000)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnknownStateError);
    expect((error as Error).message).toBe('Timed out after 2 s: check the host');
  }
});

test('the read-only executor runs the exact probes and refuses everything else', async () => {
  const format = '{{.Id}} {{.Name}} {{.State.Status}} {{.State.StartedAt}}';
  const id = 'a'.repeat(64);
  const reads = [
    ['systemctl', '--no-pager', 'show', '--property=LoadState', '--value', '--', 'nginx.service'],
    ['systemctl', '--no-pager', 'show', '--property=ActiveState,SubState,Job', '--', 'nginx.service'],
    ['systemctl', '--no-pager', '--user', 'show', '--property=LoadState', '--value', '--', 'syncthing.service'],
    [
      'sudo',
      '-n',
      'systemctl',
      '--no-pager',
      '--machine=alice@',
      '--user',
      'show',
      '--property=LoadState',
      '--value',
      '--',
      's.service',
    ],
    ['sudo', '-n', 'docker', 'inspect', '--type', 'container', '--format', format, '--', 'app'],
    ['docker', 'inspect', '--type', 'container', '--format', format, '--', id],
    ['sudo', '-n', 'journalctl', '--no-pager', '--disk-usage'],
    [
      'systemctl',
      '--no-pager',
      'show',
      '--property=ActiveState,SubState,Job',
      '--',
      'keepwatch-journal-vacuum.service',
    ],
  ];
  const writes = [
    ['sudo', '-n', 'systemctl', '--no-pager', 'restart', '--', 'nginx.service'],
    ['systemctl', '--no-pager', '--user', 'restart', '--', 'syncthing.service'],
    // Options that take the next word as their value: the real verb hides behind them.
    ['systemctl', '--no-pager', '--property', 'show', 'restart', '--', 'example.service'],
    ['systemctl', '--no-pager', '-p', 'show', 'restart', '--', 'example.service'],
    ['systemctl', '--no-pager', '--machine', 'show', 'restart', '--', 'example.service'],
    ['systemctl', '--no-pager', '-H', 'show', 'stop', '--', 'example.service'],
    ['systemctl', '--no-pager', '--user', '--property', 'show', 'restart', 'example.service'],
    ['systemctl', '--no-pager', 'show', '--property=LoadState', '--value', '--', 'nginx.service', 'restart'],
    ['systemctl', '--no-pager', 'show', '--property=LoadState', '--value', 'nginx.service'],
    ['systemctl', '--no-pager', 'show', '--property=LoadState', '--value', '--', '-nginx.service'],
    [
      'systemctl',
      '--no-pager',
      '--machine=root@host',
      '--user',
      'show',
      '--property=LoadState',
      '--value',
      '--',
      's.service',
    ],
    ['systemctl', '--no-pager', 'is-active', '--', 'nginx.service'],
    // Without --no-pager: not the exact probe.
    ['systemctl', 'show', '--property=LoadState', '--value', '--', 'nginx.service'],
    ['sudo', '-n', 'journalctl', '--disk-usage'],
    ['docker', '--config', 'inspect', 'restart', 'app'],
    ['docker', '-H', 'inspect', 'restart', 'app'],
    ['docker', '-c', 'ps', 'restart', 'app'],
    ['docker', '--context', 'inspect', 'restart', '--', 'app'],
    ['docker', '--log-level', 'ps', 'rm', '-f', 'app'],
    ['docker', 'inspect', '--type', 'container', '--format', '{{.Id}}', '--', 'app'],
    ['docker', 'inspect', '--type', 'container', '--format', format, '--', 'app', 'db'],
    ['docker', 'inspect', '--type', 'container', '--format', format, '--', '--help'],
    ['sudo', '-n', 'docker', 'restart', '--', 'app'],
    ['docker', 'ps', '-a'],
    ['docker', '-H', 'tcp://x', 'ps'],
    ['journalctl', '-D', '--disk-usage', '--vacuum-size=1M'],
    ['journalctl', '--directory', '--disk-usage', '--rotate'],
    ['journalctl', '--no-pager', '--disk-usage', '--rotate'],
    ['sudo', '-n', 'journalctl', '--vacuum-size=500M'],
    [
      'sudo',
      '-n',
      'systemd-run',
      '--unit=keepwatch-journal-vacuum.service',
      '--collect',
      '--wait',
      '--quiet',
      '--',
      'journalctl',
      '--vacuum-size=500M',
    ],
    ['pgrep', '-f', '--', 'journalctl --vacuum-size[=]'],
    ['pgrep', '-f', '--signal', 'KILL', 'journalctl --vacuum-size[=]'],
    ['pgrep', '--signal', '-f', '--', 'journalctl --vacuum-size[=]'],
    ['pkill', '-f', '--', 'journalctl --vacuum-size[=]'],
    ['pgrep', '-f', '--', 'sshd'],
    ['sudo', 'systemctl', '--no-pager', 'show', '--property=LoadState', '--value', '--', 'nginx.service'],
    ['sudo', '-n', '-u', 'alice', 'journalctl', '--no-pager', '--disk-usage'],
    ['sudo', '-n', 'sudo', '-n', 'journalctl', '--no-pager', '--disk-usage'],
    ['sh', '-c', 'systemctl --no-pager show'],
  ];
  for (const argv of reads) expect(isReadOnly(argv), argv.join(' ')).toBe(true);
  for (const argv of writes) expect(isReadOnly(argv), argv.join(' ')).toBe(false);
  const ran: string[] = [];
  const probe = readOnlyExec({
    resolve: resolved,
    run: async (_t, argv) => {
      ran.push(argv.join(' '));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  await probe.run(target, ['journalctl', '--no-pager', '--disk-usage'], 1000);
  await expect(
    probe.run(target, ['sudo', '-n', 'systemctl', '--no-pager', 'restart', '--', 'nginx.service'], 1000),
  ).rejects.toThrow('Planning cannot change anything');
  expect(ran).toEqual(['journalctl --no-pager --disk-usage']);
});

test('the engine hands runbooks only configured SSH hosts, and planning only a read-only executor', async () => {
  const parsed = config(`
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
`);
  const seen: unknown[] = [];
  const sent: string[] = [];
  const engine = new ActionEngine(
    parsed,
    {
      dataDir: '/nonexistent',
      memory: true,
      demoSet: () => 'typical',
      details: () => [{ id: 'web1', name: 'Web one', kind: 'device', status: 'ok' }],
      services: () => [],
      changed: () => {},
    },
    {
      ownerLogin: true,
      ssh: {
        resolve: resolved,
        run: async (_t, argv) => {
          sent.push(argv.join(' '));
          return { exitCode: 0, stdout: 'active', stderr: '' };
        },
      },
      runbooks: [
        {
          id: 'run-command',
          describe: (ctx) => ({
            id: 'run-command',
            name: 'Test',
            icon: 'term',
            why: 'Test',
            risk: 'none',
            targets: ctx.sshTarget('web1') ? ['web1'] : [],
            params: [],
            snapshot: false,
          }),
          async plan(ctx, hostId) {
            const ssh = ctx.sshTarget(hostId);
            seen.push(ssh, ctx.sshTarget('other'));
            if (ssh) {
              // A plan may probe, but a write fails before it reaches ssh.
              const show = [
                'systemctl',
                '--no-pager',
                'show',
                '--property=LoadState',
                '--value',
                '--',
                'nginx.service',
              ];
              seen.push((await ctx.ssh.run(ssh, show, 1000)).stdout);
              const write = await ctx.ssh
                .run(ssh, ['sudo', '-n', 'systemctl', '--no-pager', 'restart', '--', 'nginx.service'], 1000)
                .catch((e: Error) => e.message);
              seen.push(write);
            }
            return {
              plan: { runbookId: 'run-command', hostId, params: {}, steps: [], risk: 'none', snapshot: false },
              steps: [],
            };
          },
        },
      ],
    },
  );
  expect(engine.view().runbooks[0]?.targets).toEqual(['web1']);
  await engine.plan({ runbookId: 'run-command', hostId: 'web1', params: {} });
  expect(seen).toEqual([{ ...target, name: 'Web one' }, undefined, 'active', 'Planning cannot change anything']);
  expect(sent).toEqual(['systemctl --no-pager show --property=LoadState --value -- nginx.service']);
  await engine.close();
});

test('regression: 255 with empty stdout and early-looking stderr keeps the host locked', async () => {
  // Plans probe fine; the restart dies with ssh's exit code and a message the remote command could have printed.
  const ssh = fakeSsh(
    'restart-255',
    `for a; do last=$a; done
case "$last" in
  *LoadState*) echo loaded ;;
  *" restart "*) echo "ssh: connect to host web1 port 22: Connection refused" >&2; exit 255 ;;
  *) echo "Connection timed out" >&2; exit 255 ;;
esac`,
  );
  const engine = new ActionEngine(
    config('      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }'),
    {
      dataDir: '/nonexistent',
      memory: true,
      demoSet: () => 'typical',
      details: () => [{ id: 'web1', name: 'web1', kind: 'device', status: 'ok' }],
      services: () => [],
      changed: () => {},
    },
    {
      ssh: createSshExec({ ssh, resolve: resolved, settleMs: 1 }),
      reconcileTries: 1,
      reconcileMs: 1,
      ownerLogin: true,
    },
  );
  try {
    const input = { runbookId: 'restart-unit', hostId: 'web1', params: { unit: 'nginx.service' } } as const;
    const first = await engine.run((await engine.plan(input, 'owner')).id);
    await engine.idle();
    const done = engine.get(first.id);
    expect(done?.status).toBe('failed');
    expect(done?.held).toBe('awaiting-release');
    // Nothing proved the host settled (its probes fail too), so a second run stays blocked.
    const second = await engine.plan(input, 'owner');
    await expect(engine.run(second.id)).rejects.toThrow('Host held after an unknown result');
    // Until the owner has checked the host and releases it.
    expect((await engine.release(first.id)).held).toBeUndefined();
    const third = await engine.run((await engine.plan(input, 'owner')).id);
    expect(third.status).toBe('running');
    await engine.idle();
  } finally {
    await engine.close();
  }
});
