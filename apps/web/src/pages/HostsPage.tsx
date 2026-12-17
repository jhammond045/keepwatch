import type { HostSummary } from '@keepwatch/shared';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useHosts } from '../api/queries';
import { Icon } from '../components/Icon';
import { StatusIcon } from '../components/Ring';
import { Shell } from '../components/Shell';
import { Trend } from '../components/Trend';
import { formatDuration, hostDisplayName, hostGlyph, hostKindLabel, statusToTone } from '../lib/format';
import { historyWindow } from '../lib/historyWindow';
import {
  compareGroups,
  type HostOrder,
  type Metric,
  metrics,
  online,
  reading,
  usageLabel,
} from '../lib/hostComparison';

function Sample({ h, metric }: { h: HostSummary; metric: Metric }) {
  const value = reading(h, metric);
  const history = historyWindow(metric === 'CPU' ? h.cpu24h : metric === 'RAM' ? h.memory30d : h.disk30d);
  const tone = metric === 'CPU' ? 'ok' : metric === 'RAM' ? 'sky' : 'warn';
  const span = history?.label ?? 'No history';
  return (
    <span className="kw-sample" title={`${metric} · ${span}`}>
      <small className="kw-muted">{metric}</small>
      {history?.values?.length ? (
        <Trend min={0} max={100} values={history.values} tone={tone} width={145} height={34} dot={false} />
      ) : (
        <span />
      )}
      <b className={metric === 'Disk' && value != null && value >= 85 ? 'kw-pressure' : ''}>
        {value == null ? '—' : `${Math.round(value)}%`}
      </b>
    </span>
  );
}

function HostRow({ h }: { h: HostSummary }) {
  const go = useNavigate();
  const meta = [hostKindLabel(h.kind), h.vmid].filter((v) => v != null).join(' ');
  return (
    <button type="button" className="kw-comparison-row" onClick={() => go(`/hosts/${encodeURIComponent(h.id)}`)}>
      <span className="kw-inline">
        <span className={`kw-stamp t-${statusToTone(h.status)}`}>
          <Icon name={hostGlyph(h)} size={18} />
        </span>
        <span>
          <b>{hostDisplayName(h)}</b>
          <small className="kw-muted">
            {meta} ·{' '}
            {online(h)
              ? h.uptimeSeconds != null
                ? formatDuration(h.uptimeSeconds)
                : 'Online'
              : h.status === 'down'
                ? 'Offline'
                : 'Unknown'}
            {h.muted && ' · Muted'}
          </small>
        </span>
      </span>
      {metrics.map((metric) => (
        <Sample key={metric} h={h} metric={metric} />
      ))}
      <span>
        <b>{h.ip ?? '—'}</b>
        {h.pendingCount ? (
          <small className="kw-muted kw-pressure">Changes pending</small>
        ) : (
          <small className="kw-muted">
            {h.serviceCount != null ? `${h.serviceCount} container${h.serviceCount === 1 ? '' : 's'}` : h.reason}
          </small>
        )}
      </span>
      <StatusIcon tone={statusToTone(h.status)} />
    </button>
  );
}

export function HostsPage() {
  const { data: hosts = [], isLoading, isError } = useHosts();
  const [cards, setCards] = useState(false);
  const [order, setOrder] = useState<HostOrder>('By host');
  const up = hosts.filter(online).length;
  const nodes = hosts.filter((h) => h.kind === 'hypervisor');
  const base = nodes.length === 1 ? nodes[0] : undefined;
  const cpu = base && reading(base, 'CPU');
  const stats = [
    ['Online', `${up} / ${hosts.length}`],
    ['Guests', hosts.filter((h) => h.kind === 'vm' || h.kind === 'lxc').length],
    ...(base
      ? [
          [`${base.name} CPU`, cpu == null ? '—' : `${Math.round(cpu)}%`],
          [`${base.name} RAM`, online(base) ? usageLabel(base.memory) : '—'],
        ]
      : [
          ['Hypervisors', nodes.length],
          ['Storage', hosts.filter((h) => h.kind === 'nas').length],
        ]),
  ];
  const sorts: HostOrder[] = ['By host', ...metrics];
  return (
    <Shell
      title="Hosts"
      tabs={
        <div className="kw-meta">
          <small className="kw-muted">Home lab · {up} online</small>
          <div className="kw-mode">
            {['Cards', 'Comparison'].map((v, i) => (
              <button key={v} type="button" aria-pressed={cards === (i === 0)} onClick={() => setCards(i === 0)}>
                {v}
              </button>
            ))}
          </div>
        </div>
      }
    >
      {!hosts.length ? (
        <div className="tile empty">
          {isLoading ? 'Loading hosts…' : isError ? 'Could not load hosts.' : 'Waiting for the first host report.'}
        </div>
      ) : (
        <div className="kw-stack">
          <div className="kw-panel kw-host-stats">
            {stats.map(([label, value]) => (
              <div key={label}>
                <b>{value}</b>
                <span className="kw-muted">{label}</span>
              </div>
            ))}
            <div className="kw-mode">
              {sorts.map((key) => (
                <button type="button" key={key} aria-pressed={order === key} onClick={() => setOrder(key)}>
                  {key}
                  {key !== 'By host' && <Icon name="arrDown" size={13} />}
                </button>
              ))}
            </div>
          </div>
          {compareGroups(hosts, order).map((group) => (
            <section key={group.name} className={`kw-panel kw-compare${cards ? ' kw-host-cards' : ''}`}>
              <div className="kw-comparison-row kw-compare-head">
                <h2>{group.name}</h2>
                <span>CPU · up to 24 h</span>
                <span>RAM · up to 30 d</span>
                <span>Disk · up to 30 d</span>
                <span>Address</span>
              </div>
              {group.rows.map((h) => (
                <HostRow key={h.id} h={h} />
              ))}
            </section>
          ))}
        </div>
      )}
    </Shell>
  );
}
