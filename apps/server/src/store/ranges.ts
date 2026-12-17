import type { HistoryRange } from '@keepwatch/shared';
import { DAY, HOUR, MINUTE } from '../time';

export const historyRanges: Record<HistoryRange, number> = {
  '24h': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
  '90d': 90 * DAY,
  '1y': 365 * DAY,
};

/** Most points a range series returns. Wide enough for a chart, small enough for a phone. */
export const MAX_POINTS = 400;

export type Tier = 'raw' | 'hourly' | 'daily';

/** How long each metric tier is kept, in seconds. */
export interface TierRetention {
  raw: number;
  hourly: number;
  daily: number;
}

const tierStep: Record<Tier, number> = { raw: MINUTE, hourly: HOUR, daily: DAY };
/** Bucket sizes a range may use. Each is a whole multiple of the finer tier steps below it. */
const steps = [
  MINUTE,
  5 * MINUTE,
  15 * MINUTE,
  30 * MINUTE,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  DAY,
  2 * DAY,
  7 * DAY,
];

export interface RangePlan {
  tier: Tier;
  step: number;
  count: number;
}

/**
 * Picks the finest tier that reaches back over `seconds`, and the smallest step that fits in `maxPoints`. `reach` is how
 * far back each tier holds every sample (see `History.reach`), not its configured retention: after raising `raw`, older
 * minutes are not there yet. When no tier reaches back over the whole range, the finest one that holds all the data
 * there is wins, so a new install still gets fine points.
 */
export function planRange(seconds: number, reach: TierRetention, maxPoints = MAX_POINTS): RangePlan {
  const wanted = Math.min(seconds, reach.daily);
  const tier: Tier = reach.raw >= wanted ? 'raw' : reach.hourly >= wanted ? 'hourly' : 'daily';
  const least = Math.max(tierStep[tier], seconds / maxPoints);
  const step = steps.find((candidate) => candidate >= least) ?? Math.ceil(least / DAY) * DAY;
  return { tier, step, count: Math.ceil(seconds / step) };
}
