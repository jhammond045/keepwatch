import { useId } from 'react';
import type { Band } from '../lib/historyRange';
import type { RingTone } from './Ring';

const TONE_COLOR: Record<RingTone, string> = {
  ok: 'var(--green)',
  warn: 'var(--amber)',
  crit: 'var(--bad)',
  sky: 'var(--blue)',
  ai: 'var(--violet)',
};

interface TrendProps {
  values: (number | null)[];
  width?: number;
  height?: number;
  tone?: RingTone;
  base?: number | null;
  min?: number | null;
  max?: number | null;
  dot?: boolean;
  className?: string;
  /** Lowest and highest sample behind each point, drawn as a faint band around the line. */
  band?: Band;
}

export function Trend({
  values,
  width = 180,
  height = 68,
  tone = 'warn',
  base = null,
  min = null,
  max = null,
  dot = true,
  className = '',
  band,
}: TrendProps) {
  const uid = useId().replace(/:/g, '');
  const numeric = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (numeric.length === 0) {
    return (
      <svg
        className={`trend ${className}`.trim()}
        width={width}
        height={height}
        preserveAspectRatio="none"
        viewBox={`0 0 ${width} ${height}`}
        aria-hidden="true"
      >
        <line
          x1={6}
          y1={height / 2}
          x2={width - 6}
          y2={height / 2}
          stroke="var(--track)"
          strokeWidth={2}
          strokeDasharray="3 4"
        />
      </svg>
    );
  }

  const pad = 5;
  const extremes = [...(band?.min ?? []), ...(band?.max ?? [])].filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  const lo = min ?? Math.min(...numeric, ...extremes, base ?? Number.POSITIVE_INFINITY);
  const hi = max ?? Math.max(...numeric, ...extremes, base ?? Number.NEGATIVE_INFINITY);
  const span = hi - lo || 1;
  const count = values.length;

  const toX = (i: number) => pad + (i * (width - pad * 2)) / Math.max(count - 1, 1);
  const toY = (v: number) => (hi === lo ? height / 2 : height - pad - ((v - lo) / span) * (height - pad * 2));

  // A missing sample breaks the line. Do not connect readings across an outage.
  const segments: { start: number; end: number; lastY: number; path: string }[] = [];
  let segment: (typeof segments)[number] | undefined;
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      segment = undefined;
      return;
    }
    const x = toX(i);
    const y = toY(v);
    const point = `${x.toFixed(1)} ${y.toFixed(1)}`;
    if (!segment) {
      segment = { start: x, end: x, lastY: y, path: `M${point}` };
      segments.push(segment);
    } else {
      segment.path += ` L${point}`;
      segment.end = x;
      segment.lastY = y;
    }
  });
  const last = segments.at(-1);
  if (!last) return null;
  // The band breaks at gaps like the line: upper edge left to right, lower edge back.
  const bands: string[] = [];
  let upper: string[] = [];
  let lower: string[] = [];
  const closeBand = () => {
    if (upper.length) bands.push(`M${upper.join(' L')} L${lower.reverse().join(' L')} Z`);
    upper = [];
    lower = [];
  };
  values.forEach((_, i) => {
    const low = band?.min[i];
    const high = band?.max[i];
    if (low == null || high == null || !Number.isFinite(low) || !Number.isFinite(high)) {
      closeBand();
      return;
    }
    const x = toX(i).toFixed(1);
    upper.push(`${x} ${toY(high).toFixed(1)}`);
    lower.push(`${x} ${toY(low).toFixed(1)}`);
  });
  closeBand();
  const line = segments.map((s) => s.path).join(' ');
  const area = segments.map((s) => `${s.path} L${s.end} ${height} L${s.start} ${height} Z`).join(' ');
  const col = TONE_COLOR[tone];

  return (
    <svg
      className={`trend ${className}`.trim()}
      width={width}
      height={height}
      preserveAspectRatio="none"
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={uid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={col} stopOpacity={0.26} />
          <stop offset="1" stopColor={col} stopOpacity={0} />
        </linearGradient>
      </defs>
      {base !== null && <path className="base" d={`M${pad} ${toY(base).toFixed(1)} H${width - pad}`} />}
      {bands.length ? (
        <path className="band" d={bands.join(' ')} fill={col} fillOpacity={0.16} />
      ) : (
        <path className="fill" d={area} fill={`url(#${uid})`} />
      )}
      <path className="line" d={line} stroke={col} vectorEffect="non-scaling-stroke" />
      {segments
        .filter((s) => s.start === s.end)
        .map((s) => (
          <circle key={s.start} cx={s.start} cy={s.lastY} r={3} fill={col} />
        ))}
      {dot && (
        <circle
          className="dot"
          cx={last.end}
          cy={last.lastY}
          r={4.2}
          fill="var(--paper)"
          stroke={col}
          strokeWidth={2.5}
        />
      )}
    </svg>
  );
}
