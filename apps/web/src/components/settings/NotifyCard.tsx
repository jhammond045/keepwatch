import type { NotifyChannelKind, NotifyResult, NotifyView } from '@keepwatch/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchJson, isBrowserDemo, withFallback } from '../../api/client';
import { formatTimeAgo } from '../../lib/format';
import { Icon } from '../Icon';
import { PageState } from '../PageState';
import { StatusIcon } from '../Ring';
import { Count, Entry, Facts, Panel, Stamp } from './Management';
import { displaySummary, quietWindow, severityLabel, targetLabel } from './metadata';

const KEY = ['notify'] as const;
const LABEL: Record<NotifyChannelKind, string> = {
  ntfy: 'ntfy',
  discord: 'Discord',
  webhook: 'Webhook',
  pushover: 'Pushover',
};
const demoView: NotifyView = {
  enabled: true,
  minSeverity: 'warn',
  approvals: true,
  resolved: false,
  quietHours: '22:00-07:00',
  channels: [{ kind: 'ntfy', host: 'ntfy.example.test' }, { kind: 'discord' }],
};

const notifyApi = {
  view: () =>
    withFallback(
      () => fetchJson<NotifyView>('/api/notify'),
      () => demoView,
    ),
  test: (): Promise<NotifyResult> =>
    isBrowserDemo()
      ? Promise.resolve({
          at: new Date().toISOString(),
          test: true,
          ok: true,
          channels: demoView.channels.map((channel) => ({ ...channel, ok: true })),
        })
      : fetchJson<NotifyResult>('/api/notify/test', { method: 'POST' }),
};

export function useNotifyView() {
  return useQuery({ queryKey: KEY, queryFn: notifyApi.view, staleTime: 30_000 });
}

export function NotifyCard({ configure }: { configure: () => void }) {
  const client = useQueryClient();
  const { data: view, isLoading } = useNotifyView();
  const test = useMutation({
    mutationFn: notifyApi.test,
    onSuccess: (last) => client.setQueryData<NotifyView>(KEY, (old) => (old ? { ...old, last } : old)),
  });
  if (!view) return <PageState loading={isLoading} label="notification settings" />;
  const last = view.last;
  const window = quietWindow(view.quietHours);
  return (
    <div className="kw-management-grid">
      <Panel title="Channels" action={<Count>{view.enabled ? 'On' : 'Off'}</Count>}>
        {!view.channels.length && <p className="kw-muted">No channels in keepwatch.yaml.</p>}
        {view.channels.map((channel, index) => {
          const result = last?.channels[index];
          const match = result?.kind === channel.kind && result.host === channel.host ? result : undefined;
          return (
            <Entry
              // biome-ignore lint/suspicious/noArrayIndexKey: two endpoints can share a public host and kind
              key={index}
              title={LABEL[channel.kind]}
              lead={<Stamp icon={channel.kind === 'discord' ? 'mail' : channel.kind === 'webhook' ? 'plug' : 'bell'} />}
              sub={targetLabel(channel.host)}
              end={
                match && (
                  <span className="kw-inline">
                    <StatusIcon tone={match.ok ? 'ok' : 'crit'} size={12} />
                    {match.ok ? 'Sent' : (displaySummary(match.error) ?? 'Failed')}
                  </span>
                )
              }
            />
          );
        })}
        <div className="kw-management-buttons">
          <button
            type="button"
            className="btn primary"
            disabled={test.isPending || !view.channels.length}
            onClick={() => test.mutate()}
          >
            <Icon name="bell" size={16} />
            {test.isPending ? 'Sending…' : 'Send test'}
          </button>
          <small role="status">
            {test.isPending
              ? ''
              : test.isError
                ? 'Could not send the test.'
                : last
                  ? [
                      last.ok ? (last.test ? 'Test sent' : 'Last sent') : 'Delivery failed',
                      formatTimeAgo(last.at),
                    ].join(' · ')
                  : ''}
          </small>
        </div>
      </Panel>
      <Panel title="Delivery rules">
        <Facts
          rows={[
            ['Severity', severityLabel[view.minSeverity]],
            ['Approvals', view.approvals ? 'On' : 'Off'],
            ['Resolved', view.resolved ? 'On' : 'Off'],
            ['Quiet hours', window ? `${window.off} – ${window.on}` : (view.quietHours ?? 'Off')],
          ]}
        />
        {window && (
          <>
            <div className="kw-schedule-track" aria-hidden="true">
              {window.periods.map(([start, end]) => (
                <i key={start} style={{ left: `${start / 14.4}%`, width: `${(end - start) / 14.4}%` }} />
              ))}
            </div>
            <div className="kw-time-range">
              <small>Off · {window.off}</small>
              <small>On · {window.on}</small>
            </div>
            <small>Lab time · Critical alerts still go through.</small>
          </>
        )}
        <button type="button" className="kw-text" onClick={configure}>
          Configuration
          <Icon name="chev" size={15} />
        </button>
      </Panel>
    </div>
  );
}
