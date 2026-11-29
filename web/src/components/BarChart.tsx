// Hand-written stacked bar chart in SVG. Sizes use SVG attributes only (CSP forbids inline style).
export interface Segment { value: number; series: number; title: string }
export interface Bar { label: string; segments: Segment[] }

const W = 640;
const H = 220;
const PAD = { top: 8, right: 8, bottom: 28, left: 8 };

export function BarChart({ bars, ariaLabel }: { bars: Bar[]; ariaLabel: string }) {
  const totals = bars.map((b) => b.segments.reduce((a, s) => a + s.value, 0));
  const max = Math.max(1, ...totals);
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const slot = bars.length > 0 ? innerW / bars.length : innerW;
  const barW = Math.max(2, slot * 0.7);
  const labelEvery = Math.max(1, Math.ceil(bars.length / 10));

  return (
    <svg class="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel} preserveAspectRatio="xMidYMid meet">
      {[0.5, 1].map((f) => (
        <line key={f} class="gridline" x1={PAD.left} x2={W - PAD.right} y1={H - PAD.bottom - f * innerH} y2={H - PAD.bottom - f * innerH} />
      ))}
      <line class="axis" x1={PAD.left} x2={W - PAD.right} y1={H - PAD.bottom} y2={H - PAD.bottom} />
      {bars.map((bar, i) => {
        const x = PAD.left + i * slot + (slot - barW) / 2;
        let y = H - PAD.bottom;
        return (
          <g key={bar.label}>
            {bar.segments.filter((s) => s.value > 0).map((s, j) => {
              const h = Math.max(1, (s.value / max) * innerH);
              y -= h;
              return (
                <rect key={j} class={`seg fill-series-${s.series % 8}`} x={x} y={y} width={barW} height={h}>
                  <title>{s.title}</title>
                </rect>
              );
            })}
            {i % labelEvery === 0 && (
              <text class="tick" x={x + barW / 2} y={H - 10} text-anchor="middle">{bar.label.slice(5)}</text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
