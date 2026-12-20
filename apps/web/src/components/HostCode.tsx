import { type FleetAppView, type HostInventory, type HostLocation, type HostUnit, unitRef } from '@keepwatch/shared';
import { useState } from 'react';
import { useFleetApps, useHostInventory } from '../api/queries';
import { rootsLine } from '../lib/code';
import { formatTimeAgo, type Tone } from '../lib/format';
import { AppChips, UserBadge, useMembership } from './apps/AppBits';
import { UnversionedList } from './apps/Unversioned';
import { Icon } from './Icon';
import { StatusIcon } from './Ring';
import '../styles/code.css';

const unitTone = (unit: HostUnit): Tone =>
  unit.state === 'failed' ? 'crit' : unit.state === 'active' ? 'ok' : unit.enabled === 'enabled' ? 'warn' : 'off';

export function LocationRow({ location }: { location: HostLocation }) {
  const name = location.path.split('/').pop() || location.path;
  return (
    <div className="kw-list-row kw-code-row">
      <Icon name={location.git ? 'code' : 'folder'} size={16} />
      <span>
        <b>
          {name}
          {location.dirty && <i className="kw-dirty" title="Uncommitted changes" />}
        </b>
        <small>
          <code>{location.path}</code>
        </small>
      </span>
      <small className="kw-muted">
        {[
          location.branch,
          location.lastCommit && formatTimeAgo(location.lastCommit),
          location.remote,
          location.marker && `marker ${location.marker}`,
        ]
          .filter(Boolean)
          .join(' · ')}
      </small>
    </div>
  );
}

function UnitRow({ unit, apps }: { unit: HostUnit; apps?: FleetAppView[] }) {
  return (
    <div className="kw-list-row kw-code-row">
      <StatusIcon tone={unitTone(unit)} />
      <span>
        <b>
          {unit.name} <UserBadge scope={unit.scope} user={unit.user} />
        </b>
        <small>{[unit.sub ?? unit.state, unit.enabled, unit.triggers].filter(Boolean).join(' · ')}</small>
        <AppChips apps={apps} />
      </span>
      {(unit.workingDirectory || unit.exec) && (
        <small className="kw-muted">
          <code>{unit.workingDirectory ?? unit.exec}</code>
        </small>
      )}
    </div>
  );
}

/** Code locations and systemd units from the host's agent inventory (`inventory:` in the agent config). */
export function HostCode({ hostId }: { hostId: string }) {
  const { data, isLoading } = useHostInventory(hostId);
  if (isLoading) return <section className="kw-panel">Loading…</section>;
  if (!data)
    return (
      <section className="kw-panel">
        <h2>Code and units</h2>
        <p>
          This host's agent sends no inventory. Turn it on with <code>inventory:</code> in the agent config, and set{' '}
          <code>locations.roots</code> to where code lives on this host.
        </p>
      </section>
    );
  return <HostCodeView inventory={data} />;
}

export function HostCodeView({ inventory }: { inventory: HostInventory }) {
  const member = useMembership();
  const { data: fleet } = useFleetApps();
  const [orphans, setOrphans] = useState(false);
  const [unversioned, setUnversioned] = useState(false);
  const notInGit = fleet?.unversioned.items.filter((i) => i.hostId === inventory.hostId).length ?? 0;
  const appsOf = (unit: HostUnit) => member.units.get(`${inventory.hostId}|${unitRef(unit)}`);
  const here = member.hosts.get(inventory.hostId);
  const units = (inventory.units ?? []).filter((unit) => !orphans || !appsOf(unit));
  const locations = inventory.locations ?? [];
  return (
    <>
      {here && (
        <section className="kw-panel kw-host-apps">
          <h2>Apps here</h2>
          <AppChips apps={here} />
        </section>
      )}
      <div className="kw-split kw-host-code">
        <section className="kw-panel">
          <div className="kw-heading">
            <h2>Code</h2>
            <small className="kw-muted">
              {locations.length} · scanned {formatTimeAgo(inventory.at)}
            </small>
            <button
              type="button"
              className="kw-text"
              aria-pressed={unversioned}
              onClick={() => setUnversioned(!unversioned)}
              title="Projects not in git or without a remote"
            >
              {unversioned ? 'All code' : `Not in git${notInGit ? ` (${notInGit})` : ''}`}
            </button>
          </div>
          {unversioned && fleet && <UnversionedList state={fleet.unversioned} hostId={inventory.hostId} />}
          {inventory.roots && (
            <p className="kw-muted">
              Roots:{' '}
              {inventory.roots.map((root) => (
                <code key={root}>{root}</code>
              ))}
              {inventory.truncated && ' · stopped at a limit'}
            </p>
          )}
          {inventory.suggestedRoots?.length ? (
            <div className="kw-note t-sky kw-roots-hint">
              <Icon name="spark" />
              <span>
                T3 Code has projects here outside these roots. Add to this host's agent config:
                <code className="kw-roots-line">{rootsLine(inventory.roots ?? [], inventory.suggestedRoots)}</code>
              </span>
            </div>
          ) : null}
          {locations.length ? (
            locations.map((location) => <LocationRow key={location.path} location={location} />)
          ) : (
            <p>No repos or marked folders under the scan roots.</p>
          )}
        </section>
        <section className="kw-panel">
          <div className="kw-heading">
            <h2>Units</h2>
            <small className="kw-muted">{units.length}</small>
            <button
              type="button"
              className="kw-text"
              aria-pressed={orphans}
              onClick={() => setOrphans(!orphans)}
              title="Units no app claims"
            >
              {orphans ? 'All units' : 'Not in any app'}
            </button>
          </div>
          {units.length ? (
            units.map((unit) => <UnitRow key={unitRef(unit)} unit={unit} apps={appsOf(unit)} />)
          ) : (
            <p>None.</p>
          )}
          {inventory.skipped?.map((skip) => (
            <p key={skip.source + skip.reason} className="kw-muted">
              {skip.source}: {skip.reason}
            </p>
          ))}
        </section>
      </div>
    </>
  );
}
