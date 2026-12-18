import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionEngine, ActionError } from '../src/actions/engine';
import {
  fingerprints,
  keyName,
  type LocalRun,
  parseResolved,
  resolveDestination,
  sameDestination,
} from '../src/actions/ssh-destination';
import { createSshExec, sshOptions } from '../src/actions/ssh-exec';
import type { HostExec, SshDestination, SshTarget } from '../src/actions/types';
import { parseConfig } from '../src/config';
import { DEST, SSH_FILES } from './runbooks-disk.fakes';

const dir = mkdtempSync(join(tmpdir(), 'kw-ssh-dest-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Two throwaway ed25519 public keys (no private halves anywhere). */
const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICi7vW9tz44AE8B7xqFmyMHE5GfkegR6YK+e5IIUYqX/';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIApnU/NsO5HMYyqNywgGo0M4tSHxGtywafjX5h85L+ZC';
const fp = (key: string) =>
  `SHA256:${createHash('sha256')
    .update(Buffer.from(key.split(' ')[1] ?? '', 'base64'))
    .digest('base64')
    .replace(/=+$/, '')}`;

const target: SshTarget = {
  hostId: 'web1',
  name: 'web1',
  ssh: 'web1-alias',
  sudo: true,
  units: ['nginx.service'],
  userUnits: [],
  docker: false,
  ...SSH_FILES,
};

const G = (lines: string[]) => `${lines.join('\n')}\n`;

test('ssh -G output: hostname, port and user, each once and plain', () => {
  expect(parseResolved(G(['user keepwatch', 'hostname 192.0.2.10', 'port 22', 'identityfile /x']))).toEqual({
    hostname: '192.0.2.10',
    port: 22,
    user: 'keepwatch',
    alias: undefined,
  });
  expect(parseResolved(G(['user k', 'hostname h.example.test', 'port 2222', 'hostkeyalias other']))?.alias).toBe(
    'other',
  );
  for (const odd of [
    ['user k', 'port 22'],
    ['user k', 'hostname h', 'hostname i', 'port 22'],
    ['user k;id', 'hostname h', 'port 22'],
    ['user k', 'hostname -oProxyCommand=x', 'port 22'],
    ['user k', 'hostname h', 'port 0'],
    ['user k', 'hostname h', 'port 70000'],
    ['user k', 'hostname h', 'port 22x'],
    ['user k', 'hostname h', 'port 22', 'hostkeyalias a b'],
  ])
    expect(parseResolved(G(odd)), odd.join(' / ')).toBeUndefined();
});

test('host keys are looked up as ssh does, and fingerprints read from both ssh-keygen formats', () => {
  expect(keyName({ hostname: 'h', port: 22 })).toBe('h');
  expect(keyName({ hostname: 'h', port: 2222 })).toBe('[h]:2222');
  expect(keyName({ hostname: 'h', port: 2222, alias: 'a' })).toBe('a');
  const a = fp(KEY_A);
  const b = fp(KEY_B);
  expect(fingerprints(`# Host h found: line 3\nh ED25519 ${b}\nh ED25519 ${a}\n`)).toEqual([a, b].sort());
  expect(fingerprints(`256 ${a} h (ED25519)\n256 ${a} h (ED25519)\n`)).toEqual([a]);
  expect(fingerprints('nothing')).toEqual([]);
});

test('resolving runs ssh -G with the pinned options, then ssh-keygen on the pinned known_hosts', async () => {
  const calls: string[][] = [];
  const replies: Record<string, { code: number; stdout: string }> = {
    ssh: { code: 0, stdout: G(['user keepwatch', 'hostname 192.0.2.10', 'port 2222']) },
    keygen: { code: 0, stdout: `[192.0.2.10]:2222 ED25519 ${fp(KEY_A)}\n` },
  };
  const run: LocalRun = async (binary, args) => {
    calls.push([binary, ...args]);
    return replies[binary] ?? { code: 1, stdout: '' };
  };
  const options = sshOptions(target);
  const resolve = () => resolveDestination(target, { ssh: 'ssh', keygen: 'keygen', env: {}, options, run });
  expect(await resolve()).toEqual({ hostname: '192.0.2.10', port: 2222, user: 'keepwatch', keys: [fp(KEY_A)] });
  expect(calls).toEqual([
    ['ssh', '-G', ...options, '--', 'web1-alias'],
    ['keygen', '-l', '-F', '[192.0.2.10]:2222', '-f', '/srv/kw/known_hosts'],
  ]);
  replies.keygen = { code: 1, stdout: '' };
  await expect(resolve()).rejects.toThrow('No known host key for this SSH host');
  replies.ssh = { code: 255, stdout: '' };
  await expect(resolve()).rejects.toThrow('Cannot resolve the SSH host');
});

test('the real ssh and ssh-keygen: our options parse, and the pinned known_hosts decides the keys', async () => {
  if (!existsSync('/usr/bin/ssh') || !existsSync('/usr/bin/ssh-keygen')) return;
  const known = join(dir, 'known_hosts');
  writeFileSync(known, `192.0.2.10 ${KEY_A}\n192.0.2.10 ${KEY_B}\n192.0.2.11 ${KEY_B}\n`);
  const exec = createSshExec();
  const pinned = { ...target, ssh: 'keepwatch@192.0.2.10', knownHostsFile: known };
  const found = await exec.resolve(pinned);
  expect(found.hostname).toBe('192.0.2.10');
  expect(found.user).toBe('keepwatch');
  if (found.port === 22) expect(found.keys).toEqual([fp(KEY_A), fp(KEY_B)].sort());
  // The key set is part of the binding: another key there is another binding.
  writeFileSync(known, `192.0.2.10 ${KEY_B}\n`);
  if (found.port === 22) expect(sameDestination(await exec.resolve(pinned), found)).toBe(false);
  await expect(exec.resolve({ ...pinned, ssh: 'keepwatch@192.0.2.99' })).rejects.toThrow(
    'No known host key for this SSH host',
  );
});

test('a command is refused before ssh starts when the host resolves elsewhere now', async () => {
  const marker = join(dir, 'ran');
  const ssh = join(dir, 'fake-ssh');
  writeFileSync(ssh, `#!/bin/sh\ntouch ${marker}\necho ok\n`, { mode: 0o755 });
  let now: SshDestination = DEST;
  const exec = createSshExec({ ssh, resolve: async () => now });
  const bound = { ...target, bound: DEST };
  expect((await exec.run(bound, ['true'], 5000)).stdout).toBe('ok');
  rmSync(marker);
  for (const changed of [
    { ...DEST, hostname: '192.0.2.66' },
    { ...DEST, port: 2222 },
    { ...DEST, user: 'root' },
    { ...DEST, keys: [`SHA256:${'B'.repeat(43)}`] },
    { ...DEST, keys: [...DEST.keys, `SHA256:${'B'.repeat(43)}`] },
  ]) {
    now = changed;
    const error = await exec.run(bound, ['true'], 5000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('SSH host changed since the plan: plan again');
    expect(existsSync(marker)).toBe(false);
  }
  now = DEST;
  await expect(exec.run({ ...target }, ['true'], 5000)).rejects.toThrow('SSH host not resolved');
});

const config = (extra = '') =>
  parseConfig(`
mode: live
actions:
  enabled: true
  ssh:
    identity_file: ~/.ssh/keepwatch
${extra}    hosts:
      - { host_id: web1, ssh: web1-alias, units: [nginx.service] }
`);

test('config: identity_file is required with hosts, paths are plain, and ~ expands', () => {
  const parsed = config();
  expect(parsed.actions.ssh.identity_file).toBe('~/.ssh/keepwatch');
  expect(parsed.actions.ssh.known_hosts_file).toBe('~/.ssh/known_hosts');
  expect(() => parseConfig('mode: live\nactions:\n  ssh:\n    hosts:\n      - { host_id: web1, ssh: web1 }\n')).toThrow(
    'Invalid Keepwatch config',
  );
  // Or each host its own.
  const own = parseConfig(
    'mode: live\nactions:\n  ssh:\n    hosts:\n      - { host_id: web1, ssh: web1, identity_file: /k, known_hosts_file: /kh }\n',
  );
  expect(own.actions.ssh.hosts[0]?.identity_file).toBe('/k');
  for (const bad of ['relative', '/a b', '/a%d', '/a=b', "/it's", '~user/key', '/k\n'])
    expect(() => config(`    known_hosts_file: ${JSON.stringify(bad)}\n`), bad).toThrow('Invalid Keepwatch config');
});

function engine(resolve: () => Promise<SshDestination>, ran: string[] = []) {
  const ssh: HostExec = {
    resolve,
    run: async (_t, argv) => {
      const command = argv.join(' ');
      ran.push(command);
      if (command.includes('LoadState')) return { exitCode: 0, stdout: 'loaded\n', stderr: '' };
      if (command.includes('is-active')) return { exitCode: 0, stdout: 'active\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  return new ActionEngine(
    config(),
    {
      dataDir: '/nonexistent',
      memory: true,
      demoSet: () => 'typical',
      details: () => [{ id: 'web1', name: 'web1', kind: 'device', status: 'ok' }],
      services: () => [],
      changed: () => {},
    },
    { ssh, ownerLogin: true },
  );
}

const input = { runbookId: 'restart-unit', hostId: 'web1', params: { unit: 'nginx.service' } } as const;

test('a plan shows and binds where it connects; a changed host means plan again', async () => {
  let now: SshDestination = DEST;
  const ran: string[] = [];
  const e = engine(async () => now, ran);
  try {
    const plan = await e.plan(input, 'owner');
    expect(plan.dryRun?.[0]?.label).toBe(`SSH keepwatch@192.0.2.10:22 · ${DEST.keys[0]}`);
    // Repointed between plan and run (same alias, another trusted machine): refused, nothing ran, plan dropped.
    now = { ...DEST, hostname: '192.0.2.66', keys: [`SHA256:${'C'.repeat(43)}`] };
    const before = ran.length;
    const error = await e.run(plan.id).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ActionError);
    expect((error as ActionError).status).toBe(409);
    expect((error as Error).message).toBe('SSH host changed since the plan: plan again');
    expect(ran.length).toBe(before);
    now = DEST;
    await expect(e.run(plan.id)).rejects.toThrow('Plan not found');
    // A fresh plan runs.
    const again = await e.plan(input, 'owner');
    expect((await e.run(again.id)).status).toBe('running');
    await e.idle();
    expect(ran).toContain('sudo -n systemctl --no-pager restart -- nginx.service');
  } finally {
    await e.close();
  }
});

test('an approval is refused when the host changed since the assistant planned it', async () => {
  let now: SshDestination = DEST;
  const e = engine(async () => now);
  try {
    const plan = await e.plan(input);
    const run = await e.run(plan.id, 'assistant', 'claude');
    const approval = e.approvals().find((a) => a.runId === run.id);
    now = { ...DEST, port: 2200 };
    await expect(e.decide(approval?.id ?? '', 'approve')).rejects.toThrow('SSH host changed since the plan');
    expect(e.get(run.id)?.status).toBe('awaiting-approval');
    // The owner can still deny it.
    expect((await e.decide(approval?.id ?? '', 'deny')).status).toBe('denied');
  } finally {
    await e.close();
  }
});

test('no plan for a host whose key is not in known_hosts, or that does not resolve', async () => {
  for (const [why, message] of [
    ['No known host key for this SSH host', 'No known host key for this SSH host'],
    ['spawn /secret/path ENOENT', 'Cannot resolve the SSH host'],
  ] as const) {
    const e = engine(() => Promise.reject(new Error(why)));
    try {
      const error = await e.plan(input, 'owner').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ActionError);
      expect((error as Error).message).toBe(message);
    } finally {
      await e.close();
    }
  }
});
