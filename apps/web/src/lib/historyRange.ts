import type { HistoryRange, RangeSeries, Series } from '@keepwatch/shared';

/** Ranges a history chart offers, shortest first. */
export const historyRanges: readonly HistoryRange[] = ['24h', '7d', '30d', '90d', '1y'];

export interface Band {
  min: (number | null)[];
  max: (number | null)[];
}

/** The lowest and highest sample in each point of a range series, when it has them. */
export function bandOf(series?: Series | RangeSeries): Band | undefined {
  return series && 'min' in series && 'max' in series ? { min: series.min, max: series.max } : undefined;
}

/** Drops the band points before `start`, to line up with a series trimmed by `historyWindow`. */
export function trimBand(band: Band | undefined, length: number): Band | undefined {
  if (!band) return;
  return { min: band.min.slice(-length), max: band.max.slice(-length) };
}

/** Low and high for a chart axis: every average, and the band's extremes so a spike stays inside the chart. */
export function chartBounds(values: (number | null)[], band?: Band): { lo: number; hi: number } | undefined {
  const finite = (list: (number | null)[]) => list.filter((v): v is number => v != null && Number.isFinite(v));
  const all = [...finite(values), ...finite(band?.min ?? []), ...finite(band?.max ?? [])];
  if (!finite(values).length) return;
  return { lo: Math.min(...all), hi: Math.max(...all) };
}
