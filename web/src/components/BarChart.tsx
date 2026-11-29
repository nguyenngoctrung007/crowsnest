// Hand-written stacked bar chart in SVG. Sizes use SVG attributes only (CSP forbids inline style).
// The viewBox follows the container's measured width, so the chart fills its card at 1:1 scale (no letterboxing,
// no stretched text).
import { useEffect, useRef, useState } from 'preact/hooks';

export interface Segment { value: number; series: number; title: string }
export interface Bar { label: string; segments: Segment[] }

const H = 220;
const PAD = { top: 10, right: 4, bottom: 26, left: 44 };

export function BarChart({ bars, ariaLabel, formatValue = String }: {
  bars: Bar[]; ariaLabel: string; formatValue?: (n: number) => string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { const w = Math.round(el.clientWidth); if (w > 0) setW(w); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const totals = bars.map((b) => b.segments.reduce((a, s) => a + s.value, 0));
  const max = Math.max(1, ...totals);
  const innerW = Math.max(1, W - PAD.left - PAD.right);
  const innerH = H - PAD.top - PAD.bottom;
  const slot = bars.length > 0 ? innerW / bars.length : innerW;
  const barW = Math.max(2, Math.min(48, slot * 0.62));
  const labelEvery = Math.max(1, Math.ceil(bars.length / Math.max(2, Math.floor(innerW / 56))));
  const y = (f: number): number => H - PAD.bottom - f * innerH;

  return (
    <div class="chart-box" ref={box}>
      <svg class="chart" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={ariaLabel}>
        {[0.5, 1].map((f) => (
          <g key={f}>
            <line class="gridline" x1={PAD.left} x2={W - PAD.right} y1={y(f)} y2={y(f)} />
            <text class="tick" x={PAD.left - 8} y={y(f) + 3} text-anchor="end">{formatValue(max * f)}</text>
          </g>
        ))}
        <line class="axis" x1={PAD.left} x2={W - PAD.right} y1={y(0)} y2={y(0)} />
        <text class="tick" x={PAD.left - 8} y={y(0) + 3} text-anchor="end">0</text>
        {bars.map((bar, i) => {
          const x = PAD.left + i * slot + (slot - barW) / 2;
          let top = y(0);
          return (
            <g key={bar.label}>
              {bar.segments.filter((s) => s.value > 0).map((s, j) => {
                const h = Math.max(1, (s.value / max) * innerH);
                top -= h;
                return (
                  <rect key={j} class={`seg fill-series-${s.series % 8}`} x={x} y={top} width={barW} height={h}>
                    <title>{s.title}</title>
                  </rect>
                );
              })}
              {(bars.length - 1 - i) % labelEvery === 0 && (
                <text class="tick" x={x + barW / 2} y={H - 8} text-anchor="middle">{`${bar.label.slice(8, 10)}/${bar.label.slice(5, 7)}`}</text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
