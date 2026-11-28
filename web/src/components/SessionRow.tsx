import type { Session } from '../api.ts';
import { baseName, relativeAgo } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { Meta, ModelTag } from './Meta.tsx';
import { StatusBadge } from './StatusBadge.tsx';

export const sessionTitle = (s: Session): string => s.name || baseName(s.cwd) || s.id.slice(0, 8);

export function SessionRow({ session: s, now, showDir = true }: { session: Session; now: number; showDir?: boolean }) {
  const dir = baseName(s.cwd);
  const active = s.lastActivityAt ?? s.startedAt;
  return (
    <li class="row">
      <div class="row-main">
        <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
        <a class="row-title" href={sessionHref(s.id)}>{sessionTitle(s)}</a>
        <Meta items={[
          showDir && dir !== sessionTitle(s) && dir,
          <ModelTag model={s.model} />,
          s.status === 'waiting_for_user' && (s.waitingReason ?? 'đang chờ'),
          active !== null && relativeAgo(active, now),
        ]} />
      </div>
    </li>
  );
}
