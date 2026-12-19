import { demoLab } from '@keepwatch/fixtures';
import type { FleetAppView, ServiceSummary } from '@keepwatch/shared';
import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useActions, useHosts, useNetwork, useServices } from '../api/queries';
import { RunbookSheet } from '../components/actions/RunbookSheet';
import { AppChips, AppTags, useMembership } from '../components/apps/AppBits';
import { Hoot } from '../components/Hoot';
import { Icon } from '../components/Icon';
import { PagedList } from '../components/PagedList';
import { PageState } from '../components/PageState';
import { StatusIcon } from '../components/Ring';
import { Sheet } from '../components/Sheet';
import { Shell } from '../components/Shell';
import { useAppContext } from '../context/AppContext';
import { formatBytes, formatDuration, hostDisplayName } from '../lib/format';
import { type ServiceRow, serviceRows } from '../lib/networkBindings';

const filters = ['All', 'Running', 'Stopped', 'Paused', 'Restarting', 'Unknown'] as const;
type ServiceFilter = (typeof filters)[number];

function serviceTone(service: ServiceSummary) {
  if (service.state !== 'running') return service.state === 'restarting' ? 'warn' : 'off';
  return service.restarts && service.restarts > 0 ? 'warn' : 'ok';
}

function cpu(service: ServiceSummary) {
  return service.cpuPct != null ? `${Number(service.cpuPct.toFixed(1))}%` : undefined;
}

function memory(service: ServiceSummary) {
  if (service.memoryBytes == null) return undefined;
  return service.memoryBytes >= 1024 ** 2 && service.memoryBytes < 10 * 1024 ** 3
    ? `${Math.round(service.memoryBytes / 1024 ** 2)} MB`
    : formatBytes(service.memoryBytes);
}

function ServiceDetail({ row, onClose }: { row: ServiceRow; onClose: () => void }) {
  const { service, host, bindings } = row;
  const apps = useMembership().services.get(service.id);
  const navigate = useNavigate();
  const { mode, demoSet } = useAppContext();
  const { data: actions } = useActions();
  const [restarting, setRestarting] = useState(false);
  const restart = actions?.runbooks.find(
    (r) => r.id === 'restart-container' && !r.unavailable && r.targets.includes(service.hostId),
  );
  const hostUrl = `/hosts/${encodeURIComponent(service.hostId)}`;
  const started = service.startedAt && Date.parse(service.startedAt);
  const uptime =
    mode === 'demo' && service.source === 'demo'
      ? demoLab[demoSet].containers.find((c) => c.id === service.id)?.uptime
      : typeof started === 'number' && Number.isFinite(started) && service.state === 'running'
        ? formatDuration((Date.now() - started) / 1000)
        : undefined;
  const fields = [
    ['State', service.state],
    ['Uptime', uptime],
    ['Restarts', service.restarts?.toLocaleString()],
    ['CPU', cpu(service)],
    ['Memory', memory(service)],
    ['Source', service.source],
  ];
  if (restarting && actions && restart)
    return (
      <RunbookSheet
        target={{ runbookId: restart.id, hostId: service.hostId, params: { container: service.name }, autoPlan: true }}
        runbooks={actions.runbooks}
        enabled={actions.enabled}
        onClose={() => setRestarting(false)}
      />
    );
  return (
    <Sheet open className="svc-detail" ariaLabel={service.name} onClose={onClose}>
      <div className="kw-heading">
        <h2>{service.name}</h2>
        <button type="button" className="xbtn" aria-label="Close" onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <button type="button" className="svc-row" onClick={() => navigate(hostUrl)}>
        <span className="svc-icon">
          <Icon name="cube" size={19} />
        </span>
        <span className="svc-name">
          <b>{hostDisplayName(host, service.hostId)}</b>
          <small>{service.image}</small>
        </span>
        <StatusIcon tone={serviceTone(service)} />
      </button>
      {apps && (
        <p className="kw-muted">
          Part of <AppChips apps={apps} />
        </p>
      )}
      <dl>
        {fields.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value ?? '—'}</dd>
          </div>
        ))}
      </dl>
      <section>
        <h3>Bindings</h3>
        {!bindings.length && <small>No host bindings reported</small>}
        {bindings.map((binding) => {
          const key = `${binding.port}/${binding.protocol}`;
          const source = binding.forward;
          const info = source
            ? `Forwarded${source.externalPort !== binding.port ? ` from ${source.externalPort}` : ''} · inspect probe`
            : binding.public
              ? 'Forwarded · view exposure'
              : 'Host binding';
          const body = (
            <>
              <span className="svc-icon">
                <Icon name="plug" size={18} />
              </span>
              <span className="svc-name">
                <b>{key}</b>
                <small>{info}</small>
              </span>
            </>
          );
          if (!binding.public)
            return (
              <div className="svc-row" key={key}>
                {body}
              </div>
            );
          return (
            <button
              type="button"
              key={key}
              className="svc-row"
              onClick={() =>
                navigate(`/network?tab=exposure${source ? `&forward=${encodeURIComponent(source.id)}` : ''}`)
              }
            >
              {body}
              <Icon name="chev" size={14} />
            </button>
          );
        })}
      </section>
      <div className="sact">
        <button
          className="btn soft"
          type="button"
          onClick={() => navigate(`/logs?host=${encodeURIComponent(service.hostId)}`)}
        >
          <Icon name="logs" size={16} />
          Host logs
        </button>
        {restart ? (
          <button className="btn primary" type="button" onClick={() => setRestarting(true)} title="Review restart plan">
            <Icon name="refresh" size={16} />
            Restart
          </button>
        ) : (
          <button className="btn primary" type="button" onClick={() => navigate(`${hostUrl}?tab=containers`)}>
            Host containers
          </button>
        )}
      </div>
    </Sheet>
  );
}

function ServiceItem({ row, apps, onOpen }: { row: ServiceRow; apps?: FleetAppView[]; onOpen: () => void }) {
  const { service, bindings } = row;
  const metrics = [service.state !== 'running' ? service.state : undefined, cpu(service), memory(service)].filter(
    Boolean,
  );
  return (
    <button type="button" className="svc-row" onClick={onOpen}>
      <StatusIcon tone={serviceTone(service)} />
      <span className="svc-name">
        <b>{service.name}</b>
        <small>{metrics.join(' · ') || service.state}</small>
        <AppTags apps={apps} />
      </span>
      <span className="svc-ports">
        {!bindings.length && <small>—</small>}
        {bindings.slice(0, 2).map((p) => (
          <span
            key={`${p.port}/${p.protocol}`}
            className={`svc-chip${p.public ? ' svc-public' : ''}`}
            title={`${p.port}/${p.protocol}${p.public ? ' · forwarded' : ''}`}
          >
            {p.public && <Icon name="door" size={13} />}
            {p.port}
          </span>
        ))}
        {bindings.length > 2 && <span className="svc-chip">+{bindings.length - 2}</span>}
      </span>
      <Icon name="chev" size={14} />
    </button>
  );
}

export function ServicesPage() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const hostId = params.get('host') ?? '';
  const serviceId = params.get('service');
  const [filter, setFilter] = useState<ServiceFilter>('All');
  const [search, setSearch] = useState('');
  const [orphans, setOrphans] = useState(params.get('apps') === 'none');
  const member = useMembership();
  const { data: services, isLoading } = useServices();
  const { data: hosts = [] } = useHosts();
  const { data: network } = useNetwork();
  const rows = useMemo(
    () => serviceRows(services ?? [], hosts, network?.status === 'ready' ? network.data.forwards : []),
    [services, hosts, network],
  );
  const selected = rows.find((r) => r.service.id === serviceId);
  const update = (key: 'host' | 'service', value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const options = new Map(rows.map((r) => [r.service.hostId, hostDisplayName(r.host, r.service.hostId)]));
  if (hostId && !options.has(hostId))
    options.set(
      hostId,
      hostDisplayName(
        hosts.find((h) => h.id === hostId),
        hostId,
      ),
    );
  const scope = hostId ? rows.filter((r) => r.service.hostId === hostId) : rows;
  const running = scope.filter((r) => r.service.state === 'running').length;
  const bindings = scope.flatMap((r) => r.bindings);
  const stats = [
    ['Running', running],
    ['Stopped', scope.filter((row) => row.service.state === 'exited').length],
    ['Bindings', bindings.length],
    ['Forwarded', bindings.filter((p) => p.public).length],
  ] as const;
  const term = search.trim().toLowerCase();
  const results = scope.filter(({ service: s, host, bindings }) => {
    if (filter !== 'All' && s.state !== (filter === 'Stopped' ? 'exited' : filter.toLowerCase())) return false;
    if (orphans && member.services.has(s.id)) return false;
    return (
      !term ||
      [
        s.name,
        s.image,
        s.hostId,
        hostDisplayName(host, s.hostId),
        host?.ip,
        ...bindings.flatMap((p) => [`${p.port}/${p.protocol}`, p.forward?.externalPort]),
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    );
  });
  const grouped = new Map<string, ServiceRow[]>();
  for (const row of results) {
    const id = row.service.hostId;
    const list = grouped.get(id) ?? [];
    list.push(row);
    grouped.set(id, list);
  }
  const reset = () => {
    setSearch('');
    setFilter('All');
    setOrphans(false);
    setParams({}, { replace: true });
  };
  return (
    <Shell title="Services">
      {!services ? (
        <PageState loading={isLoading} label="services" />
      ) : (
        <div className="svc-page">
          <div className="svc-stats">
            {stats.map(([label, value]) => (
              <div key={label} className="kw-panel">
                <small>{label}</small>
                <b>{value.toLocaleString()}</b>
              </div>
            ))}
          </div>
          <div className="svc-tools">
            <nav className="seg" aria-label="Filter services">
              {filters
                .filter(
                  (label) =>
                    label === filter ||
                    ['All', 'Running', 'Stopped'].includes(label) ||
                    scope.some((r) => r.service.state === label.toLowerCase()),
                )
                .map((label) => (
                  <button
                    key={label}
                    className={filter === label ? 'on' : ''}
                    type="button"
                    aria-pressed={filter === label}
                    onClick={() => setFilter(label)}
                  >
                    {label}
                  </button>
                ))}
            </nav>
            <button
              type="button"
              className="kw-utility"
              aria-pressed={orphans}
              data-on={orphans}
              onClick={() => setOrphans(!orphans)}
              title="Services no app on the Fleet map claims"
            >
              Not in any app
            </button>
            <small role="status">
              {results.length} {results.length === 1 ? 'service' : 'services'}
            </small>
            <div className="kw-input">
              <Icon name="search" size={17} />
              <input
                aria-label="Search services"
                placeholder="Service, host, image or port"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <select
              className="kw-utility"
              aria-label="Filter by host"
              value={hostId}
              onChange={(e) => update('host', e.target.value)}
            >
              <option value="">All hosts</option>
              {[...options].map(([id, name]) => (
                <option value={id} key={id}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          {serviceId && !selected && (
            <div className="kw-panel kw-meta">
              <b>Service no longer listed</b>
              <button type="button" className="kw-text" onClick={() => update('service', '')}>
                Dismiss
              </button>
            </div>
          )}
          {grouped.size === 0 ? (
            <div className="tile empty">
              <Hoot mood="curious" size={56} />
              <b>{services.length ? 'No matching services' : 'No services reported'}</b>
              {(term || filter !== 'All' || hostId || orphans) && (
                <button type="button" className="btn soft" onClick={reset}>
                  Reset filters
                </button>
              )}
            </div>
          ) : (
            <div className="svc-grid">
              {[...grouped].map(([id, list]) => (
                <section className="kw-panel" key={id}>
                  <div className="kw-heading">
                    <h3>{options.get(id)}</h3>
                    {list[0]?.host?.status === 'down' && <span className="svc-chip svc-down">Down</span>}
                    <button
                      className="kw-text"
                      type="button"
                      onClick={() => nav(`/hosts/${encodeURIComponent(id)}?tab=containers`)}
                    >
                      Host
                      <Icon name="chev" size={14} />
                    </button>
                  </div>
                  <PagedList
                    items={list}
                    key={JSON.stringify([term, filter, hostId, orphans])}
                    label={`services on ${options.get(id)}`}
                    size={grouped.size === 1 ? 12 : 7}
                  >
                    {(page) => (
                      <div className="svc-items">
                        {page.map((row) => (
                          <ServiceItem
                            row={row}
                            apps={member.services.get(row.service.id)}
                            key={row.service.id}
                            onOpen={() => update('service', row.service.id)}
                          />
                        ))}
                      </div>
                    )}
                  </PagedList>
                </section>
              ))}
            </div>
          )}
          {selected && <ServiceDetail row={selected} key={selected.service.id} onClose={() => update('service', '')} />}
        </div>
      )}
    </Shell>
  );
}
