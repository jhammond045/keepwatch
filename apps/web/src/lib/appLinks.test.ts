import { expect, test } from 'bun:test';
import type { AppSuggestionLink, FleetApplication, FleetAppView } from '@keepwatch/shared';
import {
  acceptSuggestion,
  copyLinks,
  defaultEditorUrl,
  editorLink,
  editorTemplate,
  fileLink,
  fromDraft,
  ignoreSuggestion,
  ignoreUnversioned,
  membership,
  restoreUnversioned,
  searchFleetApps,
  shellQuote,
  sshCommand,
  toDraft,
} from './appLinks';

const view = (extra: Partial<FleetAppView>): FleetAppView => ({
  id: 'shop',
  name: 'Shop',
  aliases: [],
  code: [],
  deployments: [],
  events: [],
  ...extra,
});
const app = (extra: Partial<FleetApplication> = {}): FleetApplication => ({
  id: 'shop',
  name: 'Shop',
  host: 'alpha',
  services: [],
  dependsOn: [],
  ...extra,
});

test('editor links fill host and path, and refuse unsafe templates', () => {
  expect(editorLink(defaultEditorUrl, 'alpha', '/home/dev/src/my app')).toBe(
    'vscode://vscode-remote/ssh-remote+alpha/home/dev/src/my%20app',
  );
  expect(editorLink('zed://ssh/{host}{path}', 'a b', '/x')).toBe('zed://ssh/a%20b/x');
  expect(editorLink('javascript:alert({path})', 'a', '/x')).toBeNull();
  for (const malformed of ['https:{path}', 'https:///{host}{path}', 'https:/\\{host}{path}'])
    expect(editorLink(malformed, 'evil.example', '/x')).toBeNull();
  expect(editorLink('file://{path}', 'a', '/x')).toBeNull();
  expect(editorLink('vscode://no-path', 'a', '/x')).toBeNull();
  // Placeholders only in the path, query or fragment: never where the link goes.
  expect(editorLink('https://{host}/open?p={path}', 'evil.example', '/x')).toBeNull();
  expect(editorLink('vscode://{host}{path}', 'a', '/x')).toBeNull();
  expect(editorLink('https://ide.example.test/open?host={host}&path={path}', 'a&b', '/x y')).toBe(
    'https://ide.example.test/open?host=a%26b&path=/x%20y',
  );
  expect(editorLink('jetbrains://idea/navigate/reference?path={path}', 'a', '/x')).toBe(
    'jetbrains://idea/navigate/reference?path=/x',
  );
  for (const scheme of ['data:text/html,{path}', 'blob:{path}', 'JavaScript:{path}', 'about:{path}'])
    expect(editorLink(scheme, 'a', '/x')).toBeNull();
  expect(editorTemplate({ editorUrl: 'zed://{path}' }, {})).toBe('zed://{path}');
  expect(editorTemplate({ editorUrl: 'zed://{path}' }, { editorUrl: 'cursor://{path}' })).toBe('cursor://{path}');
  expect(editorTemplate(undefined, {})).toBe(defaultEditorUrl);
});

test('file links only on the host this browser runs on', () => {
  expect(fileLink('/srv/app', 'alpha', 'alpha')).toBe('file:///srv/app');
  expect(fileLink('/srv/app', 'alpha', 'beta')).toBeNull();
  expect(fileLink('/srv/app', 'alpha', undefined)).toBeNull();
  const links = copyLinks({ hostId: 'alpha', path: '/srv/app' }, defaultEditorUrl, 'alpha');
  expect(links.file).toBe('file:///srv/app');
  expect(links.ssh).toBe(`ssh -t -- 'alpha' 'cd '\\''/srv/app'\\'' && exec "$SHELL" -l'`);
  expect(copyLinks({ hostId: '-oProxyCommand=x', path: '/srv/app' }, defaultEditorUrl).ssh).toBeUndefined();
});

test('the SSH command survives quotes and spaces in a path', () => {
  expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  const cmd = sshCommand('alpha', "/srv/it's here") ?? '';
  // What the remote shell runs once ssh joins its arguments: cd '/srv/it'\''s here' && exec "$SHELL" -l
  expect(cmd.startsWith("ssh -t -- 'alpha' 'cd ")).toBe(true);
  expect(cmd.endsWith(` && exec "$SHELL" -l'`)).toBe(true);
});

test('drafts keep the fields the form does not show', () => {
  const original = app({
    deployments: [
      {
        name: 'prod',
        components: [
          { kind: 'unit', host: 'beta', name: 'shop.service', path: '/srv/shop' },
          { kind: 'data', host: 'beta', path: '/srv/data', name: 'uploads' },
        ],
        endpoints: [
          { url: 'https://shop.example.test', host: 'beta', port: 8080, network: 'public', monitor: 'shop' },
          { host: 'beta', port: 9000, network: 'lan', proxy: 'admin' },
        ],
      },
    ],
  });
  const draft = toDraft(original);
  const same = fromDraft(draft);
  expect(same.ok && same.patch.deployments).toEqual([
    expect.objectContaining({
      components: original.deployments?.[0]?.components,
      endpoints: [
        expect.objectContaining({ url: 'https://shop.example.test', host: 'beta', port: 8080, monitor: 'shop' }),
        expect.objectContaining({ host: 'beta', port: 9000, proxy: 'admin' }),
      ],
    }),
  ]);
  // Editing the shown field replaces only it.
  const [d] = draft.deployments;
  if (!d) throw Error('no deployment');
  const edited = fromDraft({
    ...draft,
    deployments: [
      {
        ...d,
        components: d.components.map((c, i) => (i === 0 ? { ...c, value: 'shop-web.service' } : c)),
        endpoints: d.endpoints.map((e, i) => (i === 0 ? { ...e, address: 'https://www.example.test' } : e)),
      },
    ],
  });
  const dep = edited.ok ? edited.patch.deployments?.[0] : undefined;
  expect(dep?.components[0]).toEqual({ kind: 'unit', host: 'beta', name: 'shop-web.service', path: '/srv/shop' });
  expect(dep?.endpoints[0]).toMatchObject({ url: 'https://www.example.test', host: 'beta', port: 8080 });
});

test('search finds apps by alias, unit, folder and T3 Code title', () => {
  const apps = [
    view({ id: 'shop', name: 'Shop', aliases: ['store'] }),
    view({
      id: 'notes',
      name: 'Notes',
      code: [
        {
          index: 0,
          role: 'source',
          kind: 't3-project',
          state: 'ok',
          label: 'k',
          t3: { key: 'k', title: 'jotter', link: '' },
          copies: [{ hostId: 'alpha', path: '/home/dev/src/jotter' }],
        },
      ],
      deployments: [
        {
          name: 'prod',
          hosts: [
            { hostId: 'beta', components: [{ kind: 'unit', hostId: 'beta', name: 'jot-sync.timer', match: 'name' }] },
          ],
          endpoints: [],
        },
      ],
    }),
  ];
  expect(searchFleetApps(apps, 'store').map((a) => a.id)).toEqual(['shop']);
  expect(searchFleetApps(apps, 'jotter').map((a) => a.id)).toEqual(['notes']);
  expect(searchFleetApps(apps, 'jot-sync').map((a) => a.id)).toEqual(['notes']);
  expect(searchFleetApps(apps, '/home/dev/src').map((a) => a.id)).toEqual(['notes']);
  expect(searchFleetApps(apps, '')).toHaveLength(2);
  expect(searchFleetApps(apps, 'store jotter')).toEqual([]);
});

test('membership maps services, hosts and units to their apps', () => {
  const shop = view({
    deployments: [
      {
        name: 'prod',
        hosts: [
          {
            hostId: 'beta',
            components: [
              { kind: 'compose', hostId: 'beta', name: 'shop', match: 'name', services: ['beta-web', 'beta-db'] },
              { kind: 'unit', hostId: 'beta', name: 'shop.service', match: 'authored' },
            ],
          },
        ],
        endpoints: [],
      },
    ],
    code: [
      {
        index: 0,
        role: 'source',
        kind: 'directory',
        state: 'ok',
        label: '',
        copies: [{ hostId: 'alpha', path: '/x' }],
      },
    ],
  });
  const m = membership([shop]);
  expect(m.services.get('beta-db')).toEqual([shop]);
  expect(m.units.get('beta|shop.service')).toEqual([shop]);
  expect([...m.hosts.keys()].sort()).toEqual(['alpha', 'beta']);
});

test('membership keys a user unit by its user, apart from a system unit of the same name', () => {
  const view = (components: FleetAppView['deployments'][number]['hosts'][number]['components']): FleetAppView => ({
    id: 'pack',
    name: 'Pack',
    aliases: [],
    events: [],
    code: [],
    deployments: [{ name: 'prod', endpoints: [], hosts: [{ hostId: 'alpha', components }] }],
  });
  const pack = view([
    { kind: 'unit', hostId: 'alpha', name: 'pack.service', scope: 'user', user: 'dev', match: 'authored' },
    { kind: 'unit', hostId: 'alpha', name: 'old.service', scope: 'user', match: 'authored' },
  ]);
  const m = membership([pack]);
  expect([...m.units.keys()]).toEqual(['alpha|user/dev/pack.service', 'alpha|user/old.service']);
  expect(m.units.get('alpha|pack.service')).toBeUndefined();
});

test('accepting a suggestion adds it once, to the deployment on its host', () => {
  const unit: AppSuggestionLink = {
    id: 'suggest:1',
    appId: 'shop',
    kind: 'component',
    component: { kind: 'unit', host: 'beta', name: 'shop-worker.service' },
    reason: '',
  };
  const base = app({
    deployments: [
      { name: 'dev', components: [{ kind: 'unit', host: 'alpha', name: 'a' }], endpoints: [] },
      { name: 'prod', components: [{ kind: 'unit', host: 'beta', name: 'b' }], endpoints: [] },
    ],
  });
  const once = acceptSuggestion(base, unit);
  expect(once.deployments?.[1]?.components.map((c) => c.name)).toEqual(['b', 'shop-worker.service']);
  expect(acceptSuggestion(once, unit)).toEqual(once);
  expect(acceptSuggestion(app(), unit).deployments).toEqual([
    { name: 'default', components: [unit.component], endpoints: [] },
  ]);
  const code: AppSuggestionLink = {
    id: 'suggest:2',
    appId: 'shop',
    kind: 'code',
    title: 'shop',
    reason: '',
    code: { role: 'source', kind: 't3-project', key: 'k' },
  };
  expect(acceptSuggestion(app(), code).code).toEqual([code.code]);
  const doc = { devices: [], applications: [] };
  expect(ignoreSuggestion(ignoreSuggestion(doc, 'suggest:2'), 'suggest:2').ignored).toEqual(['suggest:2']);
});

test('drafts round-trip, drop blank rows, keep learned identity only for the same folder', () => {
  const original = app({
    aliases: ['store'],
    description: 'Sells',
    code: [{ role: 'source', kind: 'directory', host: 'alpha', path: '/src/shop', rootCommit: 'a'.repeat(40) }],
    deployments: [
      {
        name: 'prod',
        components: [{ kind: 'data', host: 'beta', path: '/srv/data' }],
        endpoints: [{ host: 'beta', port: 8080, network: 'lan' }],
      },
    ],
  });
  const draft = toDraft(original);
  const same = fromDraft(draft);
  expect(same.ok && same.patch).toEqual({
    aliases: ['store'],
    description: 'Sells',
    code: original.code,
    deployments: [
      {
        name: 'prod',
        components: [{ kind: 'data', host: 'beta', path: '/srv/data' }],
        endpoints: [{ host: 'beta', port: 8080, network: 'lan', monitor: undefined, proxy: undefined }],
      },
    ],
  });
  const moved = fromDraft({
    ...draft,
    code: draft.code.map((c) => ({ ...c, path: '/src/shop2' })),
    deployments: [...draft.deployments, { name: '', components: [], endpoints: [] }],
  });
  expect(moved.ok && moved.patch.code).toEqual([
    { role: 'source', kind: 'directory', host: 'alpha', path: '/src/shop2' },
  ]);
  expect(moved.ok && moved.patch.deployments).toHaveLength(1);
  const bad = (patch: Partial<typeof draft>) => fromDraft({ ...draft, ...patch });
  expect(bad({ code: [{ ...draft.code[0], path: 'relative' } as (typeof draft.code)[number]] }).ok).toBe(false);
  expect(bad({ deployments: [draft.deployments[0], draft.deployments[0]] as typeof draft.deployments }).ok).toBe(false);
  expect(
    bad({
      deployments: [
        { name: 'x', components: [], endpoints: [{ address: 'nope', network: 'lan', monitor: '', proxy: '' }] },
      ],
    }).ok,
  ).toBe(false);
});

test('ignoring a folder not in git adds it once with its note; restoring removes it', () => {
  const doc = { devices: [], applications: [] };
  const item = { hostId: 'alpha', path: '/srv/x', reason: 'not-git' as const };
  const once = ignoreUnversioned(doc, item, '  Generated  ');
  expect(once.unversionedIgnore).toEqual([{ host: 'alpha', path: '/srv/x', note: 'Generated' }]);
  expect(ignoreUnversioned(once, item)).toBe(once);
  const t3Only = ignoreUnversioned(once, { environmentId: 'env-x', path: '/srv/y', reason: 'unknown' });
  expect(t3Only.unversionedIgnore?.[1]).toEqual({ host: 'env-x', path: '/srv/y' });
  expect(restoreUnversioned(once, item).unversionedIgnore).toBeUndefined();
  expect(restoreUnversioned(t3Only, item).unversionedIgnore).toEqual([{ host: 'env-x', path: '/srv/y' }]);
});
