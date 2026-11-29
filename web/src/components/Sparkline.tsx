import { sparkPoints } from './sparkPoints.ts';

export { sparkPoints };

export function Sparkline({ values, label, width = 120, height = 28 }: { values: number[]; label: string; width?: number; height?: number }) {
  const points = sparkPoints(values, width, height);
  return (
    <svg class="spark" role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
      <polygon class="spark-area" points={`0,${height} ${points} ${width},${height}`} />
      <polyline class="spark-line" points={points} />
    </svg>
  );
}
