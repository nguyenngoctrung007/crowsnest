// Pure geometry (plain .ts so it is unit-testable under Node; Sparkline.tsx re-exports it).
// SVG polyline points for `values` scaled into width x height (max at the top, 1px inset). Flat baseline when
// there is nothing positive to draw. Never emits NaN.
export function sparkPoints(values: number[], width: number, height: number): string {
  const base = height - 1;
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const max = Math.max(0, ...clean);
  if (clean.length === 0) return `0,${base} ${width},${base}`;
  const step = clean.length > 1 ? width / (clean.length - 1) : 0;
  const y = (v: number): number => (max <= 0 ? base : base - (v / max) * (height - 2));
  const pts = clean.map((v, i) => `${round(i * step)},${round(y(v))}`);
  if (clean.length === 1) pts.push(`${width},${round(y(clean[0]!))}`);
  return pts.join(' ');
}

const round = (n: number): number => Math.round(n * 100) / 100;
