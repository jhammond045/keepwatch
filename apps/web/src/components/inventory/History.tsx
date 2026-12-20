import type { FleetInventory, InventoryProposal, InventoryState } from '@keepwatch/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { fetchJson, isBrowserDemo } from '../../api/client';
import type { Save } from '../../lib/inventory';
import { documentDiff, documentOf } from '../../lib/inventory';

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
  const proposals = useQuery({
    queryKey: ['inventory-proposals'],
    queryFn: () => fetchJson<{ proposals: InventoryProposal[] }>('/api/inventory/proposals'),
    enabled: state.editable && !isBrowserDemo(),
    refetchInterval: 30000,
  });
  async function review(p: InventoryProposal, decision: 'approve' | 'dismiss') {
    try {
      await fetchJson(`/api/inventory/proposals/${encodeURIComponent(p.id)}/${decision}`, {
        method: 'POST',
        body: '{}',
      });
      await proposals.refetch();
      reload();
    } catch {
      report('Could not review the proposal. Reload and check its revision.');
    }
  }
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
      {proposals.data?.proposals.map((p) => (
        <section key={p.id}>
          <b>{p.message}</b>
          <p>
            {p.client} · Revision {p.revision}
          </p>
          <pre>{documentDiff(state, p.inventory)}</pre>
          <button
            type="button"
            className="btn primary"
            disabled={state.revision !== p.revision}
            title={state.revision !== p.revision ? 'The inventory changed since this proposal' : undefined}
            onClick={() => void review(p, 'approve')}
          >
            Approve
          </button>
          <button type="button" className="btn" onClick={() => void review(p, 'dismiss')}>
            Dismiss
          </button>
        </section>
      ))}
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
