import type { ComponentChildren } from 'preact';
import { modelLabel } from '../format.ts';

// Items joined with " · ", skipping empty ones.
export function Meta({ items }: { items: (ComponentChildren | null | undefined | false | '')[] }) {
  const shown = items.filter((x) => x !== null && x !== undefined && x !== false && x !== '');
  return (
    <span class="meta">
      {shown.map((x, i) => (
        <span key={i}>
          {i > 0 && <span class="sep" aria-hidden="true"> · </span>}
          {x}
        </span>
      ))}
    </span>
  );
}

// Short model label with the full id in a tooltip.
export function ModelTag({ model }: { model: string | null }) {
  if (!model) return null;
  return <span class="model" title={model}>{modelLabel(model)}</span>;
}
