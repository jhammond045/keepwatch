import type { FleetInventory, InventoryState } from '@keepwatch/shared';
import { useState } from 'react';
import { fetchJson } from '../../api/client';
import type { Save } from '../../lib/inventory';
import { documentOf } from '../../lib/inventory';

/** A plain-text diff of two documents, by device, application and link ID. */
function changes(before: FleetInventory, after: FleetInventory) {
  const lines: string[] = [];
  for (const field of ['devices', 'applications', 'links'] as const) {
    const a = before[field] ?? [],
      b = after[field] ?? [];
    for (const id of new Set([...a, ...b].map((i) => i.id))) {
      const old = a.find((i) => i.id === id),
        next = b.find((i) => i.id === id);
      if (JSON.stringify(old) !== JSON.stringify(next))
        lines.push(
          [field, id, old && `- ${JSON.stringify(old)}`, next && `+ ${JSON.stringify(next)}`]
            .filter(Boolean)
            .join('\n'),
        );
    }
  }
  for (const field of ['locations', 'serviceNames'] as const)
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field]))
      lines.push(`${field} → ${JSON.stringify(after[field] ?? [])}`);
  return lines.join('\n\n') || 'No changes';
}
export function History({
  state,
  save,
  reload,
  report,
}: {
  state: InventoryState;
  save: Save;
  reload: () => void;
  report: (s: string) => void;
}) {
  const [preview, setPreview] = useState<FleetInventory>();
  const download = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(documentOf(state), null, 2))}`;
  return (
    <div className="iv-panel">
      <h3>Inventory</h3>
      <p>Revision {state.revision} · Exports contain metadata only.</p>
      <a className="btn" download="inventory.json" href={download}>
        Export JSON
      </a>
      {state.editable && (
        <label className="btn">
          Import YAML or JSON
          <input
            hidden
            type="file"
            accept=".json,.yaml,.yml"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              e.target.value = '';
              try {
                setPreview(await fetchJson('/api/inventory/import', { method: 'POST', body: await f.text() }));
              } catch {
                report('Invalid inventory. Check the file and its references.');
              }
            }}
          />
        </label>
      )}
      {preview && (
        <section>
          <pre>{changes(state, preview)}</pre>
          <button className="btn primary" type="button" onClick={() => void save(preview, 'Restore inventory')}>
            Replace inventory
          </button>
          <button className="btn" type="button" onClick={() => setPreview(undefined)}>
            Cancel
          </button>
        </section>
      )}
      <h3>Changes</h3>
      {state.history.map((h) => (
        <button
          key={h.revision}
          className="iv-version"
          type="button"
          onClick={async () => {
            try {
              setPreview(await fetchJson(`/api/inventory/history/${h.revision}`));
            } catch {
              report('Revision unavailable');
            }
          }}
        >
          <b>
            #{h.revision} · {h.message}
          </b>
          <small>
            {h.author} · {new Date(h.at).toLocaleString()}
          </small>
        </button>
      ))}
    </div>
  );
}
