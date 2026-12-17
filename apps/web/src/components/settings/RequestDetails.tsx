import type { Approval } from '@keepwatch/shared';
import { useEffect, useState } from 'react';
import { actionErrorText } from '../../api/actionsClient';
import { useActions, useDecideApproval } from '../../api/queries';
import { useAppContext } from '../../context/AppContext';
import { formatBytes, formatDuration } from '../../lib/format';
import { readPowerWindow } from '../../lib/powerSchedule';
import { RISK_LABEL } from '../../lib/runFlow';
import { NoUndoTag, NoUndoWarning } from '../actions/NoUndo';
import { PowerWeek } from '../actions/PowerWeek';
import { TransferReview } from '../actions/TransferReview';
import { Hoot } from '../Hoot';
import { Icon } from '../Icon';
import { Details, dateTime, Entry, Facts } from './Management';
import { displaySummary } from './metadata';

export const requestName = (a: Approval) => a.tool ?? a.plan?.runbookId ?? a.kind;
export const requester = (a: Approval) => a.requestedBy.client ?? a.requestedBy.by;

export function RequestDetails({ request: a, close }: { request: Approval; close: () => void }) {
  const [review, setReview] = useState(false);
  const { mode, dark, showToast } = useAppContext();
  const { data: actions } = useActions();
  const decision = useDecideApproval();
  const plan = a.plan;
  const pending = a.status === 'pending';
  const liveDeadline = mode === 'live' && pending ? Date.parse(a.expiresAt) : undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (liveDeadline == null || !Number.isFinite(liveDeadline)) return;
    const update = window.setTimeout(() => setNow(Date.now()), Math.max(0, liveDeadline - Date.now() + 10));
    return () => window.clearTimeout(update);
  }, [liveDeadline]);
  const expired = liveDeadline != null && (!Number.isFinite(liveDeadline) || liveDeadline <= now);
  const busy = decision.isPending;
  const reason = expired
    ? 'Request expired'
    : (plan?.blockers?.[0] ?? (plan && actions?.enabled === false ? 'Actions are off' : null));
  const decide = (choice: 'approve' | 'deny') =>
    decision.mutate(
      { id: a.id, decision: choice },
      {
        onSuccess: (result) => {
          showToast(
            result.status === 'approved' ? 'check' : 'ban',
            result.status === 'approved' ? 'Approved once' : 'Denied',
          );
          close();
        },
      },
    );
  const controls = pending ? (
    <>
      <button type="button" className="btn soft" disabled={busy || expired} onClick={() => decide('deny')}>
        <Icon name="x" size={16} />
        Deny
      </button>
      {review ? (
        <button
          type="button"
          className="btn primary"
          disabled={busy || Boolean(reason)}
          onClick={() => decide('approve')}
        >
          <Icon name="check" size={16} />
          Approve once
        </button>
      ) : (
        <button type="button" className="btn primary" disabled={busy || expired} onClick={() => setReview(true)}>
          <Icon name="arrRight" size={16} />
          {plan ? 'Review plan' : 'Review write'}
        </button>
      )}
    </>
  ) : null;
  const name = requestName(a);
  return (
    <Details
      title={review ? (plan ? 'Plan preview' : 'Review write') : 'Approval request'}
      close={close}
      footer={controls}
    >
      <Entry
        title={requester(a)}
        sub={a.requestedBy.by === 'schedule' ? 'Schedule' : 'MCP'}
        lead={<Hoot size={60} tone={dark ? 'dark' : 'light'} mood={pending ? 'asking' : 'idle'} />}
        end={<small>{expired ? 'expired' : a.status}</small>}
      />
      <div className="kw-management-note">
        <small>Requested write</small>
        <b>{name}</b>
        <span>{displaySummary(a.args) ?? plan?.hostId}</span>
        {pending && <small>One request only</small>}
      </div>
      <Facts
        rows={[
          ['Requested', dateTime(a.requestedBy.at)],
          [pending ? 'Expires' : 'Decision', pending ? dateTime(a.expiresAt) : dateTime(a.decidedAt)],
          ...(plan && (!pending || review)
            ? ([
                ['Risk', RISK_LABEL[plan.risk]],
                ['Estimated time', formatDuration(plan.estimate)],
                ['Undo', plan.snapshot ? 'Snapshot' : '—'],
              ] as [string, string][])
            : []),
        ]}
      />
      {plan && (review || !pending) && (
        <>
          <NoUndoWarning plan={plan} />
          {plan.runbookId === 'power-schedule' && <PowerWeek window={readPowerWindow(plan.params)} />}
          {plan.runbookId === 'cloud-backup' ? (
            <TransferReview plan={plan} runner={plan.hostId} receipt={!pending} />
          ) : plan.dryRun?.length ? (
            <section>
              <h3>Dry run</h3>
              {plan.dryRun.map((row) => (
                <Entry
                  key={row.label}
                  title={row.label}
                  sub={row.count?.toLocaleString()}
                  end={row.bytes != null ? formatBytes(row.bytes) : null}
                />
              ))}
            </section>
          ) : null}
          <div className="kw-step-list">
            <h3>Steps</h3>
            <ol className="rsteps">
              {plan.steps.map((step, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: step order belongs to the approved plan
                <li key={i}>
                  <i>{i + 1}</i>
                  {step.label}
                  <span className="where">{step.where}</span>
                  {step.irreversible && <NoUndoTag />}
                  {step.command && (
                    <code>{review && pending && !expired ? step.command : displaySummary(step.command)}</code>
                  )}
                </li>
              ))}
            </ol>
          </div>
        </>
      )}
      {review && !plan && (
        <p>
          Allow {requester(a)} to use <b>{name}</b> for this request only.
        </p>
      )}
      {reason && <p className="kw-management-error">{reason}</p>}
      {decision.error && (
        <p className="kw-management-error" role="alert">
          {displaySummary(actionErrorText(decision.error))}
        </p>
      )}
    </Details>
  );
}
