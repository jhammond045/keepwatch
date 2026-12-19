import type { InventoryState, ServiceSummary } from '@keepwatch/shared';
import { type Machine, pathName } from '../../lib/fleet';
import type { Save } from '../../lib/inventory';
import { assignService } from '../../lib/inventory';
import { Icon } from '../Icon';
import type { Target } from './Inspector';

function Row({ s, state }: { s: ServiceSummary; state: InventoryState }) {
  return (
    <fieldset
      aria-label={s.name}
      draggable
      onDragStart={(e) => e.dataTransfer.setData('application/keepwatch-service', s.id)}
      className="fm-row"
    >
      <span title={s.name}>{state.serviceNames?.[s.id] ?? s.name}</span>
      <small data-health={s.state}>{s.state}</small>
    </fieldset>
  );
}
export function Directory({
  list,
  open,
  save,
  state,
}: {
  list: Machine[];
  open: (t: Target) => void;
  save: Save;
  state: InventoryState;
}) {
  return (
    <div className="fm-directory">
      {Array.from(new Set(list.map(pathName))).map((room) => (
        <section key={room}>
          <h3>
            <Icon name="folder" size={16} />
            {room}
          </h3>
          <div className="fm-grid">
            {list
              .filter((d) => pathName(d) === room)
              .map((d) => (
                <article key={d.id}>
                  <button type="button" className="fm-head" onClick={() => open({ type: 'device', id: d.id })}>
                    <i>
                      <Icon name="server" />
                    </i>
                    <strong>{d.label}</strong>
                    <small>{d.live?.status}</small>
                    <Icon name="chev" size={14} />
                  </button>
                  {d.note && <p>{d.note}</p>}
                  {d.jobs.map((j) => (
                    <div key={j.id} className="fm-row">
                      {j.name}
                      <small>{j.state}</small>
                    </div>
                  ))}
                  {d.groups.map((g) => (
                    <details
                      key={g.id}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        const id = e.dataTransfer.getData('application/keepwatch-service');
                        const s = [...d.loose, ...d.groups.flatMap((a) => a.members)].find((s) => s.id === id);
                        if (s) void save(assignService(state, d, s, g.id), `Move service to ${g.name}`);
                      }}
                    >
                      <summary>
                        <span>{g.name}</span>
                        <small>
                          {g.moved
                            ? `From ${g.host}`
                            : g.planned
                              ? 'Planned'
                              : g.members.length
                                ? g.members.filter((s) => s.state === 'running').length +
                                  '/' +
                                  g.members.length +
                                  ' running'
                                : g.check?.status || 'Configured'}
                        </small>
                      </summary>
                      {g.note && <p>{g.note}</p>}
                      {!g.moved && g.members.map((s) => <Row state={state} key={s.id} s={s} />)}
                      {g.services
                        .filter((name) => g.moved || !g.members.some((s) => s.name === name))
                        .map((n) => (
                          <div className="fm-row" key={n}>
                            {n}
                            <small>{g.moved ? 'Planned' : 'Unobserved'}</small>
                          </div>
                        ))}
                      {g.dependsOn.map((id) => (
                        <button key={id} type="button" className="fm-wire" onClick={() => open({ type: 'app', id })}>
                          Requires {state.applications.find((a) => a.id === id)?.name || id}
                        </button>
                      ))}
                      <button type="button" className="fm-link" onClick={() => open({ type: 'app', id: g.id })}>
                        Inspect application →
                      </button>
                    </details>
                  ))}
                  {d.loose.length > 0 && (
                    <details>
                      <summary>
                        Other services <small>{d.loose.length}</small>
                      </summary>
                      {d.loose.map((s) => (
                        <Row state={state} key={s.id} s={s} />
                      ))}
                    </details>
                  )}
                </article>
              ))}
          </div>
        </section>
      ))}
    </div>
  );
}
