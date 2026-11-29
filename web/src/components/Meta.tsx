import type { ComponentChildren } from 'preact';
import { ModelBadge } from './ModelBadge.tsx';

// Compatibility alias for the old name.
export { ModelBadge as ModelTag };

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
