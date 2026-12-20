import type { InventoryState } from '@keepwatch/shared';
import { useState } from 'react';
import type { Machine } from '../../lib/fleet';
import { deviceEdit, documentOf, mergeDevices, randomId, type Save, unassigned } from '../../lib/inventory';

/** Unclaimed discoveries: claim one for a device, add it as a new device, or ignore it. Also merges two devices. */
export function Inbox({ state, list, save }: { state: InventoryState; list: Machine[]; save: Save }) {
  const [src, setSrc] = useState(''),
    [dst, setDst] = useState('');
  const options = list.map((d) => (
    <option value={d.id} key={d.id}>
      {d.label}
    </option>
  ));
  const pending = unassigned(state, list);
  return (
    <div className="iv-panel">
      <h3>Discoveries · {pending.length}</h3>
      <p>Match interfaces to equipment. A name match is a suggestion only.</p>
      {pending.map((o) => {
        const guess = list.find((d) =>
          [o.wyze?.name, o.name].some(
            (name) => name && [d.label, d.id, d.live?.name].some((n) => n?.toLowerCase() === name.toLowerCase()),
          ),
        );
        return (
          <form
            key={o.id}
            onSubmit={(e) => {
              e.preventDefault();
              const id = String(new FormData(e.currentTarget).get('device'));
              const d = state.devices.find((v) => v.id === id);
              void save(deviceEdit(state, id, { sources: [...(d?.sources ?? []), o.id] }), 'Associate interface');
            }}
          >
            <b>{o.name || o.model || o.id}</b>
            <small>{[o.source, o.ip, o.mac, o.medium, o.model].filter(Boolean).join(' · ')}</small>
            {o.wyze && (
              <small>
                {['Wyze', o.wyze.name, o.wyze.model, o.wyze.status, ...(o.wyze.groups ?? [])]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            )}
            <small>Last seen {new Date(o.seen).toLocaleString()}</small>
            <select required name="device" aria-label="Associate with" defaultValue={guess?.id ?? ''}>
              <option value="">Choose a device…</option>
              {options}
            </select>
            <div>
              <button className="btn primary" type="submit">
                Associate
              </button>
              <button
                className="btn"
                type="button"
                onClick={() =>
                  void save(
                    deviceEdit(state, randomId(), { kind: o.kind ?? 'device', sources: [o.id] }),
                    'Add discovered device',
                  )
                }
              >
                Create
              </button>
              <button
                className="btn"
                type="button"
                onClick={() =>
                  void save({ ...documentOf(state), ignored: [...(state.ignored ?? []), o.id] }, 'Ignore interface')
                }
              >
                Ignore
              </button>
            </div>
          </form>
        );
      })}
      {state.ignored?.length ? (
        <button
          type="button"
          className="btn"
          onClick={() => void save({ ...documentOf(state), ignored: [] }, 'Restore ignored interfaces')}
        >
          Restore ignored ({state.ignored.length})
        </button>
      ) : null}
      <h3>Merge devices</h3>
      <p>Keep the destination’s properties. Transfer the first device’s sources, links and applications.</p>
      <select aria-label="Merge device" value={src} onChange={(e) => setSrc(e.target.value)}>
        <option value="">Merge…</option>
        {options}
      </select>
      <select aria-label="Keep device" value={dst} onChange={(e) => setDst(e.target.value)}>
        <option value="">Into…</option>
        {options}
      </select>
      <button
        type="button"
        className="btn"
        disabled={!src || !dst || src === dst}
        onClick={() => {
          if (confirm('Merge these device identities?')) void save(mergeDevices(state, src, dst), 'Merge devices');
        }}
      >
        Merge
      </button>
      {state.devices
        .filter((d) => d.sources?.length)
        .map((d) => (
          <details key={d.id}>
            <summary>
              {list.find((m) => m.id === d.id)?.label ?? d.id} · {d.sources?.length} sources
            </summary>
            {d.sources?.map((id) => (
              <div key={id}>
                {id}{' '}
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void save(deviceEdit(state, d.id, { sources: d.sources?.filter((s) => s !== id) }), 'Detach source')
                  }
                >
                  Detach
                </button>
              </div>
            ))}
          </details>
        ))}
    </div>
  );
}
