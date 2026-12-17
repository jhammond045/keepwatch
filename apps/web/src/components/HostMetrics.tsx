import type { HistoryMetric, HistoryRange, HostDetail, RangeSeries, Series } from '@keepwatch/shared';
import { useState } from 'react';
import { useMetricRange, useMonitors } from '../api/queries';
import { bandOf, chartBounds, trimBand } from '../lib/historyRange';
import { historyWindow } from '../lib/historyWindow';
import { metrics, reading, usageLabel } from '../lib/hostComparison';
import { RangePicker } from './RangePicker';
import type { RingTone } from './Ring';
import { Trend } from './Trend';

/** The range the host page opens on. */
const DEFAULT_RANGE: HistoryRange = '30d';
const metricOf: Record<(typeof metrics)[number], HistoryMetric> = { CPU: 'cpu', RAM: 'memoryPct', Disk: 'diskPct' };

function HistoryChart({ series, unit, tone }: { series?: Series | RangeSeries; unit: string; tone: RingTone }) {
  const chart = historyWindow(series);
  const band = trimBand(bandOf(series), chart?.values.length ?? 0);
  const bounds = chart && chartBounds(chart.values, band);
  if (!chart || !bounds) return <div className="kw-empty-slot">No history reported.</div>;
  const percent = unit === '%';
  const max = percent ? Math.max(100, Math.ceil(bounds.hi)) : bounds.hi;
  const min = percent ? Math.min(0, Math.floor(bounds.lo)) : bounds.lo;
  const ticks = max === min ? [max] : [max, min];
  return (
    <div className="kw-history">
      <div>
        {ticks.map((tick) => (
          <small key={tick}>
            {Number(tick.toFixed(2))}
            {unit}
          </small>
        ))}
      </div>
      <Trend values={chart.values} band={band} min={min} max={max} width={360} height={180} tone={tone} dot={false} />
      <div className="kw-meta">
        <small>{chart.axisStart}</small>
        <small>Now</small>
      </div>
    </div>
  );
}
/**
 * One host metric over the chosen range, with its min/max band. On the default range the daily series from the host
 * detail shows until the range series arrives, so the chart does not flash empty.
 */
function HostChart({
  hostId,
  metric,
  range,
  fallback,
  tone,
}: {
  hostId: string;
  metric: HistoryMetric;
  range: HistoryRange;
  fallback?: Series;
  tone: RingTone;
}) {
  const { data, isPending, isError } = useMetricRange(hostId, metric, range);
  const series = data ?? (range === DEFAULT_RANGE ? fallback : undefined);
  if (!series && isPending) return <div className="kw-empty-slot">Loading…</div>;
  if (!series && isError) return <div className="kw-empty-slot">Could not load history.</div>;
  return <HistoryChart series={series} unit="%" tone={tone} />;
}

export function HostMetrics({ host: h }: { host: HostDetail }) {
  const { data } = useMonitors();
  const [range, setRange] = useState<HistoryRange>(DEFAULT_RANGE);
  const drifts = data?.drifts.filter((d) => d.hostId === h.id) ?? [];
  const charts = { CPU: h.history?.cpu ?? h.cpu24h, RAM: h.history?.memoryPct, Disk: h.history?.diskPct };
  return (
    <div className="kw-stack">
      <div className="kw-range-bar">
        <RangePicker value={range} onChange={setRange} />
      </div>
      <div className="kw-metric-row">
        {metrics.map((key) => {
          const value = reading(h, key);
          return (
            <section className="kw-panel kw-host-metric" key={key}>
              <h2>{key}</h2>
              <strong>{value == null ? '—' : `${Math.round(value)}%`}</strong>
              <small>{key === 'CPU' ? 'Current load' : usageLabel(key === 'RAM' ? h.memory : h.disk)}</small>
              <HostChart
                hostId={h.id}
                metric={metricOf[key]}
                range={range}
                fallback={charts[key]}
                tone={key === 'CPU' ? 'ok' : key === 'RAM' ? 'sky' : 'warn'}
              />
            </section>
          );
        })}
      </div>
      {!!drifts.length && (
        <div className="kw-drift-history">
          {drifts.map((d) => (
            <section className="kw-panel" key={d.id}>
              <div className="kw-heading">
                <h2>{d.metric}</h2>
                <span className={`kw-note t-${d.direction === 'better' ? 'ok' : 'warn'}`}>{d.label}</span>
              </div>
              <HistoryChart series={d.series} unit={d.unit} tone={d.direction === 'better' ? 'ok' : 'warn'} />
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
