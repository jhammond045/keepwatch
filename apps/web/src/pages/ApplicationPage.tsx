import {
  type AppCodeCopy,
  type AppCodeView,
  type AppDeploymentView,
  type AppSuggestionLink,
  type FleetAppsState,
  type FleetAppView,
  type HostSummary,
  parseUnitRef,
} from '@keepwatch/shared';
import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import { useEditInventory, useFleetApps, useHosts, useInventory } from '../api/queries';
import { CodeStateBadge, componentTone, kindLabel, NetworkBadge, UserBadge } from '../components/apps/AppBits';
import { AppEditor } from '../components/apps/AppEditor';
import { LinkSettingsSheet } from '../components/apps/LinkSettings';
import { UnversionedList } from '../components/apps/Unversioned';
import { Hoot } from '../components/Hoot';
import { Icon } from '../components/Icon';
import { PageState } from '../components/PageState';
import { StatusIcon } from '../components/Ring';
import { Shell } from '../components/Shell';
import { useAppContext } from '../context/AppContext';
import {
  acceptSuggestion,
  copyLinks,
  editorTemplate,
  ignoreSuggestion,
  type LinkSettings,
  linkSettings,
  searchFleetApps,
} from '../lib/appLinks';
import { formatTimeAgo, hostDisplayName, statusToTone } from '../lib/format';
import '../styles/code.css';

const hostName = (hosts: HostSummary[], id: string | undefined) =>
  id
    ? hostDisplayName(
        hosts.find((h) => h.id === id),
        id,
      )
    : 'Unknown host';

function useCopy() {
  const { showToast } = useAppContext();
  return async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast('copy', `Copied ${what}`, text.length > 60 ? `${text.slice(0, 57)}…` : text);
    } catch {
      showToast('alert', 'Could not copy', 'Select the text instead.');
    }
  };
}

function CopyRow({
  copy,
  hosts,
  template,
  viewerHost,
}: {
  copy: AppCodeCopy;
  hosts: HostSummary[];
  template: string;
  viewerHost?: string;
}) {
  const links = copyLinks(copy, template, viewerHost);
  const copyText = useCopy();
  return (
    <div className="kw-list-row kw-code-row kw-copy">
      <Icon name={copy.rootCommit || copy.branch ? 'code' : 'folder'} size={16} />
      <span>
        <b>
          {hostName(hosts, copy.hostId)}
          {copy.dirty && <i className="kw-dirty" title="Uncommitted changes" />}
          {copy.primary && <span className="kw-chip">Primary</span>}
        </b>
        <small>
          <code>{copy.path}</code>
        </small>
        <small className="kw-muted">
          {[copy.branch, copy.lastCommit && `last commit ${formatTimeAgo(copy.lastCommit)}`, copy.remote]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </span>
      <span className="kw-copy-actions">
        {links.t3 && (
          <a className="kw-text" href={links.t3} target="_blank" rel="noreferrer" title="Open this checkout in T3 Code">
            T3 <Icon name="ext" size={13} />
          </a>
        )}
        {links.file && (
          <a className="kw-text" href={links.file} title="Open the folder on this computer">
            Folder
          </a>
        )}
        {links.editor && (
          <a className="kw-text" href={links.editor} title="Open in your editor">
            Editor <Icon name="ext" size={13} />
          </a>
        )}
        <button type="button" className="kw-text" onClick={() => void copyText(copy.path, 'path')}>
          <Icon name="copy" size={13} /> Path
        </button>
        {links.ssh && (
          <button type="button" className="kw-text" onClick={() => void copyText(links.ssh as string, 'SSH command')}>
            <Icon name="term" size={13} /> SSH
          </button>
        )}
      </span>
    </div>
  );
}

function CodeLink({
  code,
  hosts,
  template,
  viewerHost,
}: {
  code: AppCodeView;
  hosts: HostSummary[];
  template: string;
  viewerHost?: string;
}) {
  return (
    <div className="kw-code-link">
      <div className="kw-heading">
        <h3>
          <span className="kw-chip">{code.role}</span> {code.t3?.title ?? code.label}
        </h3>
        <CodeStateBadge state={code.state} />
        {code.t3 && (
          <a className="btn soft sm" href={code.t3.link} target="_blank" rel="noreferrer">
            Open in T3 Code <Icon name="ext" size={14} />
          </a>
        )}
      </div>
      {code.moved && (
        <p className="kw-note t-sky">
          <Icon name="route" />
          <span>
            Moved {formatTimeAgo(code.moved.at)} from <code>{code.moved.from}</code> to <code>{code.moved.to}</code>.
            Keepwatch follows it; update the link when convenient.
          </span>
        </p>
      )}
      {code.state === 'missing' && (
        <p className="kw-note t-warn">
          <Icon name="alert" />
          <span>Not found anywhere since {formatTimeAgo(code.goneSince)}. The link is kept.</span>
        </p>
      )}
      {code.state === 'unknown' && !code.copies.length && (
        <p className="kw-muted">No agent or T3 Code read covers {code.label} yet.</p>
      )}
      {code.copies.map((copy) => (
        <CopyRow
          key={`${copy.hostId}:${copy.path}`}
          copy={copy}
          hosts={hosts}
          template={template}
          viewerHost={viewerHost}
        />
      ))}
    </div>
  );
}

function Deployment({ deployment, hosts }: { deployment: AppDeploymentView; hosts: HostSummary[] }) {
  return (
    <section className="kw-panel kw-deployment">
      <div className="kw-heading">
        <h2>{deployment.name === 'default' ? 'Runs on' : deployment.name}</h2>
        <small className="kw-muted">
          {deployment.hosts.length} {deployment.hosts.length === 1 ? 'host' : 'hosts'}
        </small>
      </div>
      {deployment.hosts.map((h) => (
        <div key={h.hostId} className="kw-deploy-host">
          <Link className="kw-text" to={`/hosts/${encodeURIComponent(h.hostId)}?tab=code`}>
            <Icon name="server" size={15} /> {hostName(hosts, h.hostId)}
          </Link>
          {h.components.map((c) => (
            <div className="kw-list-row kw-code-row" key={`${c.kind}:${c.user ?? ''}:${c.name ?? c.path}`}>
              <StatusIcon tone={componentTone(c)} />
              <span>
                <b>
                  {c.name ?? c.path} <UserBadge scope={c.scope} user={c.user} />
                </b>
                <small>
                  {[
                    kindLabel[c.kind],
                    c.state,
                    c.match === 'path' ? 'found by folder' : c.match === 'name' ? 'found by name' : undefined,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </span>
              {c.services?.length ? (
                <Link className="kw-text" to={`/services?service=${encodeURIComponent(c.services[0] as string)}`}>
                  Service <Icon name="chev" size={13} />
                </Link>
              ) : null}
            </div>
          ))}
        </div>
      ))}
      {deployment.endpoints.length > 0 && (
        <div className="kw-endpoints">
          <small className="kw-muted">Reached at</small>
          {deployment.endpoints.map((e) => {
            const address = e.url ?? `${hostName(hosts, e.host)}:${e.port}`;
            return (
              <div className="kw-list-row kw-code-row" key={`${address}:${e.network}`}>
                <StatusIcon tone={e.status ? statusToTone(e.status) : 'off'} />
                <span>
                  <b>
                    {e.url ? (
                      <a href={e.url} target="_blank" rel="noreferrer">
                        {e.url.replace(/^https?:\/\//, '')}
                      </a>
                    ) : (
                      address
                    )}
                  </b>
                  <small>
                    {[e.monitorName && `monitor ${e.monitorName}`, e.proxy && `via ${e.proxy}`]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </span>
                <NetworkBadge network={e.network} />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function suggestionText(s: AppSuggestionLink) {
  return s.kind === 'code'
    ? `Link ${s.title} as ${s.code.role} code`
    : `Add ${s.component.name ?? s.component.path}${s.component.user ? ` (user ${s.component.user})` : ''} (${kindLabel[s.component.kind]})`;
}

function Suggestions({ list, appName }: { list: AppSuggestionLink[]; appName?: string }) {
  const edit = useEditInventory();
  const { showToast } = useAppContext();
  const fail = (e: unknown) =>
    showToast(
      'alert',
      'Could not save',
      e instanceof ApiError && e.detail ? e.detail : e instanceof Error ? e.message : undefined,
    );
  if (!list.length) return null;
  return (
    <section className="kw-panel">
      <div className="kw-heading">
        <h2>Suggestions</h2>
        <small className="kw-muted">{list.length}</small>
      </div>
      {list.map((s) => (
        <div className="kw-list-row kw-code-row" key={s.id}>
          <Icon name="spark" size={16} />
          <span>
            <b>{suggestionText(s)}</b>
            <small>
              {s.reason}
              {!s.appId && ' · no app yet'}
            </small>
          </span>
          <span className="kw-copy-actions">
            {s.appId && (
              <button
                type="button"
                className="btn soft sm"
                disabled={edit.isPending}
                onClick={() =>
                  edit.mutate(
                    {
                      message: `Accept suggestion for ${appName ?? s.appId}`,
                      change: (doc) => ({
                        ...doc,
                        applications: doc.applications.map((a) => (a.id === s.appId ? acceptSuggestion(a, s) : a)),
                      }),
                    },
                    { onError: fail, onSuccess: () => showToast('check', 'Added', suggestionText(s)) },
                  )
                }
              >
                Accept
              </button>
            )}
            <button
              type="button"
              className="kw-text"
              disabled={edit.isPending}
              onClick={() =>
                edit.mutate(
                  { message: 'Ignore app suggestion', change: (doc) => ignoreSuggestion(doc, s.id) },
                  { onError: fail },
                )
              }
            >
              Ignore
            </button>
          </span>
        </div>
      ))}
    </section>
  );
}

/** `/applications/:id`: one app's code, deployments, endpoints and activity. */
export function ApplicationPage() {
  const { id = '' } = useParams();
  const { data, isLoading } = useFleetApps();
  const { data: hosts = [] } = useHosts();
  const [editing, setEditing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<LinkSettings>(() => linkSettings());
  const inventory = useInventory(editing);
  const app = data?.apps.find((a) => a.id === id);
  const authored = inventory.data?.applications.find((a) => a.id === id);
  if (!data || !app)
    return (
      <Shell title="App">
        {!data ? (
          <PageState loading={isLoading} label="apps" />
        ) : (
          <div className="tile empty">
            <Hoot mood="curious" size={56} />
            <b>No app called {id}</b>
            <Link className="btn soft" to="/applications">
              All apps
            </Link>
          </div>
        )}
      </Shell>
    );
  const template = editorTemplate(data, settings);
  const suggestions = data.suggestions.filter((s) => s.appId === app.id);
  return (
    <Shell title={app.name}>
      <div className="kw-app-page">
        <section className="kw-panel kw-app-head">
          <div className="kw-heading">
            <h2>
              {app.status && <StatusIcon tone={statusToTone(app.status)} />} {app.name}
            </h2>
            <span className="kw-copy-actions">
              <button type="button" className="kw-text" onClick={() => setSettingsOpen(true)}>
                <Icon name="gear" size={14} /> Links
              </button>
              <button type="button" className="btn soft sm" onClick={() => setEditing(true)}>
                Edit
              </button>
            </span>
          </div>
          {app.description && <p>{app.description}</p>}
          <p className="kw-muted">
            {app.aliases.length > 0 && <>Also known as {app.aliases.join(', ')}. </>}
            {app.appId && (
              <Link className="kw-text" to={`/apps?app=${encodeURIComponent(app.appId)}`}>
                Launcher <Icon name="chev" size={13} />
              </Link>
            )}
          </p>
        </section>
        <section className="kw-panel">
          <div className="kw-heading">
            <h2>Code</h2>
            <small className="kw-muted">{app.code.length}</small>
          </div>
          {app.code.length ? (
            app.code.map((c) => (
              <CodeLink key={c.index} code={c} hosts={hosts} template={template} viewerHost={settings.viewerHost} />
            ))
          ) : (
            <p className="kw-muted">No code linked. Edit the app to link a folder or a T3 Code project.</p>
          )}
        </section>
        {app.deployments.map((d) => (
          <Deployment key={d.name} deployment={d} hosts={hosts} />
        ))}
        <Suggestions list={suggestions} appName={app.name} />
        <section className="kw-panel">
          <div className="kw-heading">
            <h2>Activity</h2>
          </div>
          {app.events.length ? (
            app.events.map((e) => (
              <div className="kw-list-row kw-code-row" key={`${e.at}:${e.text}`}>
                <Icon name={e.kind === 'moved' ? 'route' : e.kind === 'missing' ? 'alert' : 'check'} size={15} />
                <span>
                  <b>{e.text}</b>
                  <small>{formatTimeAgo(e.at)}</small>
                </span>
              </div>
            ))
          ) : (
            <p className="kw-muted">Nothing has moved.</p>
          )}
        </section>
      </div>
      {editing &&
        (authored && inventory.data ? (
          <AppEditor
            app={authored}
            base={inventory.data}
            hosts={hosts}
            onClose={() => setEditing(false)}
            onSaved={() => setEditing(false)}
          />
        ) : (
          <EditUnavailable loading={inventory.isLoading} onClose={() => setEditing(false)} />
        ))}
      {settingsOpen && (
        <LinkSettingsSheet
          settings={settings}
          installation={data.editorUrl}
          hosts={hosts}
          onClose={() => setSettingsOpen(false)}
          onSave={(next) => {
            setSettings(next);
            setSettingsOpen(false);
          }}
        />
      )}
    </Shell>
  );
}

function EditUnavailable({ loading, onClose }: { loading: boolean; onClose: () => void }) {
  if (loading) return null;
  return (
    <div className="kw-panel kw-meta" role="alert">
      <b>Editing needs a Keepwatch server with an owner login.</b>
      <button type="button" className="kw-text" onClick={onClose}>
        Dismiss
      </button>
    </div>
  );
}

function AppCard({ app, hosts }: { app: FleetAppView; hosts: HostSummary[] }) {
  const where = [...new Set(app.deployments.flatMap((d) => d.hosts.map((h) => h.hostId)))];
  const worst = app.code.find((c) => c.state === 'missing') ?? app.code.find((c) => c.state === 'moved');
  return (
    <Link className="kw-list-row kw-code-row kw-app-card" to={`/applications/${encodeURIComponent(app.id)}`}>
      <StatusIcon tone={app.status ? statusToTone(app.status) : 'off'} />
      <span>
        <b>
          {app.name} {worst && <CodeStateBadge state={worst.state} />}
        </b>
        <small>
          {[
            app.aliases.join(', '),
            where.map((h) => hostName(hosts, h)).join(', '),
            app.code.length && `${app.code.length} code`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </span>
      <Icon name="chev" size={14} />
    </Link>
  );
}

function NotInAnyApp({ state, hosts }: { state: FleetAppsState; hosts: HostSummary[] }) {
  const rows = state.unattributed.filter((u) => u.units.length || u.services.length);
  if (!rows.length)
    return <p className="kw-muted">Every unit and container on hosts with an inventory is in an app.</p>;
  return (
    <>
      {rows.map((u) => (
        <section className="kw-panel" key={u.hostId}>
          <div className="kw-heading">
            <h3>{hostName(hosts, u.hostId)}</h3>
            <small className="kw-muted">{u.units.length + u.services.length}</small>
          </div>
          {u.units.map((ref) => {
            const unit = parseUnitRef(ref);
            return (
              <div className="kw-list-row kw-code-row" key={ref}>
                <Icon name="gear" size={15} />
                <span>
                  <b>
                    {unit.name} <UserBadge scope={unit.scope} user={unit.user} />
                  </b>
                  <small>Unit</small>
                </span>
              </div>
            );
          })}
          {u.services.map((sid) => (
            <Link className="kw-list-row kw-code-row" key={sid} to={`/services?service=${encodeURIComponent(sid)}`}>
              <Icon name="cube" size={15} />
              <span>
                <b>{sid}</b>
                <small>Container</small>
              </span>
            </Link>
          ))}
        </section>
      ))}
    </>
  );
}

/** `/applications`: every Fleet map app, searchable by alias, unit, folder or T3 Code title. */
export function ApplicationsPage() {
  const { data, isLoading } = useFleetApps();
  const { data: hosts = [] } = useHosts();
  const [query, setQuery] = useState('');
  const [params, setParams] = useSearchParams();
  const show = params.get('show');
  const view = show === 'orphans' || show === 'unversioned' ? show : 'apps';
  const setView = (next: 'apps' | 'orphans' | 'unversioned') =>
    setParams(next === 'apps' ? {} : { show: next }, { replace: true });
  const results = useMemo(() => searchFleetApps(data?.apps ?? [], query), [data, query]);
  const loose = data?.suggestions.filter((s) => !s.appId) ?? [];
  return (
    <Shell title="App map">
      {!data ? (
        <PageState loading={isLoading} label="apps" />
      ) : (
        <div className="kw-app-page">
          <div className="svc-tools">
            <nav className="seg" aria-label="Show">
              {(
                [
                  ['apps', 'Apps'],
                  ['orphans', 'Not in any app'],
                  [
                    'unversioned',
                    `Not in git${data.unversioned.items.length ? ` (${data.unversioned.items.length})` : ''}`,
                  ],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={view === key ? 'on' : ''}
                  aria-pressed={view === key}
                  onClick={() => setView(key)}
                >
                  {label}
                </button>
              ))}
            </nav>
            {view === 'apps' && (
              <div className="kw-input">
                <Icon name="search" size={17} />
                <input
                  aria-label="Search apps"
                  placeholder="Name, alias, unit, folder or T3 project"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}
          </div>
          {view === 'orphans' ? (
            <NotInAnyApp state={data} hosts={hosts} />
          ) : view === 'unversioned' ? (
            <UnversionedList state={data.unversioned} hosts={hosts} />
          ) : (
            <>
              <section className="kw-panel">
                {results.length ? (
                  results.map((app) => <AppCard key={app.id} app={app} hosts={hosts} />)
                ) : (
                  <p className="kw-muted">
                    {data.apps.length ? 'No matching apps.' : 'No applications yet. Add one on the Fleet map.'}
                  </p>
                )}
              </section>
              <Suggestions list={loose} />
            </>
          )}
        </div>
      )}
    </Shell>
  );
}
