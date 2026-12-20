import { describe, expect, it } from 'bun:test';
import type { Finding } from '@keepwatch/shared';
import { findingDrift, findingNextStep, groupBySeverity } from './findings';

const finding = (over: Partial<Finding>): Finding => ({
  id: 'f',
  severity: 'warn',
  title: 'Something',
  source: 'rule',
  basedOn: [],
  ...over,
});

const name = (id: string) => `Host ${id}`;
const all = () => true;
const none = () => false;

describe('findingNextStep', () => {
  it('opens the affected item, check, app or forwarded port', () => {
    for (const [page, url] of [
      ['monitors', '/monitors?check='],
      ['backups', '/backups?item='],
      ['network', '/network?tab=exposure&forward='],
      ['app', '/apps?app='],
      ['application', '/applications/'],
    ] as const) {
      const f = finding({ title: page === 'backups' ? 'Never backed up' : 'Alert', link: { page, id: 'a/b&c' } });
      expect(findingNextStep(f, name, none)).toMatchObject({ to: `${url}a%2Fb%26c` });
    }
    const unversioned = finding({ title: "2 projects aren't in git", link: { page: 'unversioned' } });
    expect(findingNextStep(unversioned, name, none)).toMatchObject({ to: '/applications?show=unversioned' });
  });
  it('only attaches a trend with matching host and metric', () => {
    const disk = {
      hostId: 'box',
      id: 'box:diskPct',
      metric: 'Disk used',
      now: 42,
      direction: 'worse' as const,
      series: { values: [40, 41, 42], stepSeconds: 86400 },
      unit: '%',
      label: 'Increasing',
    };
    expect(findingDrift(finding({ id: 'box:pending', hostId: 'box' }), [disk])).toBeUndefined();
    expect(findingDrift(finding({ id: 'box:disk:disk', hostId: 'box' }), [disk])).toEqual(disk);
  });

  it('offers Apply for pending changes when the host can run it', () => {
    const f = finding({
      id: 'box:pending',
      hostId: 'box',
      title: 'box changes pending',
      link: { page: 'host', id: 'box' },
    });
    expect(findingNextStep(f, name, all)).toEqual({
      kind: 'runbook',
      runbookId: 'apply-pending',
      hostId: 'box',
      label: 'Apply',
    });
    expect(findingNextStep(f, name, none)).toEqual({ kind: 'page', to: '/hosts/box', label: 'Open Host box' });
  });

  it('offers Grow disk for a filling disk', () => {
    const f = finding({ id: 'box:disk:disk', hostId: 'box', title: 'box disk 93% full' });
    expect(findingNextStep(f, name, all)).toMatchObject({
      kind: 'runbook',
      runbookId: 'grow-disk',
      label: 'Grow disk',
    });
  });

  it('sends never backed up and backup links to Backups', () => {
    expect(findingNextStep(finding({ title: 'Never backed up', hostId: 'g' }), name, all)?.label).toBe('Open Backups');
    expect(findingNextStep(finding({ link: { page: 'backups' } }), name, all)).toEqual({
      kind: 'page',
      to: '/backups',
      label: 'Open Backups',
    });
  });

  it('follows page links, then the host, else nothing', () => {
    expect(findingNextStep(finding({ link: { page: 'network' } }), name, all)).toMatchObject({
      to: '/network?tab=exposure',
    });
    expect(findingNextStep(finding({ link: { page: 'monitors', id: 'm' } }), name, all)?.label).toBe('Open Monitors');
    expect(findingNextStep(finding({ hostId: 'nas' }), name, all)).toEqual({
      kind: 'page',
      to: '/hosts/nas',
      label: 'Open Host nas',
    });
    expect(findingNextStep(finding({}), name, all)).toBeNull();
  });
});

describe('groupBySeverity', () => {
  it('orders crit, warn, info and drops empty groups', () => {
    const groups = groupBySeverity([
      finding({ id: 'a', severity: 'info' }),
      finding({ id: 'b', severity: 'crit' }),
      finding({ id: 'c', severity: 'info' }),
    ]);
    expect(groups.map((g) => [g.severity, g.findings.map((f) => f.id)])).toEqual([
      ['crit', ['b']],
      ['info', ['a', 'c']],
    ]);
  });
});
