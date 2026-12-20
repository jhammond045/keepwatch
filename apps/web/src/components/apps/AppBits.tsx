import type { AppCodeView, AppComponentView, AppEndpointView, FleetAppView } from '@keepwatch/shared';
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useFleetApps } from '../../api/queries';
import { membership } from '../../lib/appLinks';
import type { Tone } from '../../lib/format';

/** Which apps each service, host and unit belongs to, for chips on other pages. */
export function useMembership() {
  const { data } = useFleetApps();
  return useMemo(() => membership(data?.apps ?? []), [data]);
}

/** Links to the apps something belongs to. */
export function AppChips({ apps, label = 'App' }: { apps: FleetAppView[] | undefined; label?: string }) {
  if (!apps?.length) return null;
  return (
    <span className="kw-app-chips">
      {apps.map((app) => (
        <Link
          key={app.id}
          className="kw-chip kw-app-chip"
          to={`/applications/${encodeURIComponent(app.id)}`}
          title={`${label}: ${app.name}`}
        >
          {app.name}
        </Link>
      ))}
    </span>
  );
}

/** Plain text chips for places links can't nest (inside a row button). */
export function AppTags({ apps }: { apps: FleetAppView[] | undefined }) {
  if (!apps?.length) return null;
  return (
    <span className="kw-app-chips">
      {apps.map((app) => (
        <span key={app.id} className="kw-chip kw-app-chip">
          {app.name}
        </span>
      ))}
    </span>
  );
}

/** `user: dev` beside a user unit; `user` alone when the agent didn't say whose. Nothing for a system unit. */
export function UserBadge({ scope, user }: { scope?: 'system' | 'user'; user?: string }) {
  if (scope !== 'user') return null;
  return (
    <span className="kw-chip kw-user-chip" title="A user unit">
      {user ? `user: ${user}` : 'user'}
    </span>
  );
}

const networkLabel = { public: 'Public', tailnet: 'Tailnet', lan: 'LAN' } as const;
export function NetworkBadge({ network }: { network: AppEndpointView['network'] }) {
  return <span className={`kw-chip kw-net kw-net-${network}`}>{networkLabel[network]}</span>;
}

export function componentTone(c: AppComponentView): Tone {
  switch (c.state) {
    case 'active':
    case 'running':
    case 'present':
      return 'ok';
    case 'failed':
    case 'missing':
    case 'exited':
      return 'crit';
    case 'partial':
    case 'activating':
    case 'restarting':
      return 'warn';
    default:
      return 'off';
  }
}

const stateLabel: Record<AppCodeView['state'], string | undefined> = {
  ok: undefined,
  moved: 'Moved',
  copies: 'Copies',
  missing: 'Missing',
  unknown: 'Not seen',
};
export function CodeStateBadge({ state }: { state: AppCodeView['state'] }) {
  const text = stateLabel[state];
  return text ? <span className={`kw-chip kw-code-state kw-code-${state}`}>{text}</span> : null;
}

export const kindLabel: Record<AppComponentView['kind'], string> = {
  unit: 'Unit',
  container: 'Container',
  compose: 'Compose',
  deploy: 'Deploy folder',
  data: 'Data folder',
};
