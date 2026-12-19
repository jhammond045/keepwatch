import type { FleetInventory, FleetSnapshot, InventoryState } from '@keepwatch/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, fetchJson, isBrowserDemo } from '../api/client';
import { useApps, useHosts, useServices } from '../api/queries';
import { Atlas } from '../components/inventory/Atlas';
import { Comparison, changes } from '../components/inventory/Comparison';
import { Directory } from '../components/inventory/Directory';
import { locationOptions, pathParts } from '../components/inventory/edits';
import { History } from '../components/inventory/History';
import { Inbox } from '../components/inventory/Inbox';
import { Inspector, type Target } from '../components/inventory/Inspector';
import { Shell } from '../components/Shell';
import { machines, pathName, type View } from '../lib/fleet';
import { deviceEdit, documentOf, unassigned } from '../lib/inventory';
import { changesOnly } from '../lib/plans';
import '../styles/fleet.css';
import '../styles/inventory.css';

const empty: FleetSnapshot = { devices: [], applications: [], warnings: [], workloads: [] };
const demo: FleetSnapshot = {
  ...empty,
  devices: [
    { id: 'modem', kind: 'device', location: ['Home', 'Office'] },
    { id: 'router', kind: 'router', via: 'modem', location: ['Home', 'Office'] },
    ...['pve', 'nas', 'devbox'].map((id) => ({
      id,
      kind: 'host' as const,
      location: ['Home', 'Office'],
      via: 'router',
      medium: 'Ethernet',
    })),
    { id: 'studio', name: 'Studio', kind: 'host', location: ['Home', 'Upstairs'], planned: true },
  ],
  applications: [
    {
      id: 'library',
      name: 'Media library',
      host: 'media',
      services: ['plex', 'sonarr', 'radarr'],
      dependsOn: [],
      moveTo: 'studio',
    },
  ],
  workloads: [{ id: 'preview', host: 'devbox', name: 'Preview', state: 'running' }],
};
type Panel = Target | 'history' | 'inbox' | 'bulk' | 'compare';
const fallback: InventoryState = { ...empty, history: [], observations: [], revision: 0, editable: false };
export function FleetPage() {
  const qc = useQueryClient();
  const hosts = useHosts(),
    services = useServices(),
    apps = useApps();
  const [panel, setPanel] = useState<Panel>();
  const [view, setView] = useState<View>('Physical');
  const [scope, setScope] = useState('');
  const [term, search] = useState('');
  const [only, setOnly] = useState(false);
  const [directory, setDirectory] = useState(false);
  const [wide, enlarge] = useState(false);
  const [selected, select] = useState<string[]>([]);
  const [error, report] = useState('');
  const [busy, setBusy] = useState(false);
  const undo = useRef<FleetInventory[]>([]),
    redo = useRef<FleetInventory[]>([]);
  const lastEdit = useRef<number | undefined>(undefined);
  const editBase = useRef(0);
  const inv = useQuery({
    queryKey: ['inventory'],
    queryFn: () => (isBrowserDemo() ? { ...fallback, ...demo } : fetchJson<InventoryState>('/api/inventory')),
    refetchInterval: panel ? false : 30000,
    refetchOnWindowFocus: false,
  });
  const state = inv.data ?? fallback;
  const staleHistory = lastEdit.current !== undefined && lastEdit.current !== state.revision;
  function discard() {
    return !document.querySelector('.ki[data-dirty="true"]') || window.confirm('Discard unsaved inventory edits?');
  }
  function open(t: Panel) {
    if (!discard()) return;
    editBase.current = state.revision;
    report('');
    setPanel(t);
  }
  function close() {
    setPanel(undefined);
    report('');
  }
  function reload() {
    close();
    undo.current = [];
    redo.current = [];
    void inv.refetch();
  }
  async function save(next: FleetInventory, message: string, action: 'edit' | 'undo' | 'redo' = 'edit') {
    if (busy) return false;
    if ((action !== 'edit' || !target) && !discard()) return false;
    if (!state.editable) {
      report('Configure an owner login to edit inventory.');
      return false;
    }
    setBusy(true);
    try {
      const result = await fetchJson<InventoryState>('/api/inventory', {
        method: 'POST',
        body: JSON.stringify({
          inventory: documentOf(next),
          message: message.slice(0, 180),
          revision: panel ? editBase.current : state.revision,
        }),
      });
      if (result.revision !== state.revision) {
        if (staleHistory) {
          undo.current = [];
          redo.current = [];
        }
        lastEdit.current = result.revision;
        if (action === 'undo') {
          undo.current.pop();
          redo.current.push(documentOf(state));
        } else {
          undo.current.push(documentOf(state));
          if (action === 'redo') redo.current.pop();
          else redo.current = [];
        }
      }
      qc.setQueryData(['inventory'], result);
      select([]);
      close();
      return true;
    } catch (e) {
      report(e instanceof ApiError && e.detail ? e.detail : 'Could not save inventory. Reload and try again.');
      return false;
    } finally {
      setBusy(false);
    }
  }
  const serviceList = [...(services.data ?? []), ...(state.discoveredServices ?? [])];
  const canonical = (url: string) => url.replace(/\/$/, '');
  const appList = [
    ...(apps.data?.apps ?? []),
    ...(state.discoveredApps ?? []).filter(
      (a) =>
        state.applications.some((existing) => existing.appId === a.id) ||
        (!apps.data?.apps.some((existing) =>
          existing.urls.some((u) => a.urls.some((url) => canonical(url.url) === canonical(u.url))),
        ) &&
          !state.applications.some(
            (existing) => existing.url && a.urls.some((url) => canonical(url.url) === canonical(existing.url ?? '')),
          )),
    ),
  ];
  const build = (v: View) => machines(state, hosts.data ?? [], serviceList, appList, v);
  const current = build('Physical'),
    planned = build('Planned');
  const all = current.concat(planned.filter((p) => !current.some((c) => c.id === p.id)));
  const items = changes(current, planned, state);
  const isolated = view === 'Planned' && only;
  const visible = isolated
    ? changesOnly(planned, state)
    : view === 'Physical'
      ? current
      : view === 'Planned'
        ? planned
        : build(view);
  const list = visible.filter(
    (d) =>
      (!scope || pathName(d) === scope || pathName(d).startsWith(`${scope} / `)) &&
      [
        d.id,
        d.label,
        d.owner,
        d.note,
        d.live?.ip,
        ...(d.observations ?? []).flatMap((o) => [o.name, o.model, o.mac, o.ip]),
        d.medium,
        pathName(d),
        ...d.groups.flatMap((g) => [
          g.name,
          ...g.services,
          ...g.members.flatMap((s) => [s.name, state.serviceNames?.[s.id]]),
        ]),
        ...d.loose.flatMap((s) => [s.name, state.serviceNames?.[s.id]]),
        ...d.jobs.map((j) => j.name),
      ]
        .join(' ')
        .toLowerCase()
        .includes(term.trim().toLowerCase()),
  );
  const physical = view === 'Physical' || view === 'Planned';
  const locations = locationOptions(state);
  function move(ids: string[], path: string[]) {
    let next = documentOf(state);
    for (const id of ids) {
      const d = next.devices.find((d) => d.id === id);
      next = deviceEdit(
        next,
        id,
        view === 'Planned' && !d?.planned ? { plan: { ...d?.plan, location: path } } : { location: path },
      );
    }
    void save(next, `Move ${ids.length} devices to ${path.join(' / ')}`);
  }
  function historyStep(direction: 'undo' | 'redo') {
    const item = (direction === 'undo' ? undo : redo).current.at(-1);
    if (item) void save(item, direction === 'undo' ? 'Undo' : 'Redo', direction);
  }
  const tabs = (
    <div className="seg">
      {(['Physical', 'Applications', 'Development', 'Planned'] as const).map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === view}
          className={v === view ? 'on' : ''}
          onClick={() => {
            if (!discard()) return;
            setView(v);
            select([]);
            search('');
            setScope('');
            close();
          }}
        >
          {v}
        </button>
      ))}
    </div>
  );
  const target = typeof panel === 'object' ? panel : undefined;
  return (
    <Shell title="Fleet map" tabs={wide ? undefined : tabs}>
      <div className={`iv ${wide ? 'iv-wide' : ''}`}>
        {wide && tabs}
        <div className="iv-bar">
          <input
            type="search"
            aria-label="Search inventory"
            placeholder="Find devices, apps, services…"
            value={term}
            onChange={(e) => search(e.target.value)}
          />
          <select aria-label="Location" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">All locations</option>
            {[...new Set([...locations, ...visible.map(pathName)])].map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
          {physical && (
            <button type="button" onClick={() => setDirectory(!directory)}>
              {directory ? 'Map' : 'List'}
            </button>
          )}
          {view === 'Planned' && (
            <>
              <button
                type="button"
                className="plan-filter"
                aria-pressed={only}
                onClick={() => {
                  setOnly(!only);
                  select([]);
                  setScope('');
                  search('');
                }}
              >
                Changes only
              </button>
              <button type="button" onClick={() => open('compare')}>
                Compare &amp; apply · {items.length}
              </button>
            </>
          )}
          <button type="button" onClick={() => open('inbox')}>
            Inbox · {unassigned(state).length}
          </button>
          <button type="button" onClick={() => open('history')}>
            History
          </button>
          <button
            type="button"
            disabled={staleHistory || busy || !undo.current.length}
            onClick={() => historyStep('undo')}
            aria-label="Undo"
            title="Undo"
          >
            ↶
          </button>
          <button
            type="button"
            disabled={staleHistory || busy || !redo.current.length}
            onClick={() => historyStep('redo')}
            aria-label="Redo"
            title="Redo"
          >
            ↷
          </button>
          <button type="button" onClick={() => enlarge(!wide)} aria-label="Toggle full screen">
            {wide ? 'Exit' : '⛶'}
          </button>
          {state.editable && (
            <select
              className="iv-add"
              aria-label="Add to map"
              value=""
              onChange={(e) => open({ type: e.target.value as Target['type'], id: '' })}
            >
              <option disabled value="">
                ＋ Add
              </option>
              <option value="device">Device</option>
              <option value="location">Location</option>
              <option value="link">Connection</option>
              <option value="app">Application</option>
            </select>
          )}
        </div>
        {selected.length > 0 && (
          <div className="iv-bar">
            {selected.length} selected{' '}
            <button type="button" onClick={() => open('bulk')}>
              Edit selection
            </button>
            <button type="button" onClick={() => select([])}>
              Clear
            </button>
          </div>
        )}
        {state.warnings.map((w) => (
          <p key={w}>{w}</p>
        ))}
        {error && (
          <div role="alert" className="iv-error">
            {error}{' '}
            <button type="button" onClick={reload}>
              Reload
            </button>
          </div>
        )}
        {[inv, hosts, services, apps].some((q) => q.isError) && (
          <p role="alert">
            Some data is unavailable.{' '}
            <button type="button" onClick={reload}>
              Retry
            </button>
          </p>
        )}
        <div className={`iv-content ${panel ? 'iv-edit' : ''}`}>
          <div className="iv-stage">
            {inv.isLoading ? (
              'Loading inventory…'
            ) : physical && !directory ? (
              <Atlas
                list={list}
                state={state}
                open={open}
                save={save}
                selected={selected}
                select={select}
                move={move}
                isolated={isolated}
                planned={view === 'Planned'}
                scope={scope}
                focus={target?.type === 'device' ? target.id : undefined}
              />
            ) : list.length ? (
              <Directory list={list} state={state} open={open} save={save} />
            ) : (
              <p>No matching devices or workloads.</p>
            )}
          </div>
          {panel && (
            <aside className="iv-aside" aria-label="Inspector">
              {target ? (
                <Inspector
                  planning={view === 'Planned'}
                  key={target.type + target.id}
                  target={target}
                  state={state}
                  list={all}
                  services={serviceList}
                  apps={appList}
                  save={save}
                  open={open}
                  close={() => {
                    if (discard()) close();
                  }}
                />
              ) : (
                <>
                  <button type="button" className="iv-close" onClick={close}>
                    Close ×
                  </button>
                  {panel === 'history' && <History state={state} save={save} reload={reload} report={report} />}
                  {panel === 'inbox' && <Inbox state={state} list={all} save={save} />}
                  {panel === 'compare' && <Comparison items={items} save={save} state={state} open={open} />}
                  {panel === 'bulk' && (
                    <form
                      className="iv-panel"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const values = new FormData(e.currentTarget);
                        const path = String(values.get('location') || '');
                        const owner = String(values.get('owner') || '').trim();
                        let next = documentOf(state);
                        for (const id of selected) {
                          const d = next.devices.find((v) => v.id === id);
                          next = deviceEdit(next, id, {
                            ...(path
                              ? view === 'Planned' && !d?.planned
                                ? { plan: { ...d?.plan, location: pathParts(path) } }
                                : { location: pathParts(path) }
                              : {}),
                            ...(owner ? { owner } : {}),
                          });
                        }
                        void save(next, `Edit ${selected.length} devices`);
                      }}
                    >
                      <h3>Edit {selected.length} devices</h3>
                      <select aria-label="Move to" name="location">
                        <option value="">Keep locations</option>
                        {locations.map((l) => (
                          <option key={l}>{l}</option>
                        ))}
                      </select>
                      {view !== 'Planned' && <input name="owner" placeholder="Assign owner" />}
                      <button className="btn primary" type="submit">
                        Save changes
                      </button>
                    </form>
                  )}
                </>
              )}
            </aside>
          )}
        </div>
      </div>
    </Shell>
  );
}
