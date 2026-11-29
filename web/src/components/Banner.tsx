import type { ComponentChildren } from 'preact';

// `live` (default true) makes the banner its own polite status region. Pass live={false} when several banners sit
// inside one shared live container, so each update is not announced once per banner.
export function Banner({ tone, live = true, children }: {
  tone: 'warning' | 'danger' | 'info'; live?: boolean; children: ComponentChildren;
}) {
  return <div class={`banner tone-${tone}`} role={live ? 'status' : undefined}>{children}</div>;
}
