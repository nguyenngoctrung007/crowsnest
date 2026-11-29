import type { ComponentChildren } from 'preact';

export function Banner({ tone, children }: { tone: 'warning' | 'danger' | 'info'; children: ComponentChildren }) {
  return <div class={`banner tone-${tone}`} role="status">{children}</div>;
}
