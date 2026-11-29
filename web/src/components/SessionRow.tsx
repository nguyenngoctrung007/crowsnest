import type { Session } from '../api.ts';
import { baseName, formatStamp, relativeAgo } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { Meta } from './Meta.tsx';
import { ModelBadge } from './ModelBadge.tsx';
import { StatusBadge } from './StatusBadge.tsx';

export const sessionTitle = (s: Session): string => s.name || baseName(s.cwd) || s.id.slice(0, 8);

// Muted start date/time next to a session name; the title tooltip carries the first 8 chars of the id.
export function SessionStamp({ session: s }: { session: Session }) {
  return s.startedAt === null ? null : <span class="muted" title={s.id.slice(0, 8)}>{formatStamp(s.startedAt)}</span>;
}

export function SessionRow({ session: s, now, showDir = true }: { session: Session; now: number; showDir?: boolean }) {
  const dir = baseName(s.cwd);
  const active = s.lastActivityAt ?? s.startedAt;
  return (
    <li class="row">
      <div class="row-main">
        <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
        <a class="row-title" href={sessionHref(s.id)} title={s.id.slice(0, 8)}>{sessionTitle(s)}</a>
        <SessionStamp session={s} />
        <Meta items={[
          showDir && dir !== sessionTitle(s) && dir,
          <ModelBadge model={s.model} />,
          s.status === 'waiting_for_user' && (s.waitingReason ?? 'đang chờ'),
          active !== null && relativeAgo(active, now),
        ]} />
      </div>
    </li>
  );
}
