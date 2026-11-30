// Hand-written stacked bar chart in SVG. Sizes use SVG attributes only (CSP forbids inline style).
// The viewBox follows the container's measured width, so the chart fills its card at 1:1 scale (no letterboxing,
// no stretched text). Each day is one focusable slot; hover, focus or tap shows a tooltip drawn inside the SVG.
import { useEffect, useRef, useState } from 'preact/hooks';
import { niceTicks, shortDay, tipAria, tipBox, TIP, truncate, type Tip } from '../usageLogic.ts';

export interface Segment { value: number; series: number }
export interface Bar { label: string; segments: Segment[]; tip: Tip }

const H = 240;
const PAD = { top: 10, right: 4, bottom: 26, left: 48 };

// Colour class suffix for a series index; callers can map indices to fixed colours (e.g. one per model family).
export const paletteClass = (i: number): string => `series-${i % 8}`;

export function BarChart({ bars, ariaLabel, formatValue = String, colorOf = paletteClass }: {
  bars: Bar[]; ariaLabel: string; formatValue?: (n: number) => string; colorOf?: (series: number) => string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(640);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { const w = Math.round(el.clientWidth); if (w > 0) setW(w); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const totals = bars.map((b) => b.segments.reduce((a, s) => a + s.value, 0));
  const ticks = niceTicks(Math.max(0, ...totals));
  const max = ticks.at(-1)!;
  const innerW = Math.max(1, W - PAD.left - PAD.right);
  const innerH = H - PAD.top - PAD.bottom;
  const slot = bars.length > 0 ? innerW / bars.length : innerW;
  const barW = Math.max(2, Math.min(40, slot * 0.6));
  const labelEvery = Math.max(1, Math.ceil(bars.length / Math.max(2, Math.floor(innerW / 48))));
  const y = (v: number): number => H - PAD.bottom - (v / max) * innerH;
  const cx = (i: number): number => PAD.left + i * slot + slot / 2;
  const tip = active !== null && bars[active] ? bars[active]!.tip : null;
  const tb = tip ? tipBox(cx(active!), barW, W, PAD.top, tip) : null;

  return (
    <div class="chart-box" ref={box}>
      <svg class="chart" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="group" aria-label={ariaLabel}
        onMouseLeave={() => setActive(null)} onKeyDown={(e) => { if (e.key === 'Escape') setActive(null); }}>
        {ticks.map((t) => (
          <g key={t}>
            <line class="gridline" x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
            <text class="tick" x={PAD.left - 8} y={y(t) + 4} text-anchor="end">{formatValue(t)}</text>
          </g>
        ))}
        <line class="axis" x1={PAD.left} x2={W - PAD.right} y1={y(0)} y2={y(0)} />
        <text class="tick" x={PAD.left - 8} y={y(0) + 4} text-anchor="end">0</text>
        {bars.map((bar, i) => {
          const x = cx(i) - barW / 2;
          let top = y(0);
          return (
            <g key={bar.label} class={`slot${active === i ? ' on' : ''}`} role="img" aria-label={tipAria(bar.tip)}
              tabindex={totals[i]! > 0 ? 0 : undefined}
              onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive((a) => (a === i ? null : a))}
              onClick={() => setActive((a) => (a === i ? null : i))}>
              <rect class="hit" x={PAD.left + i * slot} y={PAD.top} width={slot} height={innerH} rx="4" />
              {bar.segments.filter((s) => s.value > 0).map((s, j) => {
                const h = Math.max(1, (s.value / max) * innerH);
                top -= h;
                return <rect key={j} class={`seg fill-${colorOf(s.series)}`} x={x} y={top} width={barW} height={h} />;
              })}
              {(bars.length - 1 - i) % labelEvery === 0 && (
                <text class="tick" x={cx(i)} y={H - 8} text-anchor="middle">{shortDay(bar.label)}</text>
              )}
            </g>
          );
        })}
        {tip && tb && (
          <g class="tip" pointer-events="none">
            <rect class="tip-bg" x={tb.x} y={tb.y} width={tb.w} height={tb.h} rx="8" />
            <text class="tip-title" x={tb.x + TIP.pad} y={tb.y + TIP.pad + 11}>{tip.title}</text>
            <text class="tip-total" x={tb.x + TIP.pad} y={tb.y + TIP.pad + 11 + TIP.head}>{tip.total}</text>
            {tip.lines.map((l, k) => {
              const ry = tb.y + TIP.pad + 11 + TIP.head * 2 + k * TIP.row;
              return (
                <g key={k}>
                  <rect class={`fill-${colorOf(l.series)}`} x={tb.x + TIP.pad} y={ry - 9} width="9" height="9" rx="2" />
                  <text class="tip-row" x={tb.x + TIP.pad + TIP.swatch} y={ry}>{truncate(l.label, TIP.maxLabel)}</text>
                  <text class="tip-row tip-val" x={tb.x + tb.w - TIP.pad} y={ry} text-anchor="end">{l.value}</text>
                </g>
              );
            })}
          </g>
        )}
      </svg>
    </div>
  );
}
