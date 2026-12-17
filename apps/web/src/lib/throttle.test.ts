import { expect, test } from 'bun:test';
import { throttle } from './throttle';

test('opens at most once per interval, starting one interval after it is made', () => {
  let now = 1_000;
  const gate = throttle(60_000, () => now);
  expect(gate()).toBe(false);
  now += 59_999;
  expect(gate()).toBe(false);
  now += 1;
  expect(gate()).toBe(true);
  expect(gate()).toBe(false);
  now += 60_000;
  expect(gate()).toBe(true);
});
