import { useState } from 'react';
import { useActions, useApps, useFleetApps, useHosts, useServices } from '../api/queries';
import { searchFleetApps } from '../lib/appLinks';
import { appGlyph, filterApps, hostDisplayName, hostGlyph, hostKindLabel, type IconName } from '../lib/format';
import { RunbookSheet, type SheetTarget } from './actions/RunbookSheet';
import { Icon } from './Icon';
import { Sheet } from './Sheet';
import type { NavItem } from './Shell';

interface Result {
  label: string;
  detail?: string;
  icon: IconName;
  go: () => void;
}

export function QuickFind({
  pages,
  onClose,
  onGo,
}: {
  pages: NavItem[];
  onClose: () => void;
  onGo: (url: string) => void;
}) {
  const { data: hosts = [] } = useHosts();
  const { data: apps } = useApps();
  const { data: actions } = useActions();
  const { data: services = [] } = useServices();
  const { data: fleetApps } = useFleetApps();
  const [value, setValue] = useState('');
  const [target, setTarget] = useState<SheetTarget | null>(null);
  const [index, setIndex] = useState(0);
  const q = value.trim().toLowerCase();
  const matches = (...v: unknown[]) => v.join(' ').toLowerCase().includes(q);
  const names = Object.fromEntries(hosts.map((h) => [h.id, hostDisplayName(h)]));
  const groups: [string, Result[]][] = [
    [
      'Apps',
      filterApps(apps?.apps ?? [], q, names)
        .slice(0, 6)
        .map((a) => ({
          label: a.name,
          detail: a.urls[0]?.url,
          icon: appGlyph(a) ?? 'globe',
          go: () => onGo(`/apps?app=${encodeURIComponent(a.id)}`),
        })),
    ],
    [
      'App map',
      q
        ? searchFleetApps(fleetApps?.apps ?? [], q)
            .slice(0, 6)
            .map((a) => ({
              label: a.name,
              detail: [a.aliases.join(', '), a.code[0]?.copies.find((c) => c.primary)?.path]
                .filter(Boolean)
                .join(' · '),
              icon: 'code' as IconName,
              go: () => onGo(`/applications/${encodeURIComponent(a.id)}`),
            }))
        : [],
    ],
    [
      'Machines',
      hosts
        .filter((h) => matches(h.name, h.id, h.ip, h.vmid, h.model))
        .slice(0, 6)
        .map((h) => ({
          label: hostDisplayName(h),
          detail: h.ip ?? hostKindLabel(h.kind),
          icon: hostGlyph(h),
          go: () => onGo(`/hosts/${encodeURIComponent(h.id)}`),
        })),
    ],
    [
      'Services',
      q
        ? services
            .filter((s) =>
              matches(
                s.name,
                s.image,
                s.ports.map((p) => p.port),
                names[s.hostId],
              ),
            )
            .slice(0, 6)
            .map((s) => ({
              label: s.name,
              detail: [names[s.hostId], s.ports.map((p) => p.port).join(', ')].filter(Boolean).join(' · '),
              icon: 'cube',
              go: () => onGo(`/services?service=${encodeURIComponent(s.id)}`),
            }))
        : [],
    ],
    [
      'Actions',
      (actions?.runbooks ?? [])
        .filter((b) => matches(b.name, b.id))
        .slice(0, 6)
        .map((b) => ({ label: b.name, detail: b.why, icon: 'bolt', go: () => setTarget({ runbookId: b.id }) })),
    ],
    [
      'Pages',
      pages.filter((p) => matches(p.label)).map((p) => ({ label: p.label, icon: p.icon, go: () => onGo(p.path) })),
    ],
  ];
  const results = groups.flatMap(([, list]) => list);
  const current = results[index] ?? results[0];
  if (target && actions)
    return <RunbookSheet target={target} runbooks={actions.runbooks} enabled={actions.enabled} onClose={onClose} />;
  return (
    <Sheet open ariaLabel="Find anything" onClose={onClose} className="kw-finder">
      <header className="shead">
        <h2>Find anything</h2>
        <button type="button" className="xbtn" onClick={onClose} aria-label="Close">
          <Icon name="x" />
        </button>
      </header>
      <label className="kw-input">
        <Icon name="search" />
        <input
          data-initial-focus
          aria-label="Search Keepwatch"
          value={value}
          placeholder="App, host, port or action"
          onChange={(e) => {
            setValue(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              current?.go();
            }
            if (results.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault();
              const next = (index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
              setIndex(next);
              document.getElementById(`kw-match-${next}`)?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
      </label>
      <span className="sr-only" role="status">
        {current
          ? `${current.label}, ${current.detail ?? ''}, ${results.indexOf(current) + 1} of ${results.length}`
          : 'No results'}
      </span>
      {results.length === 0 && <p>No matches. Try an app name or a port number.</p>}
      {groups.map(
        ([name, matches]) =>
          matches.length > 0 && (
            <section key={name}>
              <h3>{name}</h3>
              {matches.map((m) => (
                <button
                  type="button"
                  key={results.indexOf(m)}
                  id={`kw-match-${results.indexOf(m)}`}
                  className="kw-result"
                  data-active={current === m}
                  onClick={m.go}
                >
                  <Icon name={m.icon} size={18} />
                  <span>
                    {m.label}
                    <small>{m.detail}</small>
                  </span>
                  <Icon name="chev" size={16} />
                </button>
              ))}
            </section>
          ),
      )}
    </Sheet>
  );
}
