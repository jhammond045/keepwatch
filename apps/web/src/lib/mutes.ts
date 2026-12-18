import type { Mute } from '@keepwatch/shared';
import { ApiError } from '../api/client';

const DAY_MS = 86_400_000;

/** Mute lengths offered in the UI, in days. 0: until unmuted. */
export const MUTE_DAYS = [1, 7, 30, 0] as const;
export type MuteDays = (typeof MUTE_DAYS)[number];

export function muteDaysLabel(days: MuteDays): string {
  if (days === 0) return 'Until unmuted';
  return days === 1 ? '1 day' : `${days} days`;
}

/** ISO end time for a mute of `days`, or undefined for one that lasts until unmuted. */
export function muteUntil(days: MuteDays, now = Date.now()): string | undefined {
  return days ? new Date(now + days * DAY_MS).toISOString() : undefined;
}

/** "Muted", "Muted until 24 Dec", with the note after a dot. `subject` names what is muted ("Host muted"). */
export function muteLabel(mute: Pick<Mute, 'until' | 'note'>, subject = 'Muted'): string {
  const until = mute.until
    ? ` until ${new Date(mute.until).toLocaleString(undefined, { day: 'numeric', month: 'short' })}`
    : '';
  return [`${subject}${until}`, mute.note].filter(Boolean).join(' · ');
}

/**
 * The toast for a mute or unmute that failed: the server's reason when it gave one ("Set an owner password before
 * muting", "Set in keepwatch.yaml"), else a general line.
 */
export function muteErrorText(error: unknown): string {
  return (error instanceof ApiError && error.detail) || 'Could not change mute';
}

/** setTimeout's longest delay (~24.8 days). */
export const MAX_DELAY = 2 ** 31 - 1;

/** Milliseconds until just after the next mute ends, to refetch then; undefined when none ends. */
export function muteRefreshDelay(mutes: Pick<Mute, 'until'>[], now = Date.now()): number | undefined {
  const ends = mutes.flatMap(({ until }) => (until ? [Date.parse(until)] : []));
  if (!ends.length) return undefined;
  return Math.min(Math.max(0, Math.min(...ends) - now) + 500, MAX_DELAY);
}

export interface Timers {
  now: () => number;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
}

const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Calls `refresh` just after the nearest mute ends. A mute further off than setTimeout allows waits in steps, so the
 * refresh still comes on time however long the page stays open. Returns a cancel function.
 */
export function scheduleMuteRefresh(
  mutes: Pick<Mute, 'until'>[],
  refresh: () => void,
  timers: Timers = realTimers,
): () => void {
  let timer: unknown;
  const arm = () => {
    const delay = muteRefreshDelay(mutes, timers.now());
    if (delay === undefined) return;
    timer = timers.setTimeout(() => (delay >= MAX_DELAY ? arm() : refresh()), delay);
  };
  arm();
  return () => timers.clearTimeout(timer);
}
