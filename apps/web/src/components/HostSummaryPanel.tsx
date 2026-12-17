import type { Finding, HostDetail, HostSummary, ServiceSummary } from '@keepwatch/shared';
import { useNavigate } from 'react-router-dom';
import { severityTone } from '../lib/findings';
import {
  formatBytes,
  formatDuration,
  formatTimeAgo,
  hostDisplayName,
  hostGlyph,
  hostKindLabel,
  statusToTone,
} from '../lib/format';
import { historyWindow } from '../lib/historyWindow';
import { metrics, reading, usageLabel } from '../lib/hostComparison';
import { DriveBays } from './DriveBays';
import { MuteControl } from './findings/MuteControl';
import { Icon } from './Icon';
import { ModemPanel } from './ModemPanel';
import { StatusIcon } from './Ring';
import { useInbox } from './Shell';
import { Trend } from './Trend';

export function HostAgent({ host }: { host: HostDetail }) {
  const go = useNavigate();
  const a = host.agentReport;
  return (
    <div className="kw-split">
      <section className="kw-panel">
        <div className="kw-heading">
          <h2>Host agent</h2>
          {a && <StatusIcon tone={a.fresh ? 'ok' : 'warn'} />}
        </div>
        {a ? (
          <>
            <div className={`kw-note t-${a.fresh ? 'ok' : 'warn'}`}>
              <Icon name={a.fresh ? 'check' : 'alert'} />
              {a.fresh ? 'Reporting' : 'Stale report'} · {formatTimeAgo(a.receivedAt)}
            </div>
            <dl className="kw-facts">
              <div>
                <dt>Version</dt>
                <dd>{a.version}</dd>
              </div>
              <div>
                <dt>Interval</dt>
                <dd>{formatDuration(a.intervalSeconds)}</dd>
              </div>
              <div>
                <dt>Last received</dt>
                <dd>{new Date(a.receivedAt).toLocaleString()}</dd>
              </div>
              {a.skipped.length > 0 && (
                <div>
                  <dt>Skipped</dt>
                  <dd>{a.skipped.join(', ')}</dd>
                </div>
              )}
            </dl>
          </>
        ) : (
          <p>No recent agent report for this host.</p>
        )}
        <button className="btn soft" type="button" onClick={() => go('/settings')}>
          View collectors
          <Icon name="chev" size={15} />
        </button>
      </section>
      {a && (
        <section className="kw-panel">
          <h2>Last report</h2>
          <dl className="kw-facts">
            {Object.entries({
              Containers: a.containers,
              'Listening sockets': a.sockets,
              'Firewall rules': a.rules,
              Drives: a.disks,
              'Journal lines': a.journalLines,
            }).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value ?? '—'}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
    </div>
  );
}

export function HostService({ s }: { s: ServiceSummary }) {
  const go = useNavigate();
  const meta = [
    s.state !== 'running' ? s.state : null,
    s.cpuPct != null ? `${s.cpuPct}%` : null,
    s.memoryBytes != null ? formatBytes(s.memoryBytes) : null,
    s.restarts ? `${s.restarts} restarts` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button type="button" className="kw-list-row" onClick={() => go(`/services?service=${encodeURIComponent(s.id)}`)}>
      <StatusIcon tone={s.state === 'running' && s.restarts ? 'warn' : statusToTone(s.state)} />
      <span>
        <b>{s.name}</b>
        <small>{meta || s.state}</small>
      </span>
      <span className="kw-service-ports">
        {s.ports.map((p) => (
          <code key={p.port + p.protocol} title={p.protocol} className={p.public ? 'kw-pressure' : ''}>
            {p.public && <Icon name="globe" size={11} />} {p.port}
          </code>
        ))}
      </span>
      <Icon name="chev" size={14} />
    </button>
  );
}

export function HostSummaryPanel({
  host: h,
  hosts,
  findings,
  containers,
  metricsTab,
  backupsTab,
}: {
  host: HostDetail;
  hosts: HostSummary[];
  findings: Finding[];
  containers: () => void;
  metricsTab: () => void;
  backupsTab: () => void;
}) {
  const go = useNavigate();
  const inbox = useInbox();
  const guests = hosts.filter((item) => item.parentId === h.id);
  const parent = hosts.find((item) => item.id === h.parentId);
  const services = h.services ?? [];
  const charts = { CPU: h.cpu24h, RAM: h.history?.memoryPct, Disk: h.history?.diskPct };
  const history = metrics.some((m) => charts[m]?.values.length || reading(h, m) != null);
  const hostLink = (id: string) => go(`/hosts/${encodeURIComponent(id)}`);
  return (
    <div className="kw-stack">
      {h.disks?.length ? <DriveBays host={h} key={h.id} /> : null}
      {h.modem && <ModemPanel modem={h.modem} />}
      {history && (
        <div className="kw-metric-row">
          {metrics.map((key) => {
            const val = reading(h, key),
              chart = historyWindow(charts[key]);
            return (
              <button type="button" key={key} className="kw-panel kw-host-metric" onClick={metricsTab}>
                <h2>{key}</h2>
                <strong>{val == null ? '—' : `${Math.round(val)}%`}</strong>
                <small>{key === 'CPU' ? 'Current load' : usageLabel(key === 'RAM' ? h.memory : h.disk)}</small>
                {chart?.values.length ? (
                  <Trend
                    values={chart.values}
                    min={0}
                    max={100}
                    tone={key === 'CPU' ? 'ok' : key === 'RAM' ? 'sky' : 'warn'}
                    width={330}
                    height={125}
                    dot={false}
                  />
                ) : (
                  <span className="kw-no-series">No history yet</span>
                )}
                {chart && <small>{chart.label}</small>}
              </button>
            );
          })}
        </div>
      )}
      <div className="kw-split">
        <div className="kw-stack">
          {!!guests.length && (
            <section className="kw-panel">
              <div className="kw-heading">
                <h2>Guests</h2>
                <small className="kw-muted">
                  {guests.length} on {h.name}
                </small>
              </div>
              {guests.map((g) => (
                <button key={g.id} type="button" className="kw-list-row" onClick={() => hostLink(g.id)}>
                  <span className={`kw-stamp t-${statusToTone(g.status)}`}>
                    <Icon name={hostGlyph(g)} />
                  </span>
                  <span>
                    <b>{hostDisplayName(g)}</b>
                    <small>
                      {hostKindLabel(g.kind)} {g.vmid} · {g.ip || g.status}
                    </small>
                  </span>
                  {g.cpu24h && (
                    <Trend
                      tone="ok"
                      dot={false}
                      className="kw-guest-trend"
                      values={historyWindow(g.cpu24h)?.values ?? []}
                    />
                  )}
                  <StatusIcon tone={statusToTone(g.status)} />
                  <Icon name="chev" size={14} />
                </button>
              ))}
            </section>
          )}
          {!!h.pools?.length && (
            <section className="kw-panel">
              <h2>Storage pools</h2>
              <dl className="kw-facts">
                {h.pools.map((p) => (
                  <div key={p.id}>
                    <dt>
                      {p.name} · {p.type}
                    </dt>
                    <dd className="kw-inline">
                      {usageLabel(p.usage)}
                      <StatusIcon tone={statusToTone(p.status)} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {services.length || (!guests.length && !h.pools?.length && !h.modem) ? (
            <section className="kw-panel">
              <div className="kw-heading">
                <h2>Containers</h2>
                <button type="button" className="kw-text" onClick={containers}>
                  View all ({services.length}) <Icon name="chev" size={14} />
                </button>
              </div>
              {services.slice(0, 6).map((s) => (
                <HostService key={s.id} s={s} />
              ))}
              {!services.length && <span className="kw-muted">No containers reported on {h.name}.</span>}
            </section>
          ) : null}
          {!!h.backups?.length && (
            <section className="kw-panel">
              <div className="kw-heading">
                <h2>Backups</h2>
                <button className="kw-text" type="button" onClick={backupsTab}>
                  All backups <Icon name="chev" size={14} />
                </button>
              </div>
              {h.backups.map((b) => (
                <button
                  key={b.id}
                  className="kw-list-row"
                  type="button"
                  onClick={() => go(`/backups?item=${encodeURIComponent(b.id)}`)}
                >
                  <StatusIcon tone={statusToTone(b.status)} />
                  <span>
                    <b>{b.name}</b>
                    <small>{b.lastGood ? formatTimeAgo(b.lastGood) : 'No recorded copy'}</small>
                  </span>
                  <Icon name={b.cloud ? 'cloud' : 'disk'} />
                  <Icon name="chev" size={14} />
                </button>
              ))}
            </section>
          )}
        </div>
        <div className="kw-stack">
          <section className="kw-panel">
            <div className="kw-heading">
              <h2>Host facts</h2>
            </div>
            <dl className="kw-facts">
              <div>
                <dt>Address</dt>
                <dd>{h.ip ?? '—'}</dd>
              </div>
              <div>
                <dt>System</dt>
                <dd>{h.os ?? h.model ?? '—'}</dd>
              </div>
              <div>
                <dt>Uptime</dt>
                <dd>{formatDuration(h.uptimeSeconds)}</dd>
              </div>
              {h.parentId && (
                <div>
                  <dt>Parent</dt>
                  <dd>
                    {parent ? (
                      <button type="button" onClick={() => hostLink(parent.id)}>
                        {hostDisplayName(parent)}
                      </button>
                    ) : (
                      h.parentId
                    )}
                  </dd>
                </div>
              )}
              {h.snapshots && (
                <div>
                  <dt>Snapshots</dt>
                  <dd>
                    <button type="button" onClick={backupsTab}>
                      {h.snapshots.length}
                    </button>
                  </dd>
                </div>
              )}
            </dl>
            {h.reason && (
              <div className={`kw-note t-${statusToTone(h.status)}`}>
                <StatusIcon tone={statusToTone(h.status)} />
                {h.reason}
              </div>
            )}
          </section>
          {!!h.pending?.length && (
            <section className="kw-panel">
              <h2>Pending changes</h2>
              {h.pending.map((p) => (
                <p key={p.key + p.label}>{p.label}</p>
              ))}
              <button
                type="button"
                className="btn soft"
                onClick={() => go(`/actions?runbook=apply-pending&host=${encodeURIComponent(h.id)}`)}
              >
                Review changes
              </button>
            </section>
          )}
          {/* Always here, so a healthy host can be muted ahead of planned maintenance. */}
          <section className="kw-panel">
            <h2>Needs you</h2>
            {!findings.length && (
              <small className="kw-muted">{h.muted ? 'Nothing new while muted.' : 'All clear.'}</small>
            )}
            {findings.map((f) => (
              <button key={f.id} type="button" onClick={() => inbox(f)} className="kw-list-row">
                <StatusIcon tone={severityTone(f.severity)} />
                <span>
                  <b>{f.title}</b>
                </span>
                <Icon name="chev" size={15} />
              </button>
            ))}
            <MuteControl target={{ hostId: h.id }} mute={h.muted} />
          </section>
        </div>
      </div>
    </div>
  );
}
