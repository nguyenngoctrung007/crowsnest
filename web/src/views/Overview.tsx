import { useMemo, useState } from 'preact/hooks';
import { fetchOverview, type Conflict, type OverviewResp, type Session } from '../api.ts';
import { JobItem } from '../components/JobItem.tsx';
import { SessionRow, sessionTitle } from '../components/SessionRow.tsx';
import { formatCost, formatTokens } from '../format.ts';
import { sessionHref, useNow, useRefetch } from '../hooks.ts';
import { useConnection, useLive } from '../live.ts';

const HOUR = 3_600_000;
const byActivity = (a: Session, b: Session): number => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);

function Group({ title, sessions, now }: { title: string; sessions: Session[]; now: number }) {
  if (sessions.length === 0) return null;
  return (
    <section class="group">
      <h2>{title} <span class="count">({sessions.length})</span></h2>
      <ul class="list">{sessions.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
    </section>
  );
}

function ConflictBanner({ conflicts, sessions }: { conflicts: Conflict[]; sessions: Map<string, Session> }) {
  if (conflicts.length === 0) return null;
  return (
    <section class="banner" role="alert" aria-label="Cảnh báo trùng repo">
      <h2>Cảnh báo trùng repo</h2>
      <ul>
        {conflicts.map((c, i) => (
          <li key={i}>
            <strong>{c.level === 'high' ? 'Cùng thư mục' : 'Cùng repo, khác worktree'}:</strong>{' '}
            {c.sessionIds.map((id, j) => {
              const s = sessions.get(id);
              return <span key={id}>{j > 0 && ', '}<a href={sessionHref(id)}>{s ? sessionTitle(s) : id.slice(0, 8)}</a></span>;
            })}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Overview() {
  const store = useLive();
  const { resyncs } = useConnection();
  const now = useNow();
  const [summary, setSummary] = useState<Pick<OverviewResp, 'today' | 'conflicts'> | null>(null);

  const error = useRefetch(async (signal) => {
    const r = await fetchOverview(signal);
    store.seedSessions(r.sessions);
    store.seedJobs(r.jobs);
    setSummary({ today: r.today, conflicts: r.conflicts });
  }, [resyncs, store.summaryVersion], 5000, true);

  const groups = useMemo(() => {
    const all = [...store.sessions.values()];
    const interactive = all.filter((s) => s.mode === 'interactive');
    const pick = (st: string) => interactive.filter((s) => s.status === st).sort(byActivity);
    return {
      waiting: pick('waiting_for_user'),
      working: pick('working'),
      idle: [...pick('idle'), ...pick('unknown')],
      ended: interactive.filter((s) => s.status === 'ended' && (s.endedAt ?? s.lastActivityAt ?? 0) >= now - HOUR).sort(byActivity),
      automated: all.filter((s) => s.mode === 'automated' && s.status !== 'ended').sort(byActivity),
    };
  }, [store.version, now]);

  const jobs = [...store.jobs.values()]
    .filter((j) => j.status === 'running' || (j.status === 'failed' && (j.endedAt ?? j.startedAt ?? 0) >= now - HOUR))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const running = jobs.filter((j) => j.status === 'running').length;
  const failed = jobs.length - running;
  const empty = store.sessions.size === 0;

  return (
    <div>
      <h1 class="sr-only">Tổng quan</h1>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      {summary && <ConflictBanner conflicts={summary.conflicts} sessions={store.sessions} />}
      <Group title="Đang chờ bạn" sessions={groups.waiting} now={now} />
      <Group title="Đang làm" sessions={groups.working} now={now} />
      <Group title="Rảnh" sessions={groups.idle} now={now} />
      <Group title="Vừa dừng" sessions={groups.ended} now={now} />
      {empty && !error && <p class="muted">{summary ? 'Chưa có session nào.' : 'Đang tải…'}</p>}
      {groups.automated.length > 0 && (
        <details class="group">
          <summary><h2 class="inline">Tự động <span class="count">({groups.automated.length})</span></h2></summary>
          <ul class="list">{groups.automated.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
        </details>
      )}
      <section class="strip" aria-label="Job nền">
        <h2>Job nền</h2>
        <p>{running} đang chạy · {failed} lỗi gần đây</p>
        {jobs.length > 0 && (
          <ul class="list">
            {jobs.map((j) => {
              const s = store.sessions.get(j.sessionId);
              return <JobItem key={j.id} job={j} now={now} sessionLabel={s ? sessionTitle(s) : j.sessionId.slice(0, 8)} />;
            })}
          </ul>
        )}
      </section>
      <section class="strip" aria-label="Hôm nay">
        <h2>Hôm nay</h2>
        {summary ? (
          <p>
            <strong>{formatTokens(summary.today.headline)} token</strong>
            {' · '}
            <span title="Giá API theo bảng giá cấu hình">{summary.today.costUsd === null ? '—' : `${formatCost(summary.today.costUsd)} ước tính`}</span>
            {' · '}
            <span class="muted">cache đọc {formatTokens(summary.today.cacheRead)}</span>
            {summary.today.costUsd !== null && summary.today.unpricedTokens > 0 && (
              <span class="muted"> · {formatTokens(summary.today.unpricedTokens)} token chưa có giá</span>
            )}
          </p>
        ) : <p class="muted">Đang tải…</p>}
      </section>
    </div>
  );
}
