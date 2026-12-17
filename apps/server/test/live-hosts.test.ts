import { expect, test } from 'bun:test';
import type { HostDetail } from '@keepwatch/shared';
import { mergeLiveHosts } from '../src/store/live-hosts';

const GB = 1024 ** 3;
const thresholds = { warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 20 };

const guest = (over: Partial<HostDetail>): HostDetail => ({
  id: 'vm:101',
  name: 'invented-app',
  kind: 'vm',
  status: 'ok',
  ip: '192.0.2.10',
  ...over,
});
const system = (disk: HostDetail['disk']): HostDetail => ({
  id: 'beszel-1',
  name: 'invented-app',
  kind: 'device',
  status: 'ok',
  ip: '192.0.2.10',
  disk,
});
const pctOnly = (diskPct: number): HostDetail => ({ ...system(undefined), status: 'crit', diskPct });
const merged = (proxmox: HostDetail, beszel: HostDetail) =>
  mergeLiveHosts([proxmox], [beszel], thresholds).hosts.map(({ id, status, reason, disk }) => ({
    id,
    status,
    reason,
    disk,
  }));

test("a merged guest's disk status follows Beszel's disk, not Proxmox's", () => {
  // Proxmox saw the guest's image nearly full; Beszel sees plenty free inside: ok.
  expect(
    merged(
      guest({ status: 'crit', reason: 'Disk 97%', disk: { used: 97 * GB, total: 100 * GB } }),
      system({ used: 40 * GB, total: 200 * GB }),
    ),
  ).toEqual([{ id: 'vm:101', status: 'ok', reason: undefined, disk: { used: 40 * GB, total: 200 * GB } }]);
  // Proxmox saw nothing used (no guest agent); Beszel sees 12 GB free: under the 20 GB floor.
  expect(merged(guest({ disk: { used: 0, total: 64 * GB } }), system({ used: 52 * GB, total: 64 * GB }))).toEqual([
    { id: 'vm:101', status: 'warn', reason: 'Disk 12 GB free', disk: { used: 52 * GB, total: 64 * GB } },
  ]);
});

test('a stopped or paused guest stays down whatever Beszel last saw', () => {
  for (const reason of ['Guest stopped', 'Guest paused']) {
    expect(merged(guest({ status: 'down', reason }), system({ used: 63 * GB, total: 64 * GB }))[0]).toMatchObject({
      status: 'down',
      reason,
    });
  }
  expect(merged(guest({ status: 'unknown' }), system({ used: 63 * GB, total: 64 * GB }))[0]?.status).toBe('unknown');
  // Nor does a percentage-only reading bring a stopped guest back.
  expect(merged(guest({ status: 'down', reason: 'Guest stopped' }), pctOnly(98))[0]).toMatchObject({
    status: 'down',
    reason: 'Guest stopped',
  });
  // Without a Beszel disk figure, Proxmox's verdict stands.
  expect(merged(guest({ status: 'warn', reason: 'Disk 93%' }), system(undefined))[0]).toMatchObject({
    status: 'warn',
    reason: 'Disk 93%',
  });
});

test("a guest Proxmox has no disk figure for is judged on Beszel's percentage", () => {
  // A QEMU guest without the guest agent, watched by a Beszel agent that reports only a percentage.
  expect(mergeLiveHosts([guest({})], [pctOnly(98)], thresholds).hosts[0]).toMatchObject({
    id: 'vm:101',
    status: 'crit',
    reason: 'Disk 98%',
    disk: undefined,
    diskPct: 98,
  });
  expect(merged(guest({}), pctOnly(50))[0]).toMatchObject({ status: 'ok', reason: undefined });
  // Byte counts from Proxmox beat a percentage from Beszel.
  const proxmoxDisk = { used: 40 * GB, total: 100 * GB };
  expect(mergeLiveHosts([guest({ disk: proxmoxDisk })], [pctOnly(98)], thresholds).hosts[0]).toMatchObject({
    status: 'ok',
    disk: proxmoxDisk,
    diskPct: undefined,
  });
});
