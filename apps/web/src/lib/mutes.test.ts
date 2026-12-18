import { expect, test } from 'bun:test';
import { ApiError } from '../api/client';
import {
  MUTE_DAYS,
  muteDaysLabel,
  muteErrorText,
  muteLabel,
  muteRefreshDelay,
  muteUntil,
  scheduleMuteRefresh,
} from './mutes';

test('offers short mute lengths and turns them into end times', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  expect(MUTE_DAYS.map(muteDaysLabel)).toEqual(['1 day', '7 days', '30 days', 'Until unmuted']);
  expect(muteUntil(7, now)).toBe('2026-12-24T12:00:00.000Z');
  expect(muteUntil(0, now)).toBeUndefined();
});

test('labels a mute with its end and note', () => {
  expect(muteLabel({})).toBe('Muted');
  expect(muteLabel({ note: 'Unplugged' })).toBe('Muted · Unplugged');
  expect(muteLabel({ note: 'Unplugged' }, 'Host muted')).toBe('Host muted · Unplugged');
  expect(muteLabel({ until: '2026-12-24T12:00:00Z' })).toMatch(/^Muted until .*24/);
});

test('refetches just after the nearest mute ends', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  expect(muteRefreshDelay([], now)).toBeUndefined();
  expect(muteRefreshDelay([{}], now)).toBeUndefined();
  expect(muteRefreshDelay([{ until: '2026-12-17T13:00:00Z' }, { until: '2026-12-17T12:01:00Z' }, {}], now)).toBe(
    60_500,
  );
  expect(muteRefreshDelay([{ until: '2026-12-17T11:00:00Z' }], now)).toBe(500);
  expect(muteRefreshDelay([{ until: '2027-12-17T12:00:00Z' }], now)).toBe(2 ** 31 - 1);
});

test('a mute further off than setTimeout allows still refreshes when it ends', () => {
  let now = Date.parse('2026-12-17T12:00:00Z');
  const waiting: { run: () => void; ms: number }[] = [];
  const timers = {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => waiting.push({ run, ms }),
    clearTimeout: () => {},
  };
  let refreshed = 0;
  // Ends in 60 days: beyond the ~24.8-day setTimeout limit.
  scheduleMuteRefresh([{ until: '2027-02-15T12:00:00Z' }], () => refreshed++, timers);
  for (let step = 0; step < 5 && !refreshed; step++) {
    const timer = waiting.shift();
    if (!timer) break;
    now += timer.ms;
    timer.run();
  }
  expect(refreshed).toBe(1);
  expect(now).toBeGreaterThanOrEqual(Date.parse('2027-02-15T12:00:00Z'));
  expect(waiting).toHaveLength(0);
});

test("a failed mute says the server's reason when it gave one", () => {
  const refused = new ApiError(403, '/api/mutes', true, 'Set an owner password before muting');
  expect(muteErrorText(refused)).toBe('Set an owner password before muting');
  expect(muteErrorText(new ApiError(502, '/api/mutes'))).toBe('Could not change mute');
  expect(muteErrorText(new Error('offline'))).toBe('Could not change mute');
});
