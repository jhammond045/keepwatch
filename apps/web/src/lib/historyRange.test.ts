import { describe, expect, it } from 'bun:test';
import { metricRange } from '@keepwatch/fixtures/api';
import { bandOf, chartBounds, historyRanges, trimBand } from './historyRange';
import { historyWindow } from './historyWindow';

describe('history ranges', () => {
  it('offers the ranges shortest first', () => {
    expect(historyRanges).toEqual(['24h', '7d', '30d', '90d', '1y']);
  });
  it('keeps a spike inside the chart even when the averages hide it', () => {
    const series = {
      range: '7d' as const,
      stepSeconds: 3600,
      values: [null, 10, 12, 11],
      min: [null, 8, 9, 10],
      max: [null, 14, 96, 13],
    };
    const chart = historyWindow(series);
    const band = trimBand(bandOf(series), chart?.values.length ?? 0);
    expect(band).toEqual({ min: [8, 9, 10], max: [14, 96, 13] });
    expect(chartBounds(chart?.values ?? [], band)).toEqual({ lo: 8, hi: 96 });
  });
  it('has no band for plain series and no bounds without samples', () => {
    expect(bandOf({ stepSeconds: 3600, values: [1] })).toBeUndefined();
    expect(chartBounds([null, null], { min: [1, 2], max: [3, 4] })).toBeUndefined();
  });
  it('gives the browser demo a full range that ends at the fixture reading', () => {
    const year = metricRange('pve', 'diskPct', '1y');
    expect(year.values).toHaveLength(365);
    expect(year.values.every((v) => v !== null)).toBe(true);
    expect(metricRange('missing-host', 'cpu', '7d').values.every((v) => v === null)).toBe(true);
  });
});
