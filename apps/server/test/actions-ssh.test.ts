import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionEngine } from '../src/actions/engine';
import { createSshExec, sshArgs } from '../src/actions/ssh-exec';
import { type SshTarget, UnknownStateError } from '../src/actions/types';
import { parseConfig } from '../src/config';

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
};

const config = (hosts: string) =>
  parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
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
  ];
  for (const hosts of bad) expect(() => config(hosts), hosts).toThrow('Invalid Keepwatch config');
});

test('ssh argv: strict options, quoted argv, remote timeout', () => {
  const args = sshArgs('keepwatch@web1.example.test', ['systemctl', 'is-active', '--', 'x; rm -rf / $(id)'], 30);
  expect(args.slice(0, -2)).toEqual([
    '-T',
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
    '--',
  ]);
  expect(args.at(-2)).toBe('keepwatch@web1.example.test');
  expect(args.at(-1)).toEndWith(` LC_ALL=C timeout -k 10 30s systemctl is-active -- 'x; rm -rf / $(id)'`);
  expect(sshArgs('h', ["it's"], 1).at(-1)).toEndWith(`'it'\\''s'`);
  expect(() => sshArgs('h', ['echo', 'a\nb'], 1)).toThrow('Invalid command');
  expect(() => sshArgs('h', [], 1)).toThrow('Invalid command');
  expect(() => sshArgs('-oProxyCommand=sh', ['true'], 1)).toThrow('Invalid destination');
});

test('runs through ssh and returns exit code and output', async () => {
  const ssh = fakeSsh('echo', 'for a; do dest=$prev; prev=$a; done; echo "dest=$dest"; echo warn >&2; exit 3');
  const out = await createSshExec({ ssh }).run(target, ['systemctl', 'is-active', '--', 'nginx.service'], 5000);
  expect(out).toEqual({ exitCode: 3, stdout: 'dest=keepwatch@web1.example.test', stderr: 'warn', truncated: false });
});

test('keeps only the tail of long output', async () => {
  const ssh = fakeSsh('long', 'head -c 2500000 /dev/zero | tr "\\0" "a"; echo; echo end');
  const out = await createSshExec({ ssh }).run(target, ['true'], 5000);
  expect(out.truncated).toBe(true);
  expect(out.stdout.length).toBeLessThanOrEqual(1024 * 1024);
  expect(out.stdout).toEndWith('end');
});

test('a failure before login is a plain error', async () => {
  const ssh = fakeSsh('refused', 'echo "ssh: connect to host web1 port 22: Connection refused" >&2; exit 255');
  await expect(createSshExec({ ssh }).run(target, ['true'], 5000)).rejects.toThrow('SSH failed: Connection refused');
});

test('a lost connection or a killed ssh leaves the state unknown', async () => {
  const lost = fakeSsh('lost', 'echo started; exit 255');
  const error = await createSshExec({ ssh: lost, graceMs: 10 })
    .run(target, ['true'], 1000)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UnknownStateError);

  const hang = fakeSsh('hang', 'exec sleep 5');
  const killed = await createSshExec({ ssh: hang, graceMs: 50 })
    .run(target, ['true'], 100)
    .catch((e: unknown) => e);
  expect(killed).toBeInstanceOf(UnknownStateError);
});

test('exit 124 is the remote timeout: nothing left running', async () => {
  const ssh = fakeSsh('timeout', 'exit 124');
  await expect(createSshExec({ ssh }).run(target, ['sleep', '9'], 2000)).rejects.toThrow('timed out after 2 s');
});

test('the engine hands runbooks only configured SSH hosts and their security scan', async () => {
  const parsed = config(`
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service] }
`);
  const seen: unknown[] = [];
  const engine = new ActionEngine(
    parsed,
    {
      dataDir: '/nonexistent',
      memory: true,
      demoSet: () => 'typical',
      details: () => [{ id: 'web1', name: 'Web one', kind: 'device', status: 'ok' }],
      services: () => [],
      security: (hostId) =>
        hostId === 'web1'
          ? { hostId, attemptedAt: '2026-12-11T00:00:00Z', updates: [], targets: [], warnings: [] }
          : undefined,
      changed: () => {},
    },
    {
      ssh: { run: () => Promise.reject(new Error('not in this test')) },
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
            seen.push(ctx.sshTarget(hostId), ctx.sshTarget('other'), ctx.security(hostId)?.hostId);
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
  expect(seen).toEqual([{ ...target, name: 'Web one' }, undefined, 'web1']);
  await engine.close();
});
