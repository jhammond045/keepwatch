import { expect, test } from 'bun:test';
import { getDemoFindings, getDemoHosts, getDemoMutes, getDemoOverview, muteDemo, unmuteDemo } from './demoStore';

test('browser demo mutes hide findings, mark the host and come back on unmute or when they end', () => {
  const before = getDemoFindings('incident');
  const down = before.find((f) => f.hostId === 'media');
  if (!down) throw new Error('Missing synthetic down host');
  const mute = muteDemo({ hostId: 'media', note: 'Unplugged' }, 'incident');
  expect(mute.id).toBe('host:media');
  expect(getDemoFindings('incident').some((f) => f.hostId === 'media')).toBe(false);
  expect(getDemoOverview('incident').findings.some((f) => f.hostId === 'media')).toBe(false);
  expect(getDemoHosts('incident').find((h) => h.id === 'media')?.muted?.note).toBe('Unplugged');
  expect(getDemoMutes('incident').findings.map((f) => f.muteId)).toContain('host:media');
  unmuteDemo('host:media', 'incident');
  expect(getDemoFindings('incident')).toEqual(before);

  muteDemo({ findingId: down.id, until: new Date(Date.now() - 1).toISOString() }, 'incident');
  expect(getDemoFindings('incident')).toEqual(before);
  expect(getDemoMutes('incident').mutes).toEqual([]);
});

test('browser demo starts with the fixture mute and keeps mutes per set, like the server demo', () => {
  expect(getDemoMutes('typical').mutes.map(({ id }) => id)).toEqual(['finding:a-games-backup']);
  expect(getDemoFindings('typical').some(({ id }) => id === 'a-games-backup')).toBe(false);
  expect(getDemoFindings('incident').some(({ id }) => id === 'a-games-backup')).toBe(true);
  muteDemo({ hostId: 'cams' }, 'incident');
  expect(getDemoMutes('typical').mutes.map(({ id }) => id)).toEqual(['finding:a-games-backup']);
  unmuteDemo('host:cams', 'incident');
  expect(getDemoMutes('incident').mutes).toEqual([]);
});
