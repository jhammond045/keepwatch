import type { ActionPlan } from '@keepwatch/shared';
import { cantBeUndone } from '../../lib/runFlow';
import { Icon } from '../Icon';

/** Shown with a plan's steps wherever the owner reviews it: the runbook preview and an assistant's request. */
export function NoUndoWarning({ plan }: { plan: Pick<ActionPlan, 'steps'> }) {
  if (!cantBeUndone(plan)) return null;
  return (
    <div className="blockers warn">
      <span>
        <Icon name="alert" size={15} />
        Can't be undone
      </span>
    </div>
  );
}

/** Marks one step that can't be undone. */
export function NoUndoTag() {
  return <span className="where w-final">no undo</span>;
}
