/**
 * Read-only answers to "where is this app?" for agents (MCP `apps.where`, `apps.search`): its code with ways to open
 * it, its deployments with components and endpoints, the monitors that watch it, and where to look for its logs.
 */
import { type App, appWords, editorLink, type FleetAppView, shellQuote, sshCommand } from '@keepwatch/shared';

/** The editor template the web app uses when `fleet.editor_url` is unset. */
export const defaultEditorUrl = 'vscode://vscode-remote/ssh-remote+{host}{path}';

/** Apps whose words contain the query (case ignored); an empty query matches all. */
export const matchApps = (apps: FleetAppView[], query: string) => {
  const term = query.trim().toLowerCase();
  return term ? apps.filter((app) => appWords(app).some((w) => w.toLowerCase().includes(term))) : apps;
};

export interface WhereOptions {
  /** `server.public_url`: makes Keepwatch links absolute. */
  publicUrl?: string;
  /** `fleet.editor_url`. */
  editorUrl?: string;
}

/** Log commands for a component, to run on its host. A user unit's log is read as its user. */
function logHint(kind: string, name: string | undefined, scope?: 'system' | 'user', user?: string) {
  if (!name) return;
  if (kind === 'unit' && scope === 'user')
    return `${user ? `sudo -u ${shellQuote(user)} ` : ''}journalctl --user -u ${shellQuote(name)} -n 200`;
  if (kind === 'unit') return `journalctl -u ${shellQuote(name)} -n 200`;
  if (kind === 'container') return `docker logs --tail 200 ${shellQuote(name)}`;
  if (kind === 'compose') return `docker compose -p ${shellQuote(name)} logs --tail 200`;
}

/** One app, resolved, with every way to reach its code, runtime and logs. */
export function whereApp(app: FleetAppView, launcher: App | undefined, options: WhereOptions = {}) {
  const base = options.publicUrl?.replace(/\/+$/, '') ?? '';
  const template = options.editorUrl ?? defaultEditorUrl;
  const page = (path: string) => `${base}${path}`;
  const hosts = [...new Set(app.deployments.flatMap((d) => d.hosts.map((h) => h.hostId)))];
  return {
    id: app.id,
    name: app.name,
    aliases: app.aliases,
    description: app.description,
    status: app.status,
    page: page(`/applications/${encodeURIComponent(app.id)}`),
    launcher: launcher && { id: launcher.id, name: launcher.name, urls: launcher.urls },
    code: app.code.map((c) => ({
      role: c.role,
      state: c.state,
      label: c.label,
      moved: c.moved,
      goneSince: c.goneSince,
      t3: c.t3,
      copies: c.copies.map((copy) => ({
        hostId: copy.hostId,
        path: copy.path,
        primary: copy.primary,
        branch: copy.branch,
        lastCommit: copy.lastCommit,
        dirty: copy.dirty,
        remote: copy.remote,
        t3Checkout: copy.t3?.checkoutLink,
        // The same links and command the app page gives (@keepwatch/shared ssh.ts).
        editor: (copy.hostId && editorLink(template, copy.hostId, copy.path)) || undefined,
        ssh: sshCommand(copy.hostId, copy.path) ?? undefined,
      })),
    })),
    deployments: app.deployments.map((d) => ({
      name: d.name,
      hosts: d.hosts.map((h) => ({
        hostId: h.hostId,
        page: page(`/hosts/${encodeURIComponent(h.hostId)}`),
        components: h.components.map((c) => ({ ...c, logs: logHint(c.kind, c.name, c.scope, c.user) })),
      })),
      endpoints: d.endpoints,
    })),
    monitors: [
      ...new Map(
        app.deployments
          .flatMap((d) => d.endpoints)
          .filter((e) => e.monitor)
          .map((e) => [e.monitor, { id: e.monitor, name: e.monitorName, status: e.status }]),
      ).values(),
    ],
    logs: hosts.map((hostId) => ({ hostId, page: page(`/logs?host=${encodeURIComponent(hostId)}`) })),
    events: app.events,
  };
}
