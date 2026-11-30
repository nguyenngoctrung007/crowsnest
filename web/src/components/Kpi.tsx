import type { ComponentChildren } from 'preact';

export function Kpi({ label, value, sub }: { label: ComponentChildren; value: ComponentChildren; sub?: ComponentChildren }) {
  return (
    <div class="kpi">
      <div class="kpi-label">{label}</div>
      <div class="kpi-value">{value}</div>
      {sub !== undefined && <div class="kpi-sub">{sub}</div>}
    </div>
  );
}
