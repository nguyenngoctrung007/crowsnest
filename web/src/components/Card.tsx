import type { ComponentChildren } from 'preact';

export function Card({ title, actions, children, tone = 'default', class: cls }: {
  title?: ComponentChildren; actions?: ComponentChildren; children: ComponentChildren;
  tone?: 'default' | 'warning' | 'danger'; class?: string;
}) {
  const classes = ['card', tone !== 'default' && `tone-${tone}`, cls].filter(Boolean).join(' ');
  return (
    <section class={classes}>
      {(title != null || actions != null) && (
        <div class="card-head">
          {title != null && <h2 class="card-title">{title}</h2>}
          {actions != null && <div class="card-actions">{actions}</div>}
        </div>
      )}
      <div class="card-body">{children}</div>
    </section>
  );
}
