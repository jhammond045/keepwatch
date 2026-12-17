import type { HistoryRange } from '@keepwatch/shared';
import { historyRanges } from '../lib/historyRange';

/** A small segmented control for how far back a chart reaches. */
export function RangePicker({ value, onChange }: { value: HistoryRange; onChange: (range: HistoryRange) => void }) {
  return (
    <fieldset className="kw-mode kw-range" aria-label="History range">
      {historyRanges.map((range) => (
        <button key={range} type="button" aria-pressed={range === value} onClick={() => onChange(range)}>
          {range}
        </button>
      ))}
    </fieldset>
  );
}
