import type { ActionRun, ActionsView, PendingChange, Runbook } from '@keepwatch/shared';
import { type CSSProperties, useState } from 'react';
import { useApprovals, useHosts } from '../../api/queries';
import { formatTimeAgo, hostDisplayName } from '../../lib/format';
import {
  holdLabel,
  isRunActive,
  RISK_LABEL,
  RISK_TONE,
  RUN_STATUS,
  runbookIcon,
  runbooksForHost,
} from '../../lib/runFlow';
import { Hoot } from '../Hoot';
import { Icon } from '../Icon';
import { ApprovalStrip } from './Approvals';
import { RunbookSheet, type SheetTarget } from './RunbookSheet';
import { ScheduleList } from './ScheduleList';

function RunbookTile({ runbook, run, onOpen }: { runbook: Runbook; run?: ActionRun; onOpen: () => void }) {
  const off = Boolean(runbook.unavailable);
  return (
    <button
      type="button"
      className={`tile rbt${off ? ' unav' : ' hover'}`}
      onClick={off ? undefined : onOpen}
      aria-disabled={off}
      title={runbook.unavailable}
    >
      <span className="rbtop">
        <span className={`rbi${off ? ' off' : ''}`}>
          <Icon name={runbookIcon(runbook.icon)} size={20} />
        </span>
        {run && isRunActive(run) ? (
          <span className="rbrun">
            <i style={{ '--p': `${Math.round(run.progress * 100)}%` } as CSSProperties} />
            {Math.round(run.progress * 100)}%
          </span>
        ) : (
          !off && (
            <small>
              {runbook.targets.length} {runbook.targets.length === 1 ? 'host' : 'hosts'}
            </small>
          )
        )}
      </span>
      <b>{runbook.name}</b>
      <small className="rbwhy">{runbook.unavailable ?? runbook.why}</small>
      {!off && (
        <span className={`chip t-${RISK_TONE[runbook.risk]}`}>
          {RISK_LABEL[runbook.risk]}
          {runbook.snapshot ? ' · Snapshot' : ''}
        </span>
      )}
    </button>
  );
}

function PendingCard({
  pending,
  book,
  off,
  onApply,
}: {
  pending: PendingChange[];
  book?: Runbook;
  off: boolean;
  onApply: (hostId: string) => void;
}) {
  const { data: hosts = [] } = useHosts();
  if (pending.length === 0) return null;
  const byHost = new Map<string, PendingChange[]>();
  for (const p of pending) byHost.set(p.hostId, [...(byHost.get(p.hostId) ?? []), p]);
  return (
    <section className="tile kw-pending">
      <div className="kw-act-heading">
        <h3>Pending hardware</h3>
        <span className="kw-cover-gap">Stop / start</span>
      </div>
      <div className="kw-pending-grid">
        {[...byHost].map(([hostId, changes]) => {
          const host = hosts.find((h) => h.id === hostId);
          const disabled = off
            ? 'Actions are off'
            : (book?.unavailable ?? (!book?.targets.includes(hostId) ? 'Unavailable' : undefined));
          return (
            <button
              type="button"
              key={hostId}
              title={disabled}
              onClick={() => onApply(hostId)}
              disabled={Boolean(disabled)}
            >
              <b>{hostDisplayName(host, hostId)}</b>
              <small>{changes.map((c) => c.label).join(' · ')}</small>
              <span>
                {disabled ?? 'Apply'}
                {!disabled && <Icon name="chev" size={14} />}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function RunHistory({
  runs,
  runbooks,
  onOpen,
  onHistory,
}: {
  runs: ActionRun[];
  runbooks: Runbook[];
  onHistory?: () => void;
  onOpen: (r: ActionRun) => void;
}) {
  const { data: hosts = [] } = useHosts();
  if (runs.length === 0) {
    return (
      <div className="tile kwempty">
        <Hoot mood="sleepy" size={56} />
        <b>No runs yet</b>
      </div>
    );
  }
  return (
    <div className="tile hist">
      <div className="kw-act-heading">
        <h3>Run history</h3>
        {onHistory && (
          <button type="button" className="kw-text" onClick={onHistory}>
            All runs
            <Icon name="chev" size={15} />
          </button>
        )}
      </div>
      {(onHistory ? runs.slice(0, 6) : runs).map((r) => {
        const st = RUN_STATUS[r.status];
        const rb = runbooks.find((x) => x.id === r.runbookId);
        return (
          <button type="button" className="hrow2" key={r.id} disabled={!rb} onClick={() => onOpen(r)}>
            <span className={`hres t-${st.tone}`}>
              <Icon name={st.icon} size={13} />
            </span>
            <span className="hn">
              <b>{rb?.name ?? r.runbookId}</b>
              <small>
                {hostDisplayName(
                  hosts.find((h) => h.id === r.hostId),
                  r.hostId,
                )}{' '}
                · {r.requestedBy === 'assistant' ? (r.client ?? 'assistant') : r.requestedBy}
              </small>
            </span>
            <span className="hr">
              <small>{formatTimeAgo(r.finishedAt ?? r.startedAt ?? r.createdAt)}</small>
              <span className={`chip${r.status === 'done' ? '' : ` t-${st.tone}`}`}>
                {holdLabel(r) ?? (r.status === 'done' && r.result ? r.result : st.label)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** "Actions are off" hint with the config line that turns them on. */
function ActionsOff() {
  return (
    <div className="tile acoff">
      <Hoot mood="sleepy" size={48} />
      <span className="hn">
        <b>Actions are off</b>
        <small>
          Set <code>actions.enabled: true</code>
        </small>
      </span>
    </div>
  );
}

/**
 * The Actions page body, also used (with `hostId`) as host detail's Actions tab: approvals strip, pending changes,
 * runbook tiles, run history, and the runbook sheet.
 */
export function ActionsBoard({
  view,
  hostId,
  tab = 'runbooks',
  initialTarget,
  onDismissTarget,
  onHistory,
}: {
  view: ActionsView;
  hostId?: string;
  tab?: 'runbooks' | 'schedules' | 'history';
  initialTarget?: SheetTarget;
  onDismissTarget?: () => void;
  onHistory?: () => void;
}) {
  const [target, setTarget] = useState<SheetTarget | null>(initialTarget ?? null);
  const { data: approvals } = useApprovals();
  const runbooks = hostId ? runbooksForHost(view.runbooks, hostId) : view.runbooks;
  const pending = hostId ? view.pending.filter((p) => p.hostId === hostId) : view.pending;
  const runs = hostId ? view.runs.filter((r) => r.hostId === hostId) : view.runs;
  const tiles = runbooks.filter((r) => r.id !== 'apply-pending' || pending.length === 0);
  const activeFor = (id: Runbook['id']) => runs.find((r) => r.runbookId === id && isRunActive(r));
  const apply = runbooks.find((r) => r.id === 'apply-pending');
  const power = runbooks.find((r) => r.id === 'power-schedule' && !r.unavailable && r.targets.length);
  const dashboard = tab === 'runbooks';
  const close = () => {
    setTarget(null);
    onDismissTarget?.();
  };
  return (
    <div className={`kw-actions${dashboard && !hostId ? ' kw-action-grid' : ''}`}>
      {dashboard && (
        <section className="kw-action-col">
          {!view.enabled && <ActionsOff />}
          <PendingCard
            pending={pending}
            book={apply}
            off={!view.enabled}
            onApply={(id) => setTarget({ runbookId: 'apply-pending', hostId: id })}
          />
          <div className="kw-act-heading">
            <h3>Runbooks</h3>
            <span className="kw-cover-muted">{tiles.length}</span>
          </div>
          {tiles.length === 0 ? (
            <div className="tile kwempty">
              <Hoot mood="idle" size={56} />
              <b>Nothing fits here</b>
            </div>
          ) : (
            <div className="rbgrid">
              {tiles.map((r) => (
                <RunbookTile
                  key={r.id}
                  runbook={r}
                  run={activeFor(r.id)}
                  onOpen={() => setTarget({ runbookId: r.id, hostId })}
                />
              ))}
            </div>
          )}
        </section>
      )}
      <section className="kw-action-col">
        {!dashboard && !view.enabled && <ActionsOff />}
        {dashboard && !hostId && <ApprovalStrip approvals={approvals} />}
        {tab !== 'history' && (
          <ScheduleList
            schedules={view.schedules}
            hostId={hostId}
            showEmpty={tab === 'schedules'}
            onNew={power && view.enabled ? () => setTarget({ runbookId: power.id, hostId }) : undefined}
          />
        )}
        <RunHistory
          runs={runs}
          runbooks={view.runbooks}
          onHistory={tab === 'history' ? undefined : onHistory}
          onOpen={(r) =>
            setTarget({
              runbookId: r.runbookId,
              hostId: r.hostId,
              runId: r.id,
              summary: !r.steps.length && !isRunActive(r) && !r.rollback?.available ? r : undefined,
            })
          }
        />
      </section>
      <RunbookSheet target={target} runbooks={view.runbooks} enabled={view.enabled} onClose={close} />
    </div>
  );
}
