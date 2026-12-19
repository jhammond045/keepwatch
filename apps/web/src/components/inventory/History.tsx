import type { FleetInventory, InventoryState } from '@keepwatch/shared';
import { useState } from 'react';
import { fetchJson } from '../../api/client';
import type { Save } from '../../lib/inventory';
import { documentDiff, documentOf } from '../../lib/inventory';

export function History({ state, save, report }: { state: InventoryState; save: Save; report: (s: string) => void }) {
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
          <pre>{documentDiff(state, preview)}</pre>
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
