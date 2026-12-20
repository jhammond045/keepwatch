import type { HostInventory, HostLocation, HostUnit } from '@keepwatch/shared';
import { useHostInventory } from '../api/queries';
import { rootsLine } from '../lib/code';
import { formatTimeAgo, type Tone } from '../lib/format';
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

function UnitRow({ unit }: { unit: HostUnit }) {
  return (
    <div className="kw-list-row kw-code-row">
      <StatusIcon tone={unitTone(unit)} />
      <span>
        <b>{unit.name}</b>
        <small>
          {[unit.scope === 'user' ? 'user' : undefined, unit.sub ?? unit.state, unit.enabled, unit.triggers]
            .filter(Boolean)
            .join(' · ')}
        </small>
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
  const units = inventory.units ?? [];
  const locations = inventory.locations ?? [];
  return (
    <div className="kw-split kw-host-code">
      <section className="kw-panel">
        <div className="kw-heading">
          <h2>Code</h2>
          <small className="kw-muted">
            {locations.length} · scanned {formatTimeAgo(inventory.at)}
          </small>
        </div>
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
        </div>
        {units.length ? units.map((unit) => <UnitRow key={`${unit.scope}:${unit.name}`} unit={unit} />) : <p>None.</p>}
        {inventory.skipped?.map((skip) => (
          <p key={skip.source + skip.reason} className="kw-muted">
            {skip.source}: {skip.reason}
          </p>
        ))}
      </section>
    </div>
  );
}
