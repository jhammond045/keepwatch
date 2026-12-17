import { expect, test } from 'bun:test';
import { diskCheck, diskReason, diskStatus, linearDrift, ruleFindings } from '../src/rules';
import { DAY } from '../src/time';

test('rules carry evidence for outages, disk thresholds, pending changes, and backups', () => {
  const findings = ruleFindings(
    [
      {
        id: 'vm',
        name: 'Invented VM',
        kind: 'vm',
        status: 'down',
        disk: { used: 96, total: 100 },
        pools: [{ id: 'vault', name: 'Vault', type: 'dir', status: 'warn', usage: { used: 91, total: 100 } }],
        pending: [{ hostId: 'vm', key: 'memory', label: 'Memory 6 → 8 GB' }],
        volumes: [
          {
            id: 'data',
            name: 'Data',
            layout: 'RAID 0',
            redundancy: false,
            usage: { used: 30, total: 100 },
            status: 'warn',
          },
        ],
      },
    ],
    [
      {
        id: 'probe',
        name: 'Invented site',
        hostId: 'vm',
        kind: 'http',
        target: 'https://status.example.test',
        status: 'down',
        days: '-',
      },
    ],
    [
      { id: 'item', name: 'Invented VM', group: 'VMs', localCopies: [], cloud: false, status: 'crit', nights: '0' },
      {
        id: 'unknown',
        name: 'Unknown inventory',
        group: 'VMs',
        localCopies: [],
        cloud: false,
        status: 'unknown',
        nights: '0',
      },
    ],
  );
  expect(findings.map(({ title, severity }) => [title, severity])).toEqual([
    ['Invented VM down', 'crit'],
    ['Invented VM disk 96% full', 'crit'],
    ['Invented VM / Vault 91% full', 'warn'],
    ['Invented VM changes pending', 'warn'],
    ['Data lacks redundancy', 'warn'],
    ['Invented site down', 'crit'],
    ['Invented VM never backed up', 'warn'],
  ]);
  expect(findings.find(({ id }) => id === 'check:probe:down')?.hostId).toBe('vm');
  expect(findings.every(({ basedOn, link }) => basedOn.length > 0 && link !== undefined)).toBe(true);
});

test('drift fits actual sample positions and projects a disk threshold across gaps', () => {
  const result = linearDrift(
    'vm',
    'diskPct',
    'Disk used',
    '%',
    {
      stepSeconds: DAY,
      values: [79, null, 81, 82, 83, null, 85, null, 87],
    },
    95,
  );
  expect(result?.etaDays).toBeCloseTo(8);
  expect(result?.direction).toBe('worse');
  const falling = linearDrift('vm', 'diskPct', 'Disk used', '%', { stepSeconds: DAY, values: [81, 80, 79] }, 95);
  expect(falling?.direction).toBe('better');
  expect(falling?.etaDays).toBeUndefined();
});

const GB = 1024 ** 3;

test('disk thresholds default to warn under 10% free and crit under 5% free', () => {
  expect(diskStatus({ used: 89, total: 100 })).toBe('ok');
  expect(diskStatus({ used: 90, total: 100 })).toBe('ok');
  expect(diskStatus({ used: 91, total: 100 })).toBe('warn');
  expect(diskStatus({ used: 95, total: 100 })).toBe('warn');
  expect(diskStatus({ used: 96, total: 100 })).toBe('crit');
  expect(diskStatus(97)).toBe('crit');
  expect(diskStatus(undefined)).toBe('unknown');
  // No GB floor by default: a big disk with little space left stays ok while above 10%.
  expect(diskStatus({ used: 80 * 1024 * GB, total: 100 * 1024 * GB })).toBe('ok');
});

test('a GB floor is capped at half the filesystem, so small partitions are not always full', () => {
  const thresholds = { warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 20, crit_free_gb: 5 };
  const MB = 1024 ** 2;
  // A 128 MB EFI system partition, nearly empty: fine, though far under the 20 GB floor.
  expect(diskCheck({ used: 0.2 * MB, total: 128 * MB }, thresholds)).toMatchObject({ status: 'ok' });
  // The same partition 60% full is under half free: the capped warn floor trips.
  expect(diskCheck({ used: 77 * MB, total: 128 * MB }, thresholds)).toMatchObject({
    status: 'warn',
    byFreeSpace: true,
  });
  // 96% full, the percentage floor still says critical.
  expect(diskCheck({ used: 123 * MB, total: 128 * MB }, thresholds)).toMatchObject({ status: 'crit' });
  // A 16 GB disk with 9 GB free: the 20 GB floor counts as 8 GB, so it is fine.
  expect(diskCheck({ used: 7 * GB, total: 16 * GB }, thresholds)).toMatchObject({ status: 'ok' });
});

test('disk thresholds trip on a percentage or a GB floor, whichever comes first', () => {
  const thresholds = { warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 20, crit_free_gb: 5 };
  // 12 GB free of 64 GB (19% free): only the GB floor trips.
  const floor = diskCheck({ used: 52 * GB, total: 64 * GB }, thresholds);
  expect(floor).toMatchObject({ status: 'warn', byFreeSpace: true, freeBytes: 12 * GB });
  expect(diskReason(floor)).toBe('Disk 12 GB free');
  // 4 GB free of 64 GB: the percentage says warn, the crit GB floor wins.
  expect(diskCheck({ used: 60 * GB, total: 64 * GB }, thresholds)).toMatchObject({ status: 'crit', byFreeSpace: true });
  // 8 GB free of 64 GB is 12.5% free but under the 20 GB floor.
  expect(diskStatus({ used: 56 * GB, total: 64 * GB }, thresholds)).toBe('warn');
  // 3 GB free of 32 GB: the percentage (crit) is worse than the GB floor (warn) and is reported.
  const small = diskCheck({ used: 30.5 * GB, total: 32 * GB }, thresholds);
  expect(small).toMatchObject({ status: 'crit', byFreeSpace: false });
  expect(diskReason(small)).toBe('Disk 95%');
  // A bare percentage cannot check a GB floor.
  expect(diskStatus(85, thresholds)).toBe('ok');
  expect(diskStatus({ used: 50 * GB, total: 1024 * GB }, thresholds)).toBe('ok');
  expect(diskStatus({ used: 85, total: 100 }, { warn_free_pct: 20, crit_free_pct: 10 })).toBe('warn');
});

test('disk findings mention free space when a GB floor trips', () => {
  const findings = ruleFindings(
    [
      {
        id: 'nas',
        name: 'Invented NAS',
        kind: 'nas',
        status: 'ok',
        disk: { used: 40 * GB, total: 64 * GB },
        volumes: [
          {
            id: 'v1',
            name: 'volume1',
            layout: 'SHR',
            redundancy: true,
            usage: { used: 88 * GB, total: 100 * GB },
            status: 'warn',
          },
        ],
      },
    ],
    [],
    [],
    { warn_free_pct: 10, crit_free_pct: 5, warn_free_gb: 20 },
  );
  expect(findings.map(({ title, severity, basedOn }) => [title, severity, basedOn])).toEqual([
    ['Invented NAS / volume1 12 GB free', 'warn', ['Invented NAS', 'volume1 12 GB free (88.0% used)']],
  ]);
});
