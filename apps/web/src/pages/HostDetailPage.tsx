import type { HostDetail } from '@keepwatch/shared';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useActions, useFindings, useHostDetail, useHosts, useLogs, useNetwork } from '../api/queries';
import { ActionsBoard } from '../components/actions/ActionsBoard';
import { useCloudBackup } from '../components/actions/CloudBackup';
import { BackupRow } from '../components/BackupRow';
import { Hoot } from '../components/Hoot';
import { HostCode } from '../components/HostCode';
import { HostMetrics } from '../components/HostMetrics';
import { HostAgent, HostService, HostSummaryPanel } from '../components/HostSummaryPanel';
import { Icon } from '../components/Icon';
import { LogList } from '../components/logs/LogList';
import { NetworkMap } from '../components/network/NetworkMap';
import { PagedList } from '../components/PagedList';
import { StatusIcon } from '../components/Ring';
import { Shell } from '../components/Shell';
import { useAppContext } from '../context/AppContext';
import { formatBytes, formatDuration, hostDisplayName, hostGlyph, hostKindLabel, statusToTone } from '../lib/format';
import { nodeDisplayName, nodeGlyph } from '../lib/network';

type HostTab =
  | 'overview'
  | 'actions'
  | 'containers'
  | 'code'
  | 'metrics'
  | 'logs'
  | 'backups'
  | 'connections'
  | 'agent';
const tabs: [HostTab, string][] = [
  ['overview', 'Summary'],
  ['metrics', 'Metrics'],
  ['containers', 'Containers'],
  ['code', 'Code'],
  ['logs', 'Logs'],
  ['backups', 'Backups'],
  ['connections', 'Connections'],
  ['actions', 'Actions'],
  ['agent', 'Agent'],
];

export function HostDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = tabs.find(([id]) => id === searchParams.get('tab'))?.[0] ?? 'overview';
  const { data: host, isLoading, isError } = useHostDetail(id);
  const { data: allHosts = [] } = useHosts();
  const { data: actionsView } = useActions();
  const cloud = useCloudBackup();
  const { data: allFindings = [] } = useFindings();

  const { mode } = useAppContext();
  const { data: networkRes } = useNetwork({ enabled: activeTab === 'connections' });
  const { data: logsRes } = useLogs(
    { host: mode === 'demo' && id === 'router' ? 'gateway' : id, limit: 200 },
    { enabled: Boolean(id) && activeTab === 'logs' },
  );

  const networkData = activeTab === 'connections' && networkRes?.status === 'ready' ? networkRes.data : null;
  const { data: pveDetail } = useHostDetail(networkData?.nodes.find((n) => n.kind === 'hypervisor')?.hostId);
  const { data: nasDetail } = useHostDetail(networkData?.nodes.find((n) => n.kind === 'nas')?.hostId);
  const hostLogs = logsRes?.status === 'ready' ? logsRes.data : null;

  const setTab = (next: HostTab) => {
    setSearchParams(next === 'overview' ? {} : { tab: next }, { replace: true });
  };

  if (isLoading) {
    return (
      <Shell title="Host">
        <div className="tile empty">
          <Hoot mood="thinking" size={56} />
          <b>Loading host…</b>
        </div>
      </Shell>
    );
  }

  if (isError || !host) {
    return (
      <Shell title="Host">
        <div className="tile empty">
          <Hoot mood="curious" size={64} />
          <b>Host not found</b>
          <button type="button" className="btn soft sm" onClick={() => navigate('/hosts')}>
            <Icon name="chevL" size={16} />
            All hosts
          </button>
        </div>
      </Shell>
    );
  }

  const tone = statusToTone(host.status);
  const isDown = host.status === 'down';
  const hostServices = host.services ?? [];
  const hostBackups = host.backups ?? [];
  const hostFindings = allFindings.filter((f) => f.hostId === host.id);
  const tabsNode = (
    <>
      <div className="kw-meta kw-host-label">
        <div className="kw-inline">
          <span className={`kw-stamp t-${tone}`}>
            <Icon name={hostGlyph(host)} size={19} />
          </span>
          <div>
            <b>
              {hostKindLabel(host.kind)} {host.vmid}
            </b>
            <small className="kw-muted">
              {[
                host.ip,
                isDown
                  ? 'Offline'
                  : host.status === 'unknown'
                    ? 'Unknown'
                    : host.uptimeSeconds != null
                      ? formatDuration(host.uptimeSeconds)
                      : 'Online',
                host.muted && 'Muted',
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
          </div>
          <StatusIcon tone={tone} />
        </div>
        <button type="button" className="kw-text" onClick={() => navigate('/hosts')}>
          <Icon name="chevL" size={14} />
          Hosts
        </button>
      </div>
      <nav className="seg" aria-label="Host tabs">
        {tabs.map(([tab, label]) => (
          <button
            type="button"
            key={tab}
            aria-current={activeTab === tab ? 'page' : undefined}
            className={activeTab === tab ? 'on' : ''}
            onClick={(e) => {
              setTab(tab);
              e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }}
          >
            {label}
          </button>
        ))}
      </nav>
    </>
  );

  const renderContainersTab = () => (
    <section className="kw-panel">
      <div className="kw-heading">
        <h2>Containers on {host.name}</h2>
        <button
          className="kw-text"
          type="button"
          onClick={() => navigate(`/services?host=${encodeURIComponent(host.id)}`)}
        >
          Services
          <Icon name="chev" size={15} />
        </button>
      </div>
      {hostServices.length ? (
        <PagedList
          key={host.id}
          items={hostServices}
          label="containers"
          size={12}
          search={{
            placeholder: 'Container, image, state or port',
            text: (s) => [s.name, s.image, s.state, ...s.ports.map((p) => `${p.port}/${p.protocol}`)].join(' '),
          }}
        >
          {(page) => page.map((s) => <HostService key={s.id} s={s} />)}
        </PagedList>
      ) : (
        'No containers reported.'
      )}
    </section>
  );

  const renderBackupsTab = () => {
    if (hostBackups.length === 0 && (!host.snapshots || host.snapshots.length === 0)) {
      return (
        <div className="tile empty">
          <Icon name="cloud" size={30} />
          <b>No backups for this host</b>
        </div>
      );
    }
    return (
      <div className="kw-stack kw-backups">
        {!!host.snapshots?.length && (
          <section className="kw-panel">
            <h2>Snapshots</h2>
            {host.snapshots.map((s) => (
              <div className="kw-list-row" key={s.name + s.time}>
                <span className="kw-stamp">
                  <Icon name="disk" />
                </span>
                <span>
                  <b>{s.name}</b>
                  <small>{s.description}</small>
                </span>
                <time className="kw-muted">
                  {Number.isFinite(Date.parse(s.time)) ? new Date(s.time).toLocaleString() : s.time}
                </time>
              </div>
            ))}
          </section>
        )}
        {!!hostBackups.length && (
          <section className="kw-panel kw-coverage-list">
            <div className="kw-heading">
              <h2>Items</h2>
              <small className="kw-muted">14 nights · Cloud</small>
            </div>
            {hostBackups.map((item) => (
              <BackupRow
                key={item.id}
                item={item}
                cloud={cloud}
                open={(b) => navigate(`/backups?item=${encodeURIComponent(b.id)}`)}
              />
            ))}
          </section>
        )}
        {cloud.sheet}
      </div>
    );
  };

  const renderLogsTab = () => {
    if (!hostLogs) {
      return (
        <div className="tile empty">
          <Hoot mood="sleepy" size={64} tone="light" />
          <b>Collecting logs</b>
        </div>
      );
    }
    if (hostLogs.lines.length === 0) {
      return (
        <div className="tile empty">
          <Icon name="logs" size={30} />
          <b>No logs from this host</b>
        </div>
      );
    }
    return <LogList lines={hostLogs.lines} hideHostChip />;
  };

  const renderConnectionsTab = (h: HostDetail) => {
    if (!networkData) {
      return (
        <div className="tile empty">
          <Hoot mood="sleepy" size={64} tone="light" />
          <b>Collecting connections</b>
        </div>
      );
    }
    const nodeMap = new Map(networkData.nodes.map((n) => [n.id, n]));
    const isRouter = h.kind === 'router' || h.id === 'router';

    const linkRows = isRouter
      ? networkData.forwards.map((f) => {
          const targetNode = f.targetHostId ? nodeMap.get(f.targetHostId) : undefined;
          const t = statusToTone(f.risk);
          return (
            <button
              key={f.id}
              type="button"
              className={`crow t-${t} hover`}
              onClick={() => navigate(`/network?tab=exposure&forward=${f.id}`)}
            >
              <span className="cdir in">
                <Icon name="arrDown" size={14} />
              </span>
              <span className="peer">
                <Icon name={targetNode ? nodeGlyph(targetNode) : 'server'} size={15} />
                {targetNode ? nodeDisplayName(targetNode) : (f.targetHostId ?? f.targetIp ?? '')}
              </span>
              <code>{f.externalPort}</code>
              <span className="cv">
                <Icon name={f.risk === 'ok' ? 'lock' : 'unlock'} size={14} />
              </span>
            </button>
          );
        })
      : networkData.edges
          .filter((e) => e.from === h.id || e.to === h.id)
          .map((e) => {
            const out = e.from === h.id;
            const peerId = out ? e.to : e.from;
            const peerNode = nodeMap.get(peerId);
            const blk = !e.allowed;
            const firstPort = e.ports.split(',')[0]?.trim() ?? e.ports;
            return (
              <div key={e.id} className={`crow${blk ? ' blk' : ''}${e.down ? ' cut' : ''}`}>
                <span className={`cdir ${out ? 'out' : 'in'}`}>
                  <Icon name={out ? 'arrUp' : 'arrDown'} size={14} />
                </span>
                <span className="peer">
                  <Icon name={peerNode ? nodeGlyph(peerNode) : 'globe'} size={15} />
                  {peerNode ? nodeDisplayName(peerNode) : peerId}
                </span>
                <code>{firstPort}</code>
                <span className="cv">
                  {blk ? (
                    <>
                      <Icon name="ban" size={14} />
                      {e.attempts24h ?? ''}
                    </>
                  ) : e.down ? (
                    <Icon name="x" size={14} />
                  ) : e.bytes24h != null ? (
                    formatBytes(e.bytes24h, 0)
                  ) : (
                    '—'
                  )}
                </span>
              </div>
            );
          });

    return (
      <div className="conn">
        <div className="cmap-wrap">
          <NetworkMap
            network={networkData}
            hosts={allHosts}
            pveDetail={pveDetail}
            nasDetail={nasDetail}
            focusNodeId={h.id}
            compact
          />
        </div>
        <div className="tile clist">
          <span className="sl">
            <Icon name="route" size={14} />
            {linkRows.length} links
          </span>
          {linkRows.length > 0 ? linkRows : <div className="allgood">No links</div>}
          <button
            type="button"
            className="btn soft sm"
            onClick={() => navigate(`/network?host=${encodeURIComponent(h.id)}`)}
          >
            <Icon name="route" size={16} />
            Open map
          </button>
        </div>
      </div>
    );
  };

  return (
    <Shell title={hostDisplayName(host)} tabs={tabsNode}>
      {activeTab === 'overview' && (
        <HostSummaryPanel
          host={host}
          hosts={allHosts}
          findings={hostFindings}
          metricsTab={() => setTab('metrics')}
          containers={() => setTab('containers')}
          backupsTab={() => setTab('backups')}
        />
      )}
      {activeTab === 'agent' && <HostAgent host={host} />}
      {activeTab === 'code' && <HostCode hostId={host.id} />}
      {activeTab === 'actions' &&
        (actionsView ? (
          <ActionsBoard view={actionsView} hostId={host.id} />
        ) : (
          <div className="tile empty">
            <Hoot mood="thinking" size={56} />
          </div>
        ))}
      {activeTab === 'containers' && renderContainersTab()}
      {activeTab === 'metrics' && <HostMetrics host={host} />}
      {activeTab === 'logs' && renderLogsTab()}
      {activeTab === 'backups' && renderBackupsTab()}
      {activeTab === 'connections' && renderConnectionsTab(host)}
    </Shell>
  );
}
