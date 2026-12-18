import type { Mute, MuteInput } from '@keepwatch/shared';
import { useEffect, useId, useRef, useState } from 'react';
import { useMute, useUnmute } from '../../api/queries';
import { useAppContext } from '../../context/AppContext';
import { MUTE_DAYS, type MuteDays, muteDaysLabel, muteErrorText, muteLabel, muteUntil } from '../../lib/mutes';
import { Icon } from '../Icon';

type Target = Pick<MuteInput, 'hostId' | 'findingId'>;

/**
 * "Mute" opens a length and an optional note; a muted target shows how long and "Unmute". On a finding its host's
 * mute hides, it says so and offers "Unmute host", since that is what the button does.
 * `onDone` runs after either succeeds (the finding sheet closes, since its finding moved lists).
 */
export function MuteControl({ target, mute, onDone }: { target: Target; mute?: Mute; onDone?: () => void }) {
  const { showToast } = useAppContext();
  const add = useMute();
  const remove = useUnmute();
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<MuteDays>(7);
  const [note, setNote] = useState('');
  const daysId = useId();
  const noteId = useId();
  const select = useRef<HTMLSelectElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  /** Set on cancel, so focus goes back to "Mute" once the form is gone. */
  const restoreFocus = useRef(false);
  const fail = (error: unknown) => showToast('alert', muteErrorText(error));

  useEffect(() => {
    if (open) select.current?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      opener.current?.focus();
    }
  }, [open]);

  if (mute) {
    const viaHost = Boolean(target.findingId && mute.hostId);
    return (
      <div className="kw-mute">
        <small className="kw-muted">{muteLabel(mute, viaHost ? 'Host muted' : 'Muted')}</small>
        {mute.config ? (
          <small className="kw-muted">Set in config</small>
        ) : (
          <button
            type="button"
            className="btn soft sm"
            disabled={remove.isPending}
            onClick={() =>
              remove.mutate(mute.id, {
                onSuccess: () => {
                  showToast('bell', viaHost ? 'Host unmuted' : 'Unmuted');
                  onDone?.();
                },
                onError: fail,
              })
            }
          >
            <Icon name="bell" size={15} />
            {viaHost ? 'Unmute host' : 'Unmute'}
          </button>
        )}
      </div>
    );
  }

  if (!open) {
    return (
      <button ref={opener} type="button" className="btn soft sm" onClick={() => setOpen(true)}>
        <Icon name="pause" size={15} />
        Mute
      </button>
    );
  }

  const save = () =>
    add.mutate(
      { ...target, until: muteUntil(days), note: note.trim() || undefined },
      {
        onSuccess: () => {
          setOpen(false);
          showToast('pause', 'Muted', muteDaysLabel(days));
          onDone?.();
        },
        onError: fail,
      },
    );
  const cancel = () => {
    restoreFocus.current = true;
    setOpen(false);
  };
  return (
    <div className="kw-mute kw-mute-form">
      <div className="field">
        <label htmlFor={daysId}>Mute for</label>
        <select ref={select} id={daysId} value={days} onChange={(e) => setDays(Number(e.target.value) as MuteDays)}>
          {MUTE_DAYS.map((d) => (
            <option key={d} value={d}>
              {muteDaysLabel(d)}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={noteId}>Note</label>
        <input
          id={noteId}
          value={note}
          maxLength={200}
          placeholder="Optional"
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
      <div className="sact">
        <button type="button" className="btn primary sm" disabled={add.isPending} onClick={save}>
          Mute
        </button>
        <button type="button" className="btn ghost sm" onClick={cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
