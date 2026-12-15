import { useSyncExternalStore } from 'react';
import { applyUpdate, subscribeUpdate, updateReady } from '../pwa/register';

/** Small pill when a new version of the app has downloaded. Reload switches this tab to it. */
export function UpdateReady() {
  const ready = useSyncExternalStore(subscribeUpdate, updateReady);
  if (!ready) return null;
  return (
    <div className="kw-update" role="status">
      Update ready
      <button type="button" onClick={applyUpdate}>
        Reload
      </button>
    </div>
  );
}
