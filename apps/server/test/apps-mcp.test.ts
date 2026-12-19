import { expect, test } from 'bun:test';
import type { FleetAppView } from '@keepwatch/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { matchApps, whereApp } from '../src/app-where';
import { parseConfig } from '../src/config';
import { createMcp } from '../src/mcp';
import { Keepwatch } from '../src/store/snapshot';

async function withMcp(
  yaml: string,
  run: (
    call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>,
  ) => Promise<void>,
) {
  const watch = new Keepwatch(parseConfig(yaml), { memory: true });
  const client = new Client({ name: 'test', version: '1' });
  try {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createMcp(watch).connect(st);
    await client.connect(ct);
    await run(async (name, args) => {
      const r = await client.callTool({ name, arguments: args });
      return { text: (r.content as { text: string }[])[0]?.text ?? '', isError: r.isError === true };
    });
  } finally {
    await client.close();
    await watch.close();
  }
}

test('apps.where finds an app by alias and says where its code, runtime, monitors and logs are', async () => {
  await withMcp('server: { public_url: "https://kw.example.net" }', async (call) => {
    const r = await call('apps.where', { app: 'sites' });
    expect(r.isError).toBe(false);
    const [app] = JSON.parse(r.text);
    expect(app).toMatchObject({ id: 'site-builder', page: 'https://kw.example.net/applications/site-builder' });
    const source = app.code[0].copies[0];
    expect(source).toMatchObject({ hostId: 'devbox', path: '/home/dev/src/site-builder', primary: true, dirty: true });
    expect(source.editor).toBe('vscode://vscode-remote/ssh-remote+devbox/home/dev/src/site-builder');
    expect(source.ssh).toBe(`ssh -t 'devbox' 'cd '\\''/home/dev/src/site-builder'\\''; exec $SHELL'`);
    expect(source.t3Checkout).toContain('/settings/projects?');
    expect(app.code[0].t3.link).toContain('/projects/');
    expect(app.deployments.map((d: { name: string }) => d.name)).toEqual(['prod', 'dev']);
    const unit = app.deployments[0].hosts[0].components[0];
    expect(unit).toMatchObject({ name: 'site-builder.service', logs: "journalctl -u 'site-builder.service' -n 200" });
    expect(app.monitors.map((m: { id: string }) => m.id)).toContain('site-own');
    expect(app.logs).toContainEqual({ hostId: 'edge', page: 'https://kw.example.net/logs?host=edge' });
    expect((await call('apps.where', { app: 'nothing-like-this' })).isError).toBe(true);
  });
});

test('apps.where finds an app by unit or folder, and never more than five', async () => {
  await withMcp('', async (call) => {
    const byUnit = JSON.parse((await call('apps.where', { app: 'site-builder-backup.service' })).text);
    expect(byUnit.map((a: { id: string }) => a.id)).toEqual(['site-builder']);
    const byPath = JSON.parse((await call('apps.where', { app: '/home/dev/code/field-notes' })).text);
    expect(byPath[0]).toMatchObject({ id: 'field-notes', code: [{ state: 'moved' }] });
    expect(JSON.parse((await call('apps.where', { app: 'e' })).text).length).toBeLessThanOrEqual(5);
  });
});

test('apps.search keeps launcher apps first and adds apps matched by alias, unit or folder', async () => {
  await withMcp('', async (call) => {
    const list = JSON.parse((await call('apps.search', { query: 'sites' })).text) as {
      id: string;
      kind?: string;
      application?: string;
    }[];
    expect(list.find((a) => a.kind === 'application')).toMatchObject({ id: 'site-builder' });
    // The launcher app linked to it comes along, marked with its application.
    expect(list.find((a) => !a.kind)).toMatchObject({ id: 'builder', application: 'site-builder' });
    const byPath = JSON.parse((await call('apps.search', { query: '/srv/site-builder' })).text) as { kind?: string }[];
    expect(byPath.some((a) => a.kind === 'application')).toBe(true);
  });
});

test('whereApp refuses unsafe editor templates and works without a public URL', () => {
  const app: FleetAppView = {
    id: 'a',
    name: 'A',
    aliases: [],
    code: [
      {
        index: 0,
        role: 'source',
        kind: 'directory',
        state: 'ok',
        label: 'h:/x',
        copies: [{ hostId: 'h', path: '/x' }],
      },
    ],
    deployments: [],
    events: [],
  };
  expect(whereApp(app, undefined, { editorUrl: 'javascript:{path}' }).code[0]?.copies[0]?.editor).toBeUndefined();
  expect(whereApp(app, undefined).page).toBe('/applications/a');
  expect(matchApps([app], '/x')).toEqual([app]);
  expect(matchApps([app], 'zzz')).toEqual([]);
});
