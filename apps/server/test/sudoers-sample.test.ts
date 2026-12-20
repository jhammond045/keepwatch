import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServiceSummary } from '@keepwatch/shared';
import { restartContainer, waits } from '../src/actions/runbooks/containers';
import { hostWaits, JOURNAL_SIZES, restartUnit, vacuumJournal } from '../src/actions/runbooks/hosts';
import type { ExecStep, SshTarget } from '../src/actions/types';
import { fake, SSH_FILES } from './runbooks-disk.fakes';

const saved = { waits: { ...waits }, hostWaits: { ...hostWaits } };
beforeAll(() => {
  Object.assign(waits, { restartMs: 1, healthMs: 1 });
  Object.assign(hostWaits, { unitMs: 1 });
});
afterAll(() => {
  Object.assign(waits, saved.waits);
  Object.assign(hostWaits, saved.hostWaits);
});

const docs = join(import.meta.dir, '../../../docs/sudoers');
/** The sample's rule lines: continuation lines joined, comments dropped, `Cmnd_Spec`s split on unescaped commas. */
function rules(file: string) {
  const text = readFileSync(join(docs, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .replaceAll('\\\n', ' ');
  return text
    .split('\n')
    .filter((line) => line.trim())
    .flatMap((line) => {
      const at = line.indexOf('NOPASSWD:');
      expect(line.startsWith('keepwatch ALL=(root) NOPASSWD:'), line).toBe(true);
      return line
        .slice(at + 'NOPASSWD:'.length)
        .split(/(?<!\\),(?![^[]*\])(?![0-9]*\})/)
        .map((spec) => spec.trim().replace(/\s+/g, ' '));
    });
}
/** A command as a literal sudoers line: absolute path, then each argument with `,` `:` `=` `\` escaped. */
const literal = ([bin, ...args]: string[]) =>
  [`/usr/bin/${bin}`, ...args.map((arg) => arg.replace(/[,:=\\]/g, (c) => `\\${c}`))].join(' ');

const ID = '0123456789abcdef'.repeat(4);
const target: SshTarget = {
  hostId: 'web1',
  name: 'web1',
  ssh: 'keepwatch@web1',
  sudo: true,
  units: ['nginx.service'],
  // A plain entry is unit_user's; one that names its user is that user's. The sample covers both.
  userUnits: ['syncthing.service', 'user/bob/notes.service'],
  unitUser: 'alice',
  docker: true,
  ...SSH_FILES,
};
const app: ServiceSummary = {
  id: 'web1:app',
  hostId: 'web1',
  name: 'app',
  state: 'running',
  ports: [],
  source: 'agent',
};

/** Every root command the SSH runbooks send (plans, steps, checks after an unknown end), for the sample config. */
async function rootCommands() {
  const f = fake([{ id: 'web1', name: 'web1', kind: 'device', status: 'ok' }], [app], { targets: [target] });
  const sent = new Map<string, string[]>();
  const ctx = {
    ...f.ctx,
    ssh: {
      resolve: f.ctx.ssh.resolve,
      run: async (_t: SshTarget, argv: string[]) => {
        if (argv[0] === 'sudo') sent.set(argv.join(' '), argv.slice(2));
        const k = argv.join(' ');
        const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });
        if (k.includes('LoadState')) return reply('loaded\n');
        if (k.includes('disk-usage')) return reply('Archived and active journals take up 1.0G in the file system.\n');
        if (k.includes('keepwatch-journal-vacuum')) return reply('ActiveState=inactive\nSubState=dead\nJob=\n');
        if (k.includes('ActiveState')) return reply('ActiveState=active\nSubState=running\nJob=\n');
        if (k.includes('is-active')) return reply('active\n');
        if (k.includes('inspect')) return reply(`${ID} /app running 2026-12-01T00:00:00Z\n`);
        return reply('');
      },
    },
  };
  const all = async (steps: ExecStep[]) => {
    for (const step of steps) {
      await step.run(ctx);
      await step.reconcile?.(ctx);
    }
  };
  for (const unit of ['nginx.service', 'user/syncthing.service', 'user/bob/notes.service'])
    await all((await restartUnit.plan(ctx, 'web1', { unit })).steps);
  for (const size of JOURNAL_SIZES) await all((await vacuumJournal.plan(ctx, 'web1', { size })).steps);
  await all((await restartContainer.plan(ctx, 'web1', { container: 'app' })).steps);
  return [...sent.values()];
}

test('the sudoers samples allow every root command the runbooks send, word for word', async () => {
  const base = rules('keepwatch');
  const docker = rules('keepwatch-docker').map((spec) => {
    const [bin, ...pattern] = spec.split(' ');
    return { bin, pattern: new RegExp(pattern.join(' ')) };
  });
  const commands = await rootCommands();
  expect(commands.length).toBe(17);
  for (const argv of commands) {
    if (argv[0] === 'docker') {
      const args = argv.slice(1).join(' ');
      expect(
        docker.some((rule) => rule.bin === '/usr/bin/docker' && rule.pattern.test(args)),
        args,
      ).toBe(true);
    } else {
      expect(base, argv.join(' ')).toContain(literal(argv));
    }
  }
  // Nothing in the sample that no runbook sends.
  const sent = new Set(commands.filter((argv) => argv[0] !== 'docker').map(literal));
  for (const spec of base) expect(sent.has(spec), spec).toBe(true);
  // Every systemctl and journalctl rule has --no-pager right after the binary.
  for (const spec of base.filter((s) => /\/(systemctl|journalctl) /.test(s)))
    expect(spec.split(' ')[1]).toBe('--no-pager');
  // The Docker patterns refuse more than one container and short IDs.
  const restart = docker.find((rule) => rule.pattern.source.startsWith('^restart'));
  expect(restart?.pattern.test(`restart -- ${ID} ${ID}`)).toBe(false);
  expect(restart?.pattern.test(`restart -- ${ID.slice(0, 12)}`)).toBe(false);
});
