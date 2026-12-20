import type { FleetApplication, HostSummary, InventoryState } from '@keepwatch/shared';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { useEditInventory } from '../../api/queries';
import {
  type AppDraft,
  type CodeDraft,
  type ComponentDraft,
  type DeploymentDraft,
  type EndpointDraft,
  fromDraft,
  toDraft,
} from '../../lib/appLinks';
import { hostDisplayName } from '../../lib/format';
import { Icon } from '../Icon';
import { Sheet } from '../Sheet';
import { kindLabel } from './AppBits';

const emptyCode: CodeDraft = {
  role: 'source',
  kind: 'directory',
  host: '',
  path: '',
  key: '',
  environmentId: '',
  projectId: '',
};
const emptyComponent: ComponentDraft = { kind: 'unit', host: '', value: '' };
const emptyEndpoint: EndpointDraft = { address: '', network: 'lan', monitor: '', proxy: '' };

function HostSelect({
  value,
  hosts,
  onChange,
  label,
}: {
  value: string;
  hosts: HostSummary[];
  onChange: (value: string) => void;
  label: string;
}) {
  const known = hosts.some((h) => h.id === value);
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Host…</option>
      {!known && value && <option value={value}>{value}</option>}
      {hosts.map((h) => (
        <option key={h.id} value={h.id}>
          {hostDisplayName(h)}
        </option>
      ))}
    </select>
  );
}

const replace = <T,>(list: T[], i: number, next: T) => list.map((item, j) => (j === i ? next : item));
const without = <T,>(list: T[], i: number) => list.filter((_, j) => j !== i);

function Remove({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" className="xbtn kw-row-remove" onClick={onClick} aria-label={label}>
      <Icon name="x" size={14} />
    </button>
  );
}

/** Edits an app's aliases, description, code links and deployments, and saves them as a new inventory revision. */
export function AppEditor({
  app,
  base,
  hosts,
  onClose,
  onSaved,
}: {
  app: FleetApplication;
  /** The inventory revision `app` was read from. Saves apply to it, so a save made meanwhile is a conflict. */
  base: InventoryState;
  hosts: HostSummary[];
  onClose: () => void;
  onSaved: () => void;
}) {
  // Kept as opened: a background refetch must not move the revision this draft is based on.
  const [opened] = useState(base);
  const [draft, setDraft] = useState<AppDraft>(() => toDraft(app));
  const [error, setError] = useState('');
  const edit = useEditInventory();
  const set = (patch: Partial<AppDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const setDeployment = (i: number, next: DeploymentDraft) => set({ deployments: replace(draft.deployments, i, next) });
  const save = () => {
    const result = fromDraft(draft);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError('');
    edit.mutate(
      {
        message: `Edit ${app.name} code and deployments`,
        base: opened,
        change: (doc) => {
          if (!doc.applications.some((a) => a.id === app.id)) throw Error(`${app.name} is no longer in the inventory.`);
          return {
            ...doc,
            applications: doc.applications.map((a) => (a.id === app.id ? { ...a, ...result.patch } : a)),
          };
        },
      },
      {
        onSuccess: onSaved,
        onError: (e) =>
          setError(
            e instanceof ApiError && e.status === 409
              ? 'Someone saved the inventory while you were editing. Close and open the editor again to see their change.'
              : e instanceof ApiError && e.detail
                ? e.detail
                : e instanceof Error
                  ? e.message
                  : 'Could not save.',
          ),
      },
    );
  };
  return (
    <Sheet open ariaLabel={`Edit ${app.name}`} onClose={onClose} className="kw-app-sheet kw-app-editor">
      <header className="shead">
        <h2>Edit {app.name}</h2>
        <button type="button" className="xbtn" onClick={onClose} aria-label="Close">
          <Icon name="x" />
        </button>
      </header>
      <form
        className="kw-app-form"
        data-dirty={JSON.stringify(draft) !== JSON.stringify(toDraft(app))}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          Aliases
          <input
            data-initial-focus
            value={draft.aliases}
            placeholder="Other names, comma separated"
            maxLength={400}
            onChange={(e) => set({ aliases: e.target.value })}
          />
        </label>
        <label>
          Description
          <textarea
            rows={2}
            maxLength={400}
            value={draft.description}
            onChange={(e) => set({ description: e.target.value })}
          />
        </label>

        <fieldset>
          <legend>Code</legend>
          {draft.code.map((c, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
            <div className="kw-edit-row" key={i}>
              <select
                aria-label="Role"
                value={c.role}
                onChange={(e) =>
                  set({ code: replace(draft.code, i, { ...c, role: e.target.value as CodeDraft['role'] }) })
                }
              >
                <option value="source">Source</option>
                <option value="deploy">Deploy</option>
                <option value="data">Data</option>
              </select>
              <select
                aria-label="Kind"
                value={c.kind}
                onChange={(e) =>
                  set({ code: replace(draft.code, i, { ...c, kind: e.target.value as CodeDraft['kind'] }) })
                }
              >
                <option value="directory">Folder</option>
                <option value="t3-project">T3 Code project</option>
              </select>
              {c.kind === 'directory' ? (
                <>
                  <HostSelect
                    label="Folder host"
                    value={c.host}
                    hosts={hosts}
                    onChange={(host) => set({ code: replace(draft.code, i, { ...c, host }) })}
                  />
                  <input
                    aria-label="Folder path"
                    placeholder="/srv/app"
                    value={c.path}
                    maxLength={512}
                    onChange={(e) => set({ code: replace(draft.code, i, { ...c, path: e.target.value }) })}
                  />
                </>
              ) : (
                <input
                  aria-label="T3 Code project key"
                  placeholder="git.example.com/team/app"
                  value={c.key}
                  maxLength={180}
                  onChange={(e) => set({ code: replace(draft.code, i, { ...c, key: e.target.value }) })}
                />
              )}
              <Remove label="Remove code link" onClick={() => set({ code: without(draft.code, i) })} />
            </div>
          ))}
          <button type="button" className="kw-text" onClick={() => set({ code: [...draft.code, emptyCode] })}>
            <Icon name="plus" size={14} /> Add code
          </button>
        </fieldset>

        {draft.deployments.map((d, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
          <fieldset key={i}>
            <legend>
              <input
                className="kw-deploy-name"
                aria-label="Deployment name"
                value={d.name}
                placeholder="prod"
                maxLength={180}
                onChange={(e) => setDeployment(i, { ...d, name: e.target.value })}
              />
              <Remove label="Remove deployment" onClick={() => set({ deployments: without(draft.deployments, i) })} />
            </legend>
            <small className="kw-muted">Runs on</small>
            {d.components.map((c, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
              <div className="kw-edit-row" key={j}>
                <select
                  aria-label="Component kind"
                  value={c.kind}
                  onChange={(e) =>
                    setDeployment(i, {
                      ...d,
                      components: replace(d.components, j, { ...c, kind: e.target.value as ComponentDraft['kind'] }),
                    })
                  }
                >
                  {Object.entries(kindLabel).map(([kind, text]) => (
                    <option key={kind} value={kind}>
                      {text}
                    </option>
                  ))}
                </select>
                <HostSelect
                  label="Component host"
                  value={c.host}
                  hosts={hosts}
                  onChange={(host) => setDeployment(i, { ...d, components: replace(d.components, j, { ...c, host }) })}
                />
                <input
                  aria-label={c.kind === 'deploy' || c.kind === 'data' ? 'Folder' : 'Name'}
                  placeholder={c.kind === 'deploy' || c.kind === 'data' ? '/srv/app' : 'app.service'}
                  title={
                    c.kind === 'unit'
                      ? 'A user unit: user/<user>/app.service, or user/app.service for any user'
                      : undefined
                  }
                  value={c.value}
                  maxLength={512}
                  onChange={(e) =>
                    setDeployment(i, { ...d, components: replace(d.components, j, { ...c, value: e.target.value }) })
                  }
                />
                <Remove
                  label="Remove component"
                  onClick={() => setDeployment(i, { ...d, components: without(d.components, j) })}
                />
              </div>
            ))}
            <button
              type="button"
              className="kw-text"
              onClick={() => setDeployment(i, { ...d, components: [...d.components, emptyComponent] })}
            >
              <Icon name="plus" size={14} /> Add component
            </button>
            <small className="kw-muted">Reached at</small>
            {d.endpoints.map((e, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until saved
              <div className="kw-edit-row" key={j}>
                <input
                  aria-label="URL or host:port"
                  placeholder="https://app.example.com or host:8080"
                  value={e.address}
                  maxLength={300}
                  onChange={(ev) =>
                    setDeployment(i, { ...d, endpoints: replace(d.endpoints, j, { ...e, address: ev.target.value }) })
                  }
                />
                <select
                  aria-label="Network"
                  value={e.network}
                  onChange={(ev) =>
                    setDeployment(i, {
                      ...d,
                      endpoints: replace(d.endpoints, j, {
                        ...e,
                        network: ev.target.value as EndpointDraft['network'],
                      }),
                    })
                  }
                >
                  <option value="public">Public</option>
                  <option value="tailnet">Tailnet</option>
                  <option value="lan">LAN</option>
                </select>
                <input
                  aria-label="Monitor id"
                  placeholder="Monitor"
                  value={e.monitor}
                  maxLength={180}
                  onChange={(ev) =>
                    setDeployment(i, { ...d, endpoints: replace(d.endpoints, j, { ...e, monitor: ev.target.value }) })
                  }
                />
                <Remove
                  label="Remove endpoint"
                  onClick={() => setDeployment(i, { ...d, endpoints: without(d.endpoints, j) })}
                />
              </div>
            ))}
            <button
              type="button"
              className="kw-text"
              onClick={() => setDeployment(i, { ...d, endpoints: [...d.endpoints, emptyEndpoint] })}
            >
              <Icon name="plus" size={14} /> Add endpoint
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          className="btn soft"
          onClick={() =>
            set({
              deployments: [
                ...draft.deployments,
                { name: draft.deployments.length ? '' : 'prod', components: [], endpoints: [] },
              ],
            })
          }
        >
          <Icon name="plus" size={16} /> Add deployment
        </button>
        {error && (
          <p className="kw-error" role="alert">
            {error}
          </p>
        )}
        <div className="sact">
          <button type="button" className="btn soft" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={edit.isPending}>
            {edit.isPending ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
