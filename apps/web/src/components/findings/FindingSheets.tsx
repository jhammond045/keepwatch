import type { Drift, Finding, Mute, MutedFinding, RunbookId } from '@keepwatch/shared';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useActions, useMutes } from '../../api/queries';
import { findingGlyph, findingNextStep, groupBySeverity, SEVERITY_LABEL, severityTone } from '../../lib/findings';
import { formatTimeAgo, type IconName } from '../../lib/format';
import { RunbookSheet, type SheetTarget } from '../actions/RunbookSheet';
import { Drifts } from '../Drifts';
import { Icon } from '../Icon';
import { Sheet } from '../Sheet';
import { Trend } from '../Trend';
import { MuteControl } from './MuteControl';

type HostName = (hostId: string) => string;

const SOURCE: Record<Finding['source'], [IconName, string]> = {
  assistant: ['spark', 'Assistant'],
  probe: ['radar', 'Outside probe'],
  rule: ['shield', 'Rule'],
};

function sinceDate(iso: string | undefined): string | null {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return null;
  return new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** One "Needs you" row: glyph, title (2 lines max), then source + host chip on one meta line. */
export function NeedRow({ finding, hostName, onOpen }: { finding: Finding; hostName: HostName; onOpen: () => void }) {
  const [srcGlyph, srcLabel] = SOURCE[finding.source];
  return (
    <button
      type="button"
      className={`need t-${severityTone(finding.severity)} hover`}
      onClick={onOpen}
      data-kw-look={finding.severity === 'crit' ? 9 : 2}
    >
      <span className="ng">
        <Icon name={findingGlyph(finding)} size={18} />
      </span>
      <span className="nt">
        <b>{finding.title}</b>
        <span className="nmeta">
          <span className={`src s-${finding.source}`} title={srcLabel}>
            <Icon name={srcGlyph} size={12} />
          </span>
          {finding.hostId && <span className="chip">{hostName(finding.hostId)}</span>}
        </span>
      </span>
    </button>
  );
}

/** What a mute covers: a host by name, a finding by title, or by id once it has cleared. */
function muteTarget(mute: Mute, muted: MutedFinding[], hostName: HostName) {
  if (mute.hostId) return hostName(mute.hostId);
  const finding = muted.find(({ muteId }) => muteId === mute.id);
  return finding?.title ?? `${mute.findingId} (cleared)`;
}

/** Every finding, grouped crit, warn, info. Picking one opens its finding sheet. */
export function AllFindingsSheet({
  open,
  findings,
  hostName,
  onClose,
  onPick,
  children,
  drifts,
  muted = [],
  mutes = [],
}: {
  drifts: Drift[];
  /** Findings a mute hides, listed last so nothing is hidden for good. */
  muted?: MutedFinding[];
  /** Every mute in force, shown even when its finding has cleared, so each one can be ended. */
  mutes?: Mute[];
  children?: React.ReactNode;
  open: boolean;
  findings: Finding[];
  hostName: HostName;
  onClose: () => void;
  onPick: (finding: Finding) => void;
}) {
  return (
    <Sheet open={open} onClose={onClose} ariaLabel="Needs you" className="fit allfind">
      <header className="shead">
        <h2>Needs you</h2>
        <button type="button" className="xbtn" onClick={onClose} aria-label="Close">
          <Icon name="x" size={16} />
        </button>
      </header>
      {children}
      {!!findings.length && <h3>Findings</h3>}
      {groupBySeverity(findings).map((group) => (
        <section key={group.severity} className="fgroup">
          <h3 className={`sec t-${severityTone(group.severity)}`}>
            <i className="dot" />
            {SEVERITY_LABEL[group.severity]}
            <span className="count">{group.findings.length}</span>
          </h3>
          <div className="needs">
            {group.findings.map((f) => (
              <NeedRow key={f.id} finding={f} hostName={hostName} onOpen={() => onPick(f)} />
            ))}
          </div>
        </section>
      ))}
      {!!drifts.length && (
        <>
          <h3>Drifting</h3>
          <Drifts items={drifts} hostName={hostName} />
        </>
      )}
      {!!(muted.length || mutes.length) && (
        <section className="fgroup">
          <h3 className="sec">
            Muted
            <span className="count">{mutes.length}</span>
          </h3>
          {!!muted.length && (
            <div className="needs kw-muted-needs">
              {muted.map((f) => (
                <NeedRow key={f.id} finding={f} hostName={hostName} onOpen={() => onPick(f)} />
              ))}
            </div>
          )}
          {!!mutes.length && (
            <ul className="kw-mute-list">
              {mutes.map((mute) => (
                <li key={mute.id}>
                  <b>{muteTarget(mute, muted, hostName)}</b>
                  <MuteControl
                    target={mute.hostId ? { hostId: mute.hostId } : { findingId: mute.findingId }}
                    mute={mute}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </Sheet>
  );
}

/** Finding detail: when, host, evidence, and one next step. Runbook steps open the runbook sheet. */
export function FindingSheet({
  finding,
  drift,
  hostName,
  onClose,
}: {
  finding: Finding | null;
  drift?: Drift;
  hostName: HostName;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const { data: actions } = useActions();
  const { data: mutes } = useMutes();
  const [runbook, setRunbook] = useState<SheetTarget | null>(null);

  const canRun = (id: RunbookId, hostId: string) =>
    Boolean(
      actions?.enabled && actions.runbooks.some((r) => r.id === id && !r.unavailable && r.targets.includes(hostId)),
    );
  const step = finding ? findingNextStep(finding, hostName, canRun) : null;
  const tone = finding ? severityTone(finding.severity) : 'warn';
  const since = sinceDate(finding?.since);
  const muteId = finding && 'muteId' in finding && typeof finding.muteId === 'string' ? finding.muteId : undefined;
  const mute = muteId ? mutes?.mutes.find(({ id }) => id === muteId) : undefined;

  const go = () => {
    if (!step) return;
    onClose();
    if (step.kind === 'runbook') setRunbook({ runbookId: step.runbookId, hostId: step.hostId });
    else navigate(step.to);
  };

  return (
    <>
      <Sheet
        open={Boolean(finding)}
        onClose={onClose}
        ariaLabel={finding?.title ?? 'Finding details'}
        className="aisheet fit"
      >
        {finding && (
          <>
            <header className="shead">
              <span className={`sg ${finding.source === 'assistant' ? 'ai' : `t-${tone}`}`}>
                <Icon name={finding.source === 'assistant' ? 'spark' : findingGlyph(finding)} size={22} />
              </span>
              <div>
                <h2>{finding.source === 'assistant' ? 'Assistant' : 'Finding'}</h2>
                <small className={`sev t-${tone}`}>
                  <i className="dot" />
                  {SEVERITY_LABEL[finding.severity]}
                </small>
              </div>
              <button type="button" className="xbtn" onClick={onClose} aria-label="Close">
                <Icon name="x" size={16} />
              </button>
            </header>

            <h3 className="ftitle">{finding.title}</h3>

            {drift && (
              <div className="fchart">
                <div className="fhead">
                  <span className="sl">
                    <Icon name="up" size={14} />
                    {drift.label}
                  </span>
                  <span className={`fnow t-${tone}`}>
                    {Number(drift.now.toFixed(2))}
                    {drift.unit}
                  </span>
                </div>
                <Trend
                  values={drift.series.values}
                  width={396}
                  height={140}
                  tone={finding.severity === 'crit' ? 'crit' : 'warn'}
                  base={drift.series.values[0] ?? null}
                  min={0}
                />
                <div className="ticks">
                  <span>{Math.round((drift.series.values.length * drift.series.stepSeconds) / 86400)} d</span>
                  <span>today</span>
                </div>
              </div>
            )}

            <dl className="ffacts">
              {finding.since && (
                <div>
                  <dt>When</dt>
                  <dd>
                    <b>{formatTimeAgo(finding.since)}</b>
                    {since && <small>since {since}</small>}
                  </dd>
                </div>
              )}
              {finding.hostId && (
                <div>
                  <dt>Host</dt>
                  <dd>
                    <button
                      type="button"
                      className="chip hostchip"
                      onClick={() => {
                        onClose();
                        if (finding.hostId) navigate(`/hosts/${encodeURIComponent(finding.hostId)}`);
                      }}
                    >
                      {hostName(finding.hostId)}
                      <Icon name="chev" size={12} />
                    </button>
                  </dd>
                </div>
              )}
              {finding.basedOn.length > 0 && (
                <div>
                  <dt>Evidence</dt>
                  <dd>
                    <ul className="fevid">
                      {finding.basedOn.map((ev) => (
                        <li key={ev}>{ev}</li>
                      ))}
                    </ul>
                  </dd>
                </div>
              )}
            </dl>

            <MuteControl key={finding.id} target={{ findingId: finding.id }} mute={mute} onDone={onClose} />

            <div className="sact">
              {step && (
                <button type="button" className="btn primary" onClick={go}>
                  <Icon name={step.kind === 'runbook' ? 'bolt' : 'ext'} size={16} />
                  {step.label}
                </button>
              )}
              <button type="button" className="btn ghost" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        )}
      </Sheet>
      {actions && (
        <RunbookSheet
          target={runbook}
          runbooks={actions.runbooks}
          enabled={actions.enabled}
          onClose={() => setRunbook(null)}
        />
      )}
    </>
  );
}
