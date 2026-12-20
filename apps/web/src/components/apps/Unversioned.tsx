import type { HostSummary, UnversionedItem, UnversionedState } from '@keepwatch/shared';
import { Link } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { useEditInventory } from '../../api/queries';
import { useAppContext } from '../../context/AppContext';
import { ignoreUnversioned, restoreUnversioned, unversionedReason } from '../../lib/appLinks';
import { formatTimeAgo, hostDisplayName } from '../../lib/format';
import { Icon } from '../Icon';

function Row({
  item,
  hosts,
  action,
}: {
  item: UnversionedItem;
  hosts?: HostSummary[];
  action?: { label: string; run: () => void; busy: boolean };
}) {
  const where = item.hostId
    ? hostDisplayName(
        hosts?.find((h) => h.id === item.hostId),
        item.hostId,
      )
    : `T3 ${item.environmentId ?? '?'}`;
  return (
    <div className="kw-list-row kw-code-row">
      <Icon name={item.reason === 'no-remote' ? 'code' : 'folder'} size={16} />
      <span>
        <b>
          {item.t3?.title ?? item.path.split('/').pop() ?? item.path}{' '}
          <span className="kw-chip">{unversionedReason[item.reason]}</span>
        </b>
        <small>
          {where} · <code>{item.path}</code>
          {item.note && ` · ${item.note}`}
        </small>
      </span>
      <span className="kw-copy-actions">
        {item.lastSeen && <small className="kw-muted">{formatTimeAgo(item.lastSeen)}</small>}
        {item.appId && (
          <Link className="kw-text" to={`/applications/${encodeURIComponent(item.appId)}`}>
            App
          </Link>
        )}
        {item.t3?.link && (
          <a className="kw-text" href={item.t3.link} target="_blank" rel="noreferrer">
            T3
          </a>
        )}
        {action && (
          <button type="button" className="kw-text" disabled={action.busy} onClick={action.run}>
            {action.label}
          </button>
        )}
      </span>
    </div>
  );
}

/**
 * Projects not in git or without a remote, those no agent scan covers, and those the owner ignored. Ignore and
 * Restore save a Fleet map revision (`unversionedIgnore`).
 */
export function UnversionedList({
  state,
  hosts,
  hostId,
}: {
  state: UnversionedState;
  hosts?: HostSummary[];
  /** Only this host's (the host Code tab). */
  hostId?: string;
}) {
  const edit = useEditInventory();
  const { showToast } = useAppContext();
  const fail = (e: unknown) =>
    showToast(
      'alert',
      'Could not save',
      e instanceof ApiError && e.detail ? e.detail : e instanceof Error ? e.message : undefined,
    );
  const here = (list: UnversionedItem[]) => (hostId ? list.filter((i) => i.hostId === hostId) : list);
  const items = here(state.items);
  const unknown = here(state.unknown);
  const ignored = here(state.ignored);
  const ignore = (item: UnversionedItem) => ({
    label: 'Ignore',
    busy: edit.isPending,
    run: () =>
      edit.mutate(
        { message: `Keep ${item.path} out of git`, change: (doc) => ignoreUnversioned(doc, item) },
        { onError: fail, onSuccess: () => showToast('check', 'Ignored', item.path) },
      ),
  });
  const restore = (item: UnversionedItem) => ({
    label: 'Restore',
    busy: edit.isPending,
    run: () =>
      edit.mutate(
        { message: `List ${item.path} as not in git again`, change: (doc) => restoreUnversioned(doc, item) },
        { onError: fail },
      ),
  });
  return (
    <>
      <section className="kw-panel">
        <div className="kw-heading">
          <h2>Not in git</h2>
          <small className="kw-muted">{items.length}</small>
        </div>
        {items.length ? (
          items.map((item) => (
            <Row
              key={`${item.hostId ?? item.environmentId}:${item.path}`}
              item={item}
              hosts={hosts}
              action={ignore(item)}
            />
          ))
        ) : (
          <p className="kw-muted">Every project Keepwatch can see is in git with a remote.</p>
        )}
      </section>
      {unknown.length > 0 && (
        <section className="kw-panel">
          <div className="kw-heading">
            <h3>Not scanned</h3>
            <small className="kw-muted">{unknown.length}</small>
          </div>
          <p className="kw-muted">No agent scan covers these folders, so Keepwatch can't tell.</p>
          {unknown.map((item) => (
            <Row
              key={`${item.hostId ?? item.environmentId}:${item.path}`}
              item={item}
              hosts={hosts}
              action={ignore(item)}
            />
          ))}
        </section>
      )}
      {ignored.length > 0 && (
        <section className="kw-panel">
          <div className="kw-heading">
            <h3>Ignored</h3>
            <small className="kw-muted">{ignored.length}</small>
          </div>
          {ignored.map((item) => (
            <Row
              key={`${item.hostId ?? item.environmentId}:${item.path}`}
              item={item}
              hosts={hosts}
              action={restore(item)}
            />
          ))}
        </section>
      )}
    </>
  );
}
