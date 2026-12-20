import type { HostSummary } from '@keepwatch/shared';
import { type FormEvent, useState } from 'react';
import { defaultEditorUrl, editorLink, type LinkSettings, saveLinkSettings } from '../../lib/appLinks';
import { hostDisplayName } from '../../lib/format';
import { Icon } from '../Icon';
import { Sheet } from '../Sheet';

/** This browser's own link settings: its editor URL and the host it runs on (for `file://` links). */
export function LinkSettingsSheet({
  settings,
  installation,
  hosts,
  onClose,
  onSave,
}: {
  settings: LinkSettings;
  installation?: string;
  hosts: HostSummary[];
  onClose: () => void;
  onSave: (next: LinkSettings) => void;
}) {
  const [error, setError] = useState('');
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const editorUrl = String(form.get('editorUrl') ?? '').trim();
    if (editorUrl && !editorLink(editorUrl, 'host', '/path')) {
      setError('Use an editor URL with {path}, such as vscode://…');
      return;
    }
    const next = { editorUrl: editorUrl || undefined, viewerHost: String(form.get('viewerHost') ?? '') || undefined };
    saveLinkSettings(next);
    onSave(next);
  };
  return (
    <Sheet open ariaLabel="Link settings" onClose={onClose} className="kw-app-sheet">
      <header className="shead">
        <h2>Open code from this browser</h2>
        <button type="button" className="xbtn" onClick={onClose} aria-label="Close">
          <Icon name="x" />
        </button>
      </header>
      <form className="kw-app-form" onSubmit={submit}>
        <label>
          Editor URL
          <input
            name="editorUrl"
            data-initial-focus
            defaultValue={settings.editorUrl}
            placeholder={installation ?? defaultEditorUrl}
            maxLength={300}
          />
          <small className="kw-muted">
            <code>{'{host}'}</code> and <code>{'{path}'}</code> are filled in. Empty: this Keepwatch's default.
          </small>
        </label>
        <label>
          This browser runs on
          <select name="viewerHost" defaultValue={settings.viewerHost ?? ''}>
            <option value="">Another device</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {hostDisplayName(h)}
              </option>
            ))}
          </select>
          <small className="kw-muted">Code on that host gets a file:// link too.</small>
        </label>
        {error && <p className="kw-error">{error}</p>}
        <div className="sact">
          <button type="button" className="btn soft" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary">
            Save
          </button>
        </div>
      </form>
    </Sheet>
  );
}
