import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNBOOK_IDS } from '@keepwatch/shared';
import { runbookIdSchema } from '../src/actions/types';
import { createApi } from '../src/api';
import { newCredential, writePrivate } from '../src/auth';
import { parseConfig } from '../src/config';
import { Keepwatch } from '../src/store/snapshot';

const post = (data: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});

const mutating: [string, unknown][] = [
  ['/api/actions/plan', { runbookId: 'snapshot', hostId: 'pve:qemu:701', params: {} }],
  ['/api/actions/run', { planId: 'plan-x' }],
  ['/api/actions/runs/run-x/rollback', {}],
  ['/api/actions/runs/run-x/cancel', {}],
  ['/api/actions/runs/run-x/release', {}],
  ['/api/approvals/approval-x', { decision: 'approve' }],
];

test('live actions are refused until an owner password is set', async () => {
  const watch = new Keepwatch(
    parseConfig('mode: live\nactions: {enabled: true}\ncollectors: {checks: {enabled: false}}'),
    { memory: true },
  );
  const api = createApi(watch);
  try {
    for (const [path, body] of mutating) {
      const response = await api.request(path, post(body));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Set an owner password before using actions' });
    }
    // Reading is still fine.
    expect((await api.request('/api/actions')).status).toBe(200);
  } finally {
    await watch.close();
  }
});

test('with an owner password, a signed-in owner reaches the engine', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-actions-api-'));
  const password = newCredential();
  writePrivate(
    join(dir, 'password.hash'),
    await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const watch = new Keepwatch(
    parseConfig(`mode: live
server: {data_dir: ${dir}}
auth: {password_hash_file: ${join(dir, 'password.hash')}}
actions: {enabled: true}
collectors: {checks: {enabled: false}}`),
    { memory: true },
  );
  const api = createApi(watch);
  try {
    const login = await api.request('/api/auth/login', post({ password }));
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    for (const [path, body] of mutating) {
      const response = await api.request(path, {
        ...post(body),
        headers: { 'Content-Type': 'application/json', cookie },
      });
      // Past the owner check: the engine answers (unknown host, plan, run or approval).
      expect(response.status).toBe(404);
    }
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});

test('the dashboard can plan every runbook id: one list for HTTP and MCP', async () => {
  const watch = new Keepwatch(parseConfig(''), { memory: true });
  const api = createApi(watch);
  try {
    for (const runbookId of RUNBOOK_IDS) {
      const response = await api.request('/api/actions/plan', post({ runbookId, hostId: 'pve:qemu:101', params: {} }));
      expect(response.status, runbookId).toBe(200);
      expect(((await response.json()) as { runbookId: string }).runbookId).toBe(runbookId);
    }
    for (const runbookId of ['security-updates', 'rm-rf', '']) {
      const response = await api.request('/api/actions/plan', post({ runbookId, hostId: 'web1', params: {} }));
      expect(response.status, runbookId).toBe(400);
    }
    expect(runbookIdSchema.options).toEqual([...RUNBOOK_IDS]);
  } finally {
    await watch.close();
  }
});

test('live: the SSH runbooks pass HTTP validation and reach the engine', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-actions-api-'));
  const password = newCredential();
  writePrivate(
    join(dir, 'password.hash'),
    await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }),
  );
  const watch = new Keepwatch(
    parseConfig(`mode: live
server: {data_dir: ${dir}}
auth: {password_hash_file: ${join(dir, 'password.hash')}}
actions:
  enabled: true
  ssh:
    identity_file: /srv/kw/id_ed25519
    known_hosts_file: /srv/kw/known_hosts
    hosts:
      - { host_id: web1, ssh: keepwatch@web1.example.test, units: [nginx.service], docker: true }
collectors: {checks: {enabled: false}}`),
    { memory: true },
  );
  const api = createApi(watch);
  try {
    const login = await api.request('/api/auth/login', post({ password }));
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const plan = (body: unknown) =>
      api.request('/api/actions/plan', { ...post(body), headers: { 'Content-Type': 'application/json', cookie } });
    const cases = [
      { runbookId: 'restart-unit', hostId: 'web1', params: { unit: 'nginx.service' } },
      { runbookId: 'vacuum-journal', hostId: 'web1', params: { size: '500M' } },
      { runbookId: 'restart-container', hostId: 'web1', params: { container: 'app' } },
    ];
    for (const body of cases) {
      const response = await plan(body);
      // No agent has reported web1 yet, so the engine says why it can't plan: not the HTTP schema's 400.
      expect(response.status, body.runbookId).toBe(409);
      expect(await response.json()).not.toEqual({ error: 'Invalid request body' });
    }
    const release = await api.request('/api/actions/runs/run-x/release', {
      ...post({}),
      headers: { 'Content-Type': 'application/json', cookie },
    });
    expect(release.status).toBe(404);
  } finally {
    await watch.close();
    await rm(dir, { recursive: true });
  }
});
