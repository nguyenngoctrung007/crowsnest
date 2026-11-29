import { sparkPoints } from './sparkPoints.ts';

export { sparkPoints };

// Stretches to the width of its container (preserveAspectRatio="none"); the stroke keeps its width when scaled.
export function Sparkline({ values, label, width = 120, height = 28 }: { values: number[]; label: string; width?: number; height?: number }) {
  const points = sparkPoints(values, width, height);
  return (
    <svg class="spark" role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} height={height} preserveAspectRatio="none">
      <polygon class="spark-area" points={`0,${height} ${points} ${width},${height}`} />
      <polyline class="spark-line" points={points} vector-effect="non-scaling-stroke" />
    </svg>
  );
}
