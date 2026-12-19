import { expect, test } from 'bun:test';
import { shellQuote, sshCommand, sshDestination } from '@keepwatch/shared';

test('ssh destinations never start with a dash and carry no shell or control characters', () => {
  for (const ok of ['alpha', 'dev@alpha.lan', '[fd00::1]', 'host-1.example.test']) expect(sshDestination(ok)).toBe(ok);
  for (const bad of [
    '',
    '-oProxyCommand=touch x',
    '-p',
    'a b',
    "a'b",
    'a;b',
    'a\nb',
    'a$b',
    'x'.repeat(256),
    undefined,
  ])
    expect(sshDestination(bad)).toBeNull();
});

test('the ssh command ends options, quotes the folder, and opens a login shell there', () => {
  expect(sshCommand('alpha', '/srv/app')).toBe(`ssh -t -- 'alpha' 'cd '\\''/srv/app'\\'' && exec "$SHELL" -l'`);
  expect(sshCommand('-oProxyCommand=x', '/srv/app')).toBeNull();
  expect(sshCommand(undefined, '/srv/app')).toBeNull();
  expect(sshCommand('alpha', 'relative')).toBeNull();
  expect(sshCommand('alpha', '/srv/a\nb')).toBeNull();
  expect(shellQuote("it's")).toBe(`'it'\\''s'`);
});

test('what the remote shell runs is exactly cd <folder>, whatever the folder holds', async () => {
  // Undo the local shell's quoting the way sh does, then run the remote command in a real shell with $SHELL=echo.
  const path = `/tmp/it's $(touch pwned) "here"; rm -rf ~`;
  const cmd = sshCommand('alpha', path) ?? '';
  const local = Bun.spawnSync(['sh', '-c', `set -- ${cmd.slice('ssh '.length)}; printf '%s\\n' "$@"`]);
  const argv = local.stdout.toString().trimEnd().split('\n');
  expect(argv.slice(0, 3)).toEqual(['-t', '--', 'alpha']);
  const remote = argv.slice(3).join('\n');
  const trace = Bun.spawnSync(['sh', '-c', `cd() { printf '%s' "$1"; exit 0; }; ${remote}`], {
    env: { SHELL: '/bin/false', PATH: '/usr/bin:/bin' },
  });
  expect(trace.stdout.toString()).toBe(path);
});
