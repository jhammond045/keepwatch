import type {
  AppCodeCopy,
  AppSuggestionLink,
  FleetApplication,
  FleetAppsState,
  FleetAppView,
  FleetCodeLink,
  FleetComponent,
  FleetEndpoint,
  FleetInventory,
} from '@keepwatch/shared';
import { shellQuote, sshCommand } from '@keepwatch/shared';

export { shellQuote, sshCommand };

/** Opens a folder over SSH in VS Code. Keepwatch's `fleet.editor_url` or this browser's own setting replace it. */
export const defaultEditorUrl = 'vscode://vscode-remote/ssh-remote+{host}{path}';
const editorKey = 'keepwatch.editorUrl';
const viewerKey = 'keepwatch.viewerHost';

/** Schemes an editor template may never use: they run script, inline content, or open local files from a link. */
const refusedSchemes = /^(javascript|data|vbscript|blob|file|about|filesystem):/i;

/**
 * Fills `{host}` and `{path}`, each URL-encoded except the path's slashes. The template is trusted configuration
 * (`fleet.editor_url`, or this browser's own setting), so any editor scheme works (`vscode:`, `cursor:`, `zed:`,
 * `jetbrains:`, `https:` …) except those in `refusedSchemes`. The placeholders may only sit in the URL's path, query
 * or fragment, never in its scheme or authority, so a host or path can't change where the link goes. Null for a
 * template that isn't safe.
 */
export function editorLink(template: string, host: string, path: string): string | null {
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(template)?.[0];
  if (!scheme || refusedSchemes.test(template) || !template.includes('{path}')) return null;
  const rest = template.slice(scheme.length);
  const authority = rest.startsWith('//') ? (/^\/\/[^/?#]*/.exec(rest)?.[0] ?? '') : '';
  if (authority.includes('{')) return null;
  const encPath = path.split('/').map(encodeURIComponent).join('/');
  const tail = rest
    .slice(authority.length)
    .replaceAll('{host}', encodeURIComponent(host))
    .replaceAll('{path}', encPath);
  return scheme + authority + tail;
}

/** A `file://` link, only when this browser runs on the host that has the folder. */
export function fileLink(path: string, hostId: string | undefined, viewerHost: string | undefined): string | null {
  if (!hostId || !viewerHost || hostId !== viewerHost || !path.startsWith('/')) return null;
  return `file://${path.split('/').map(encodeURIComponent).join('/')}`;
}

const read = (key: string) => {
  try {
    return globalThis.localStorage?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
};
const write = (key: string, value: string | undefined) => {
  try {
    if (value) globalThis.localStorage?.setItem(key, value);
    else globalThis.localStorage?.removeItem(key);
  } catch {
    // Private mode: the setting lasts for this page only.
  }
};

export interface LinkSettings {
  /** This browser's own editor template, over the installation's. */
  editorUrl?: string;
  /** The Keepwatch host this browser runs on, for `file://` links. */
  viewerHost?: string;
}
export const linkSettings = (): LinkSettings => ({ editorUrl: read(editorKey), viewerHost: read(viewerKey) });
export function saveLinkSettings(next: LinkSettings) {
  write(editorKey, next.editorUrl?.trim() || undefined);
  write(viewerKey, next.viewerHost || undefined);
}
export const editorTemplate = (state: Pick<FleetAppsState, 'editorUrl'> | undefined, own: LinkSettings) =>
  own.editorUrl || state?.editorUrl || defaultEditorUrl;

/** Everything a copy of an app's code can be opened with. */
export function copyLinks(copy: AppCodeCopy, template: string, viewerHost?: string) {
  const host = copy.hostId;
  return {
    t3: copy.t3?.checkoutLink,
    file: fileLink(copy.path, host, viewerHost),
    editor: host ? editorLink(template, host, copy.path) : null,
    ssh: sshCommand(host, copy.path) ?? undefined,
  };
}

/* ---------------------------------------------------------------- search */

/** Every word an app can be found by: names, aliases, units and containers, folders, T3 Code titles. */
export function appWords(app: FleetAppView): string[] {
  return [
    app.id,
    app.name,
    ...app.aliases,
    app.description ?? '',
    ...app.code.flatMap((c) => [c.label, c.t3?.title ?? '', ...c.copies.flatMap((p) => [p.path, p.t3?.title ?? ''])]),
    ...app.deployments.flatMap((d) => [
      d.name,
      ...d.hosts.flatMap((h) => [h.hostId, ...h.components.flatMap((c) => [c.name ?? '', c.path ?? ''])]),
      ...d.endpoints.map((e) => e.url ?? `${e.host}:${e.port}`),
    ]),
  ].filter(Boolean);
}

/** Apps whose words contain every term of the query, best (name or alias) matches first. */
export function searchFleetApps(apps: FleetAppView[], query: string): FleetAppView[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return apps;
  const scored = apps.flatMap((app) => {
    const words = appWords(app).map((w) => w.toLowerCase());
    if (!terms.every((t) => words.some((w) => w.includes(t)))) return [];
    const named = [app.name, app.id, ...app.aliases].some((n) => terms.some((t) => n.toLowerCase().includes(t)));
    return [{ app, score: named ? 0 : 1 }];
  });
  return scored.sort((a, b) => a.score - b.score).map((s) => s.app);
}

/* ------------------------------------------------------------ membership */

export interface Membership {
  /** Apps by service id (Services page). */
  services: Map<string, FleetAppView[]>;
  /** Apps by host id, from components and code copies. */
  hosts: Map<string, FleetAppView[]>;
  /** Apps by `host|unit name`. */
  units: Map<string, FleetAppView[]>;
}

export function membership(apps: FleetAppView[]): Membership {
  const out: Membership = { services: new Map(), hosts: new Map(), units: new Map() };
  const add = (map: Map<string, FleetAppView[]>, key: string, app: FleetAppView) => {
    const list = map.get(key) ?? [];
    if (!list.includes(app)) map.set(key, [...list, app]);
  };
  for (const app of apps) {
    for (const d of app.deployments)
      for (const h of d.hosts) {
        add(out.hosts, h.hostId, app);
        for (const c of h.components) {
          for (const id of c.services ?? []) add(out.services, id, app);
          if (c.kind === 'unit' && c.name) add(out.units, `${h.hostId}|${c.name}`, app);
        }
      }
    for (const c of app.code) for (const copy of c.copies) if (copy.hostId) add(out.hosts, copy.hostId, app);
  }
  return out;
}

/* --------------------------------------------------------------- editing */

/** An app as written, with the new fields; untouched fields stay as they are. */
export function withApp(inventory: FleetInventory, app: FleetApplication): FleetInventory {
  return { ...inventory, applications: inventory.applications.map((a) => (a.id === app.id ? app : a)) };
}

/** Adds a suggested component (to the deployment on its host, else the first, else a new `default`) or code link. */
export function acceptSuggestion(app: FleetApplication, s: AppSuggestionLink): FleetApplication {
  if (s.kind === 'code') {
    const code = app.code ?? [];
    return code.some((c) => sameLink(c, s.code)) ? app : { ...app, code: [...code, s.code] };
  }
  const deployments = app.deployments?.length ? app.deployments : [{ name: 'default', components: [], endpoints: [] }];
  const i = Math.max(
    0,
    deployments.findIndex((d) => d.components.some((c) => c.host === s.component.host)),
  );
  return {
    ...app,
    deployments: deployments.map((d, j) =>
      j === i && !d.components.some((c) => sameComponent(c, s.component))
        ? { ...d, components: [...d.components, s.component] }
        : d,
    ),
  };
}

const sameLink = (a: FleetCodeLink, b: FleetCodeLink) => JSON.stringify(a) === JSON.stringify(b);
const sameComponent = (a: FleetComponent, b: FleetComponent) =>
  a.kind === b.kind && a.host === b.host && a.name === b.name && a.path === b.path;

/** Ignores a suggestion for good: its id joins the document's `ignored` list. */
export function ignoreSuggestion(inventory: FleetInventory, id: string): FleetInventory {
  const ignored = inventory.ignored ?? [];
  return ignored.includes(id) ? inventory : { ...inventory, ignored: [...ignored, id] };
}

/** Parses "a, b, c" into a list of short, distinct values. */
export const listOf = (text: string) => [
  ...new Set(
    text
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

/* ---------------------------------------------------------------- drafts */

/** Form rows: every value a string, so inputs stay controlled. Identity fields ride along unseen. */
export interface CodeDraft {
  role: FleetCodeLink['role'];
  kind: FleetCodeLink['kind'];
  host: string;
  path: string;
  key: string;
  environmentId: string;
  projectId: string;
  identity?: { host: string; path: string; rootCommit?: string; remote?: string; marker?: string };
}
export interface ComponentDraft {
  kind: FleetComponent['kind'];
  host: string;
  value: string;
  /** The component as written, so fields the form doesn't show survive a save. */
  original?: FleetComponent;
}
export interface EndpointDraft {
  address: string;
  network: 'public' | 'tailnet' | 'lan';
  monitor: string;
  proxy: string;
  /** The endpoint as written: a URL and a host:port both survive, whichever the form shows. */
  original?: FleetEndpoint;
}
export interface DeploymentDraft {
  name: string;
  components: ComponentDraft[];
  endpoints: EndpointDraft[];
}
export interface AppDraft {
  aliases: string;
  description: string;
  code: CodeDraft[];
  deployments: DeploymentDraft[];
}

const byPath = (kind: FleetComponent['kind']) => kind === 'deploy' || kind === 'data';

export function toDraft(app: FleetApplication): AppDraft {
  return {
    aliases: (app.aliases ?? []).join(', '),
    description: app.description ?? '',
    code: (app.code ?? []).map((c) =>
      c.kind === 'directory'
        ? {
            role: c.role,
            kind: c.kind,
            host: c.host,
            path: c.path,
            key: '',
            environmentId: '',
            projectId: '',
            identity: { host: c.host, path: c.path, rootCommit: c.rootCommit, remote: c.remote, marker: c.marker },
          }
        : {
            role: c.role,
            kind: c.kind,
            host: '',
            path: '',
            key: c.key ?? '',
            environmentId: c.environmentId ?? '',
            projectId: c.projectId ?? '',
          },
    ),
    deployments: (app.deployments ?? []).map((d) => ({
      name: d.name,
      components: d.components.map((c) => ({
        kind: c.kind,
        host: c.host,
        value: (byPath(c.kind) ? c.path : c.name) ?? '',
        original: c,
      })),
      endpoints: d.endpoints.map((e) => ({
        address: endpointAddress(e),
        network: e.network,
        monitor: e.monitor ?? '',
        proxy: e.proxy ?? '',
        original: e,
      })),
    })),
  };
}

const opt = (s: string) => s.trim() || undefined;
const endpointAddress = (e: FleetEndpoint) => e.url ?? (e.host && e.port ? `${e.host}:${e.port}` : '');

/** A component from its row: what the row edits replaces the original's field; the rest of the original stays. */
function componentOf(c: ComponentDraft, value: string): FleetComponent {
  const field = byPath(c.kind) ? 'path' : 'name';
  const keep = c.original && byPath(c.original.kind) === byPath(c.kind) ? c.original : { kind: c.kind, host: c.host };
  return { ...keep, kind: c.kind, host: c.host, [field]: value };
}

/** Turns form rows back into the document's shape. Rows left blank are dropped; the rest must be complete. */
export function fromDraft(
  draft: AppDraft,
):
  | { ok: true; patch: Pick<FleetApplication, 'aliases' | 'description' | 'code' | 'deployments'> }
  | { ok: false; error: string } {
  const code: FleetCodeLink[] = [];
  for (const c of draft.code) {
    if (c.kind === 'directory') {
      if (!c.host && !c.path.trim()) continue;
      if (!c.host || !c.path.trim().startsWith('/'))
        return { ok: false, error: 'A folder link needs a host and an absolute path.' };
      const path = c.path.trim();
      // A new path is a new folder: what was learned about the old one no longer applies.
      const { host: was, path: wasPath, ...identity } = c.identity ?? { host: '', path: '' };
      const same = was === c.host && wasPath === path;
      code.push({ role: c.role, kind: 'directory', host: c.host, path, ...(same ? identity : {}) });
    } else {
      const key = opt(c.key);
      const environmentId = opt(c.environmentId);
      const projectId = opt(c.projectId);
      if (!key && !environmentId && !projectId) continue;
      if (!key && !(environmentId && projectId))
        return { ok: false, error: 'A T3 Code link needs a project key, or an environment and project id.' };
      code.push({ role: c.role, kind: 't3-project', key, environmentId, projectId });
    }
  }
  const names = new Set<string>();
  const deployments = [];
  for (const d of draft.deployments) {
    const name = d.name.trim();
    const components: FleetComponent[] = [];
    for (const c of d.components) {
      const value = c.value.trim();
      if (!value && !c.host) continue;
      if (!value || !c.host)
        return { ok: false, error: `Give each component in ${name || 'a deployment'} a host and a name or folder.` };
      if (byPath(c.kind) && !value.startsWith('/')) return { ok: false, error: `${value} is not an absolute folder.` };
      components.push(componentOf(c, value));
    }
    const endpoints = [];
    for (const e of d.endpoints) {
      const address = e.address.trim();
      if (!address) continue;
      const port = /^([a-z0-9][a-z0-9._-]*):(\d{1,5})$/i.exec(address);
      // The original's other address (a host:port behind a URL, say) stays unless this row replaces it.
      const was = e.original ?? { network: e.network };
      const base = { ...was, network: e.network, monitor: opt(e.monitor), proxy: opt(e.proxy) };
      if (e.original && address === endpointAddress(e.original)) endpoints.push(base);
      else if (/^https?:\/\//i.test(address)) endpoints.push({ ...base, url: address });
      else if (port && Number(port[2]) > 0 && Number(port[2]) < 65536)
        endpoints.push({ ...base, url: undefined, host: port[1], port: Number(port[2]) });
      else return { ok: false, error: `${address}: use a URL, or host:port.` };
    }
    if (!name && !components.length && !endpoints.length) continue;
    if (!name) return { ok: false, error: 'Name every deployment.' };
    if (names.has(name)) return { ok: false, error: `Two deployments are called ${name}.` };
    names.add(name);
    deployments.push({ name, components, endpoints });
  }
  return {
    ok: true,
    patch: {
      aliases: listOf(draft.aliases),
      description: opt(draft.description),
      code,
      deployments,
    },
  };
}
