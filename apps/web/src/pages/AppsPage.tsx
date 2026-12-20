import type { App, AppUrlKind } from '@keepwatch/shared';
import {
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useApps, useCreateApp, useFleetApps, useHosts, usePatchApp, useServices } from '../api/queries';
import { AppSuggestions } from '../components/apps/AppSuggestions';
import { type Anchor, UrlPopover } from '../components/apps/UrlPopover';
import { Hoot } from '../components/Hoot';
import { Icon } from '../components/Icon';
import { StatusIcon } from '../components/Ring';
import { Sheet } from '../components/Sheet';
import { Shell } from '../components/Shell';
import { useAppContext } from '../context/AppContext';
import {
  appGlyph,
  appMonogram,
  filterApps,
  hostDisplayName,
  hostGlyph,
  type IconName,
  isLightHex,
  primaryAppUrl,
  shortUrl,
  statusToTone,
} from '../lib/format';

const GROUP_ORDER = ['Media', 'Home', 'Games', 'Infrastructure', 'Sites', 'Dev'];

const URL_META: Record<AppUrlKind, { label: string; icon: IconName }> = {
  lan: { label: 'LAN', icon: 'home' },
  tailnet: { label: 'Tailnet', icon: 'lock' },
  public: { label: 'Public', icon: 'globe' },
};

const SOURCE_LABEL: Record<App['source'], string> = {
  nginx: 'nginx',
  docker: 'Docker',
  dns: 'DNS',
  builder: 'Site builder',
  proxmox: 'Proxmox',
  config: 'Configuration',
  demo: 'Demo',
};
const ACCESS_LABEL: Record<App['auth'], string> = {
  none: 'No login',
  login: 'Login',
  public: 'Public site',
  whitelist: 'Allowlist',
  unknown: 'Unknown',
};

function certificateLifetime(days: number | undefined) {
  if (days == null) return 'Not reported';
  if (days < 0) return 'Expired';
  if (days === 0) return 'Expires today';
  return `${days} ${days === 1 ? 'day' : 'days'} left`;
}

function highlightMatch(text: string, query: string): ReactNode {
  const q = query.trim().toLowerCase();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function isFlagged(app: App): boolean {
  return Boolean(app.flag && app.urls.some((u) => u.kind === 'public'));
}

function AppTileIcon({ app, size }: { app: App; size: number }) {
  const tint = app.tint ?? '#6C8EE6';
  const glyph = appGlyph(app);
  const down = app.status === 'down' || app.status === 'crit';
  return (
    <span
      className={`aic${isLightHex(tint) ? ' lt' : ''}${down ? ' dn' : ''}`}
      style={{ '--tint': tint, '--s': `${size}px` } as React.CSSProperties}
    >
      {glyph ? <Icon name={glyph} size={Math.round(size * 0.5)} /> : <b>{appMonogram(app.name)}</b>}
      {down && (
        <i className="hx">
          <Icon name="x" size={11} />
        </i>
      )}
    </span>
  );
}

export function AppsPage() {
  const navigate = useNavigate();
  const { showToast } = useAppContext();
  const { data, isLoading } = useApps();
  const { data: hosts = [] } = useHosts();
  const { data: services = [] } = useServices();
  const patchApp = usePatchApp();
  const createApp = useCreateApp();
  const { data: fleetApps } = useFleetApps();

  const [query, setQuery] = useState('');
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('app');
  const setSelectedId = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('app', id);
    else next.delete('app');
    setParams(next, { replace: true });
  };
  const [group, setGroup] = useState<string | null>(null);
  const [pinsOnly, setPinsOnly] = useState(false);
  const [directory, setDirectory] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  // Add app form fields
  const [formName, setFormName] = useState('');
  const [formUrl, setFormUrl] = useState('');
  const [formGroup, setFormGroup] = useState('Infrastructure');
  const [formHostId, setFormHostId] = useState('');
  const [formPinned, setFormPinned] = useState(false);

  const searchRef = useRef<HTMLInputElement | null>(null);

  const apps = data?.apps ?? [];
  const suggestions = data?.suggestions ?? [];

  const hostNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const h of hosts) {
      map[h.id] = hostDisplayName(h);
    }
    return map;
  }, [hosts]);

  const filtered = useMemo(
    () => filterApps(apps, query, hostNames).filter((a) => (pinsOnly ? a.pinned : !group || a.group === group)),
    [apps, query, hostNames, pinsOnly, group],
  );
  const selectedApp = useMemo(() => apps.find((a) => a.id === selectedId) ?? null, [apps, selectedId]);

  // Keep the shortcut registered while React updates search results or closes a sheet.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !e.defaultPrevented &&
        !document.querySelector('[role="dialog"]') &&
        e.target instanceof HTMLElement &&
        !e.target.closest('input,textarea,select,[contenteditable=true]')
      ) {
        e.preventDefault();
        searchRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      showToast('copy', 'Copied', shortUrl(url));
    } catch {
      showToast('alert', 'Could not copy', 'Open the app details to select the address.');
    }
  };

  const openUrl = (url: string) => {
    window.open(url, '_blank', 'noopener,noreferrer');
    showToast('ext', 'Opening', shortUrl(url));
  };

  const handleTogglePin = (app: App) => {
    patchApp.mutate(
      { id: app.id, patch: { pinned: !app.pinned } },
      {
        onError: () => showToast('alert', 'Pin change failed', 'Please try again.'),
        onSuccess: (updated) => {
          showToast('star', updated.pinned ? 'Pinned' : 'Unpinned', updated.name);
        },
      },
    );
  };

  // URL popover: one at a time, opened by hovering or focusing a tile, floating above every tray.
  const [pop, setPop] = useState<{ appId: string; anchor: Anchor } | null>(null);
  const popTimer = useRef<number | undefined>(undefined);
  const closePop = useCallback(() => {
    window.clearTimeout(popTimer.current);
    setPop(null);
  }, []);
  const holdPop = useCallback(() => window.clearTimeout(popTimer.current), []);
  const leavePop = useCallback(() => {
    window.clearTimeout(popTimer.current);
    popTimer.current = window.setTimeout(() => setPop(null), 160);
  }, []);
  const popApp = pop ? apps.find((a) => a.id === pop.appId) : undefined;

  useEffect(() => {
    if (selectedId || addOpen) closePop();
  }, [selectedId, addOpen, closePop]);
  useEffect(() => () => window.clearTimeout(popTimer.current), []);

  const popTriggers = (app: App) => {
    if (app.urls.length === 0) return {};
    const open = (e: React.MouseEvent<HTMLElement> | React.FocusEvent<HTMLElement>) => {
      holdPop();
      const r = e.currentTarget.getBoundingClientRect();
      setPop({ appId: app.id, anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width } });
    };
    return { onMouseEnter: open, onMouseLeave: leavePop, onFocus: open, onBlur: leavePop };
  };

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!formName.trim() || !formUrl.trim()) return;
    let url = formUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }
    let parsedPort: number | undefined;
    try {
      const u = new URL(url);
      if (!u.hostname || u.username || u.password) throw new Error('Invalid app address');
      if (u.port) parsedPort = Number(u.port);
    } catch {
      showToast('alert', 'Invalid address', 'Enter a valid URL without credentials.');
      return;
    }
    createApp.mutate(
      {
        name: formName.trim(),
        url,
        group: formGroup,
        hostId: formHostId || undefined,
        port: parsedPort,
        pinned: formPinned,
      },
      {
        onError: () => showToast('alert', 'Could not add app', 'Check the URL and app name.'),
        onSuccess: (created) => {
          setAddOpen(false);
          setFormName('');
          setFormUrl('');
          setFormHostId('');
          setFormPinned(false);
          showToast('plus', 'Added', created.name);
        },
      },
    );
  };

  const renderUrlRow = (app: App, kind: AppUrlKind, url: string, big = false, highlight = '') => {
    const meta = URL_META[kind];
    const warn = kind === 'public' && isFlagged(app);
    return (
      <span key={`${kind}-${url}`} className={`urow${warn ? ' t-warn' : ''}${big ? ' big' : ''}`}>
        <span className="uk">
          <Icon name={warn ? 'unlock' : meta.icon} size={big ? 14 : 12} />
          {meta.label}
        </span>
        <code title={url}>{big ? url : highlightMatch(shortUrl(url), highlight)}</code>
        <button
          type="button"
          className="ub"
          onClick={(e) => {
            e.stopPropagation();
            copyUrl(url);
          }}
          aria-label={`Copy ${meta.label}`}
        >
          <Icon name="copy" size={big ? 16 : 14} />
        </button>
        <button
          type="button"
          className="ub"
          onClick={(e) => {
            e.stopPropagation();
            openUrl(url);
          }}
          aria-label={`Open ${meta.label}`}
        >
          <Icon name="ext" size={big ? 16 : 14} />
        </button>
      </span>
    );
  };

  const groups = Array.from(new Set(apps.map((a) => a.group))).sort(
    (a, b) =>
      (GROUP_ORDER.includes(a) ? GROUP_ORDER.indexOf(a) : 100) -
      (GROUP_ORDER.includes(b) ? GROUP_ORDER.indexOf(b) : 100),
  );
  const pinned = !directory && !group && !query.trim() ? filtered.filter((a) => a.pinned) : [];
  const visible = filtered.filter((a) => !pinned.includes(a));
  const shortcut = (a: App, pin: boolean) => {
    const url =
      a.urls.find((u) => query.trim() && u.url.toLowerCase().includes(query.trim().toLowerCase()))?.url ??
      primaryAppUrl(a);
    const location = [a.hostId ? (hostNames[a.hostId] ?? a.hostId) : a.group, a.port].filter(Boolean).join(' · ');
    const note = a.flag ?? (a.status === 'down' ? 'Offline' : location);
    return (
      <div key={a.id} className={`kw-shortcut hover${pin ? ' pinned' : ''}`}>
        <button
          type="button"
          className="kw-app-face"
          aria-label={`${a.name} details`}
          onClick={() => setSelectedId(a.id)}
        >
          <span className="kw-app-mark">
            <AppTileIcon app={a} size={pin ? 56 : 44} />
            <StatusIcon tone={a.flag ? 'warn' : statusToTone(a.status)} />
          </span>
          <span>
            <b>{highlightMatch(a.name, query)}</b>
            <small title={url}>{pin || !url ? note : highlightMatch(shortUrl(url), query)}</small>
          </span>
        </button>
        <div className="kw-app-foot">
          {!pin && <span title={note}>{note}</span>}
          {url && (
            <>
              <button
                type="button"
                aria-label={`Copy ${a.name} address`}
                title="Copy address"
                onClick={() => void copyUrl(url)}
                {...popTriggers(a)}
              >
                <Icon name="copy" size={16} />
              </button>
              <button type="button" aria-label={`Open ${a.name}`} title={`Open ${a.name}`} onClick={() => openUrl(url)}>
                <Icon name="ext" size={16} />
              </button>
            </>
          )}
        </div>
      </div>
    );
  };
  const reset = () => {
    setQuery('');
    setGroup(null);
    setPinsOnly(false);
  };

  const detailHost = selectedApp?.hostId ? hosts.find((h) => h.id === selectedApp.hostId) : undefined;
  const detailContainer = selectedApp
    ? services.find(
        (s) =>
          s.hostId === selectedApp.hostId &&
          selectedApp.port != null &&
          s.ports.some((p) => p.port === selectedApp.port && p.protocol === 'tcp'),
      )
    : undefined;
  const siblingApps = selectedApp?.hostId
    ? apps.filter((a) => a.hostId === selectedApp.hostId && a.id !== selectedApp.id).slice(0, 6)
    : [];

  return (
    <Shell title="Apps">
      <div className="kw-meta kw-overline">
        <small>
          {apps.length} {apps.length === 1 ? 'app' : 'apps'}
        </small>
        <div className="kw-mode">
          <button type="button" onClick={() => setDirectory(false)} aria-pressed={!directory}>
            Shelf
          </button>
          <button type="button" onClick={() => setDirectory(true)} aria-pressed={directory}>
            Directory
          </button>
        </div>
      </div>
      <div className="kw-app-tools">
        <label className="kw-input">
          <Icon name="search" size={18} />
          <input
            aria-label="Find an app"
            type="search"
            placeholder="Find an app, URL, host or port"
            ref={searchRef}
            value={query}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
              if (event.key === 'Enter' && query.trim() && filtered[0]) {
                event.preventDefault();
                setSelectedId(filtered[0].id);
              }
            }}
            onChange={(e) => {
              setQuery(e.target.value);
              setGroup(null);
              setPinsOnly(false);
            }}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <AppSuggestions suggestions={suggestions} hostNames={hostNames} />
        <Link className="btn soft" to="/applications" title="Apps with their code and deployments">
          <Icon name="code" size={17} /> App map
        </Link>
        <button type="button" className="btn primary" onClick={() => setAddOpen(true)}>
          <Icon name="plus" size={17} /> Add app
        </button>
      </div>
      <nav aria-label="App groups" className="seg kw-app-groups">
        <button
          type="button"
          className={!group && !pinsOnly ? 'on' : ''}
          onClick={() => {
            setGroup(null);
            setPinsOnly(false);
          }}
        >
          All
        </button>
        <button
          type="button"
          className={pinsOnly ? 'on' : ''}
          onClick={() => {
            setPinsOnly(true);
            setGroup(null);
          }}
        >
          Pinned
        </button>
        {groups.map((g) => (
          <button
            key={g}
            type="button"
            className={group === g ? 'on' : ''}
            onClick={() => {
              setGroup(g);
              setPinsOnly(false);
            }}
          >
            {g}
          </button>
        ))}
      </nav>
      {isLoading ? (
        <div className="tile empty">
          <Hoot mood="thinking" size={56} />
          <b>Loading apps…</b>
        </div>
      ) : (
        <>
          {!filtered.length && (
            <div className="tile empty">
              <Hoot mood="curious" size={58} />
              <b>{!apps.length ? 'No apps yet' : 'No matching apps'}</b>
              {apps.length > 0 && (
                <button type="button" className="btn soft" onClick={reset}>
                  Clear filters
                </button>
              )}
            </div>
          )}
          {pinned.length > 0 && (
            <section className="kw-pinned">
              <div className="kw-heading">
                <h2>Pinned</h2>
                <span className="kw-inline">
                  <Icon name="star" size={14} />
                  {pinned.length}
                </span>
              </div>
              <div>{pinned.map((a) => shortcut(a, true))}</div>
            </section>
          )}
          {directory || query.trim() ? (
            <div className="kw-directory">
              {filtered.map((app) => (
                <div key={app.id} className="kw-panel">
                  <button type="button" className="kw-list-row" onClick={() => setSelectedId(app.id)}>
                    <AppTileIcon app={app} size={43} />
                    <span>
                      <b>{highlightMatch(app.name, query)}</b>
                      <small>
                        {highlightMatch(
                          [app.hostId ? (hostNames[app.hostId] ?? app.hostId) : app.group, app.port]
                            .filter(Boolean)
                            .join(' · '),
                          query,
                        )}
                      </small>
                    </span>
                    <StatusIcon tone={app.flag ? 'warn' : statusToTone(app.status)} />
                  </button>
                  {app.urls.map((u) => renderUrlRow(app, u.kind, u.url, false, query))}
                </div>
              ))}
            </div>
          ) : (
            <div className="kw-collections">
              {groups.map((g) => {
                const items = visible.filter((a) => a.group === g);
                return items.length ? (
                  <section
                    key={g}
                    data-single={items.length === 1}
                    style={{ '--shelf-rows': Math.ceil(items.length / 2) } as CSSProperties}
                  >
                    <div className="kw-heading">
                      <h2>{g}</h2>
                      <small>{items.length}</small>
                    </div>
                    <div>{items.map((a) => shortcut(a, false))}</div>
                  </section>
                ) : null;
              })}
            </div>
          )}
        </>
      )}
      {pop && popApp && (
        <UrlPopover anchor={pop.anchor} onClose={closePop} onEnter={holdPop} onLeave={leavePop}>
          {popApp.urls.map((u) => renderUrlRow(popApp, u.kind, u.url))}
        </UrlPopover>
      )}

      {/* App detail sheet */}
      <Sheet
        open={Boolean(selectedApp)}
        onClose={() => setSelectedId(null)}
        ariaLabel={selectedApp?.name ?? 'App detail'}
        className="appsheet"
      >
        {selectedApp && (
          <>
            <header className="shead">
              <AppTileIcon app={selectedApp} size={52} />
              <div>
                <h2>{selectedApp.name}</h2>
                <small>
                  {selectedApp.group}
                  {selectedApp.note ? ` · ${selectedApp.note}` : ''}
                </small>
              </div>
              <button type="button" className="xbtn" onClick={() => setSelectedId(null)} aria-label="Close">
                <Icon name="x" size={16} />
              </button>
            </header>

            <div className="kw-app-detail" key={selectedApp.id}>
              {isFlagged(selectedApp) && (
                <div className="aflag">
                  <Icon name="unlock" size={18} />
                  <b>{selectedApp.flag}</b>
                </div>
              )}

              <div className="aurls big">
                {selectedApp.urls.map((u) => renderUrlRow(selectedApp, u.kind, u.url, true))}
              </div>
              {fleetApps?.apps
                .filter((f) => f.appId === selectedApp.id)
                .map((f) => (
                  <Link key={f.id} className="btn soft" to={`/applications/${encodeURIComponent(f.id)}`}>
                    <Icon name="code" size={16} /> Code and deployments
                  </Link>
                ))}

              <dl className="kw-facts">
                <div>
                  <dt>Reachability</dt>
                  <dd className="kw-inline">
                    <StatusIcon tone={statusToTone(selectedApp.status)} />
                    {
                      { ok: 'Up', down: 'Down', crit: 'Critical', warn: 'Warning', unknown: 'Unknown' }[
                        selectedApp.status
                      ]
                    }
                    {selectedApp.responseMs != null && ` · ${selectedApp.responseMs} ms`}
                  </dd>
                </div>
                <div>
                  <dt>Access</dt>
                  <dd>{ACCESS_LABEL[selectedApp.auth]}</dd>
                </div>
                <div>
                  <dt>Host</dt>
                  <dd>
                    {selectedApp.hostId ? (
                      <button
                        type="button"
                        onClick={() => navigate(`/hosts/${encodeURIComponent(selectedApp.hostId ?? '')}`)}
                      >
                        {hostNames[selectedApp.hostId] ?? selectedApp.hostId}
                      </button>
                    ) : (
                      'Not reported'
                    )}
                  </dd>
                </div>
                {detailContainer && (
                  <div>
                    <dt>Container</dt>
                    <dd>
                      <button
                        type="button"
                        onClick={() => navigate(`/services?service=${encodeURIComponent(detailContainer.id)}`)}
                      >
                        {detailContainer.name}
                      </button>
                    </dd>
                  </div>
                )}
                {selectedApp.port != null && (
                  <div>
                    <dt>Port</dt>
                    <dd>{selectedApp.port}</dd>
                  </div>
                )}
                <div>
                  <dt>TLS certificate</dt>
                  <dd>{certificateLifetime(selectedApp.certDays)}</dd>
                </div>
                <div>
                  <dt>Found via</dt>
                  <dd>{SOURCE_LABEL[selectedApp.source]}</dd>
                </div>
              </dl>

              {siblingApps.length > 0 && selectedApp.hostId && (
                <div className="asib">
                  <span className="sl">
                    <Icon name={hostGlyph(detailHost)} size={13} />
                    Also on {hostNames[selectedApp.hostId] ?? selectedApp.hostId}
                  </span>
                  <span className="asibl">
                    {siblingApps.map((sib) => (
                      <button
                        key={sib.id}
                        type="button"
                        className="asb"
                        onClick={() => setSelectedId(sib.id)}
                        title={sib.name}
                      >
                        <AppTileIcon app={sib} size={40} />
                        <small>{sib.name}</small>
                      </button>
                    ))}
                  </span>
                </div>
              )}
            </div>
            <div className="sact">
              <button type="button" className="btn soft" onClick={() => handleTogglePin(selectedApp)}>
                <Icon name="star" size={17} />
                {selectedApp.pinned ? 'Unpin' : 'Pin'}
              </button>
              {primaryAppUrl(selectedApp) && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    const u = primaryAppUrl(selectedApp);
                    if (u) openUrl(u);
                  }}
                >
                  <Icon name="ext" size={17} />
                  Open
                </button>
              )}
            </div>
          </>
        )}
      </Sheet>

      {/* Add App Sheet */}
      <Sheet open={addOpen} onClose={() => setAddOpen(false)} ariaLabel="Add app">
        <header className="shead">
          <span className="sg">
            <Icon name="plus" size={20} />
          </span>
          <div>
            <h2>Add app</h2>
            <small>Manual launcher entry</small>
          </div>
          <button type="button" className="xbtn" onClick={() => setAddOpen(false)} aria-label="Close">
            <Icon name="x" size={16} />
          </button>
        </header>

        <form onSubmit={handleCreateSubmit} style={{ display: 'grid', gap: 14 }}>
          <div className="field">
            <label htmlFor="app-name">Name</label>
            <input
              id="app-name"
              type="text"
              required
              placeholder="Grafana"
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="app-url">URL</label>
            <input
              id="app-url"
              type="text"
              required
              placeholder="http://192.168.20.20:3000"
              value={formUrl}
              onChange={(e) => setFormUrl(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="app-group">Group</label>
            <select id="app-group" value={formGroup} onChange={(e) => setFormGroup(e.target.value)}>
              {GROUP_ORDER.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="app-host">Host (optional)</label>
            <select id="app-host" value={formHostId} onChange={(e) => setFormHostId(e.target.value)}>
              <option value="">None</option>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {hostDisplayName(h)}
                </option>
              ))}
            </select>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, fontWeight: 500 }}>
            <input type="checkbox" checked={formPinned} onChange={(e) => setFormPinned(e.target.checked)} />
            Pin to top
          </label>

          <div className="sact">
            <button type="button" className="btn soft" onClick={() => setAddOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={createApp.isPending}>
              <Icon name="plus" size={16} />
              Add
            </button>
          </div>
        </form>
      </Sheet>
    </Shell>
  );
}
