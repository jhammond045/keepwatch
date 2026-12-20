import type { InventoryState } from '@keepwatch/shared';
import { useRef, useState } from 'react';
import { impact, type Machine, pathName } from '../../lib/fleet';
import type { Save } from '../../lib/inventory';
import { applyPlan, keyOf } from '../../lib/plans';
import type { Target } from './Inspector';

export function changes(current: Machine[], planned: Machine[], state: InventoryState) {
  const items: { target: Target; name: string; rows: string[]; affected: string[] }[] = [];
  const label = (id?: string) => planned.find((m) => m.id === id)?.label || id || 'None';
  for (const d of planned) {
    const before = current.find((m) => m.id === d.id);
    const rows: string[] = [];
    if (!before) rows.push(`New device · ${pathName(d)}`);
    else if (pathName(d) !== pathName(before)) rows.push(`${pathName(before)} → ${pathName(d)}`);
    if (before && (before.via !== d.via || before.medium !== d.medium))
      rows.push(
        `${[before?.medium, before && label(before.via)].filter(Boolean).join(' · ')} → ${[d.medium, label(d.via)].filter(Boolean).join(' · ')}`,
      );
    if (!before && d.via) rows.push([d.medium, label(d.via)].filter(Boolean).join(' · '));
    if (before && before.label !== d.label) rows.push(`${before.label} → ${d.label}`);
    if (before?.note !== d.note) rows.push([before?.note, d.note].filter(Boolean).join(' → '));
    if (!rows.length && d.plan) rows.push('Use planned overrides');
    if (rows.length) items.push({ target: { type: 'device', id: d.id }, name: d.label, rows, affected: [] });
    for (const g of d.groups)
      if (g.planned || g.moved) {
        items.push({
          target: { type: 'app', id: g.id },
          name: g.name,
          rows: [g.planned ? `New on ${d.label}` : `${label(g.host)} → ${d.label}`],
          affected: impact(planned, g.id).map((a) => a.name),
        });
      }
  }
  for (const l of state.links ?? [])
    if (l.planned)
      items.push({
        target: { type: 'link', id: l.id },
        name: l.label,
        rows: [`${label(l.from)} → ${label(l.to)}`],
        affected: [],
      });
  return items;
}
export function Comparison({
  items,
  state,
  open,
  save,
}: {
  items: ReturnType<typeof changes>;
  state: InventoryState;
  open: (t: Target) => void;
  save: Save;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [selected, set] = useState<string[]>([]);
  const [review, setReview] = useState<string[]>();
  function preview(keys?: string[]) {
    setReview(keys);
    panel.current?.parentElement?.scrollTo(0, 0);
  }
  const chosen = review ?? selected;
  const { next, keys } = applyPlan(
    state,
    items.filter((i) => chosen.includes(keyOf(i.target))).map((i) => i.target),
  );
  const all = items.map((i) => keyOf(i.target));
  return (
    <div ref={panel} className="iv-panel">
      <h3>{review ? 'Apply to current inventory?' : `${items.length} planned changes`}</h3>
      <p>
        {review
          ? 'This updates Keepwatch only. No equipment or running services will change.'
          : 'Select changes to apply together, or edit any proposal.'}
      </p>
      {!!items.length && state.editable && (
        <div className="plan-actions">
          {review ? (
            <>
              <button
                type="button"
                className="btn primary"
                onClick={() =>
                  void save(
                    next,
                    `Apply plan · ${items
                      .filter((i) => keys.has(keyOf(i.target)))
                      .map((i) => i.name)
                      .join(', ')}`,
                  )
                }
              >
                Apply {keys.size} to current
              </button>
              <button className="btn" type="button" onClick={() => preview(undefined)}>
                Back
              </button>
            </>
          ) : (
            <>
              <button
                className="btn primary"
                type="button"
                disabled={!selected.length}
                onClick={() => preview(selected)}
              >
                Review selected ({selected.length})
              </button>
              <button className="btn" type="button" onClick={() => preview(all)}>
                Review all ({all.length})
              </button>
            </>
          )}
        </div>
      )}
      {items.map((i) => {
        const key = keyOf(i.target);
        if (review && !keys.has(key)) return null;
        return (
          <section key={key} className="plan-card">
            {review ? (
              <b>{i.name}</b>
            ) : (
              <label>
                <input
                  type="checkbox"
                  checked={selected.includes(key)}
                  onChange={(e) => set(e.target.checked ? [...selected, key] : selected.filter((k) => k !== key))}
                />{' '}
                {i.name}
              </label>
            )}
            {keys.has(key) && !chosen.includes(key) && <small>Required by your selection</small>}
            {i.rows.map((row) => (
              <p key={row}>{row}</p>
            ))}
            {!!i.affected.length && <small>Used by {i.affected.join(', ')}</small>}
            {!review && (
              <div className="plan-actions">
                <button className="btn" type="button" onClick={() => open(i.target)}>
                  Edit plan
                </button>
                {state.editable && (
                  <button className="btn" type="button" onClick={() => preview([key])}>
                    Apply…
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
