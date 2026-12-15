import { expect, test } from 'bun:test';
import { defaultRetention } from '../src/store/db';
import { historyRanges, MAX_POINTS, planRange } from '../src/store/ranges';
import { DAY, HOUR, MINUTE } from '../src/time';

test('picks the finest tier that reaches back over each range, within the point cap', () => {
  const plans = Object.fromEntries(
    Object.entries(historyRanges).map(([range, seconds]) => [range, planRange(seconds, defaultRetention)]),
  );
  expect(plans).toEqual({
    '24h': { tier: 'raw', step: 5 * MINUTE, count: 288 },
    '7d': { tier: 'hourly', step: HOUR, count: 168 },
    '30d': { tier: 'hourly', step: 2 * HOUR, count: 360 },
    '90d': { tier: 'hourly', step: 6 * HOUR, count: 360 },
    '1y': { tier: 'daily', step: DAY, count: 365 },
  });
});

test('falls back to coarser tiers when retention is shorter, and never exceeds the cap', () => {
  const short = { raw: 12 * HOUR, hourly: 7 * DAY, daily: 30 * DAY };
  expect(planRange(DAY, short)).toEqual({ tier: 'hourly', step: HOUR, count: 24 });
  expect(planRange(30 * DAY, short)).toEqual({ tier: 'daily', step: DAY, count: 30 });
  const long = { raw: 30 * DAY, hourly: 2 * 365 * DAY, daily: 10 * 365 * DAY };
  for (const seconds of Object.values(historyRanges)) {
    const { step, count } = planRange(seconds, long);
    expect(count).toBeLessThanOrEqual(MAX_POINTS);
    expect(step % MINUTE).toBe(0);
  }
  expect(planRange(365 * DAY, long)).toEqual({ tier: 'hourly', step: DAY, count: 365 });
});
