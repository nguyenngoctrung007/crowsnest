import { useMemo, useState } from 'preact/hooks';
import type { Conflict, OverviewResp, Session } from '../api.ts';
import { Banner } from '../components/Banner.tsx';
import { Card } from '../components/Card.tsx';
import { JobItem } from '../components/JobItem.tsx';
import { PendingList } from '../components/Pending.tsx';
import { Kpi } from '../components/Kpi.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { SessionRow, SessionStamp, sessionTitle } from '../components/SessionRow.tsx';
import { Sparkline } from '../components/Sparkline.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { countRunningBySession, formatCost, formatTokens, relativeTime } from '../format.ts';
import { sessionHref, useNow, useRefetch } from '../hooks.ts';
import { sharedOverview, useConnection, useLive, useToday } from '../live.ts';
import './overview.css';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const byActivity = (a: Session, b: Session): number => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);

type Activity = OverviewResp['activity'];

// One waiting session. Rendered inside the single polite live region of the overview (no role of its own).
function WaitingBanner({ s, now }: { s: Session; now: number }) {
  const since = s.lastActivityAt ?? s.startedAt;
  const waited = since === null ? null : relativeTime(since, now);
  return (
    <Banner tone="warning" live={false}>
      <div class="waiting-row">
        <StatusBadge status="waiting_for_user" inferred={s.statusSource === 'inferred'} />
        <div class="waiting-main">
          <span class="waiting-title">
            <a class="waiting-name ellipsis" href={sessionHref(s.id)} title={sessionTitle(s)}>{sessionTitle(s)}</a>
            <SessionStamp session={s} />
          </span>
          <span class="waiting-reason ellipsis" title={s.waitingReason ?? undefined}>{s.waitingReason ?? 'đang chờ bạn'}</span>
        </div>
        <div class="waiting-side">
          {waited !== null && <span class="waiting-time">{waited === 'vừa xong' ? 'vừa mới chờ' : `chờ ${waited}`}</span>}
          <ModelBadge model={s.model} />
        </div>
      </div>
    </Banner>
  );
}

function WorkingCard({ s, activity, counts }: {
  s: Session; activity: Activity[string] | undefined; counts: { subagents: number; commands: number } | undefined;
}) {
  const parts = [
    counts && counts.subagents > 0 && `${counts.subagents} subagent`,
    counts && counts.commands > 0 && `${counts.commands} lệnh nền`,
  ].filter(Boolean);
  return (
    <article class="card interactive session-card">
      <div class="session-card-head">
        <a class="session-card-title ellipsis" href={sessionHref(s.id)} title={`${sessionTitle(s)} (${s.id.slice(0, 8)})`}>{sessionTitle(s)}</a>
        <ModelBadge model={s.model} />
      </div>
      <div class="session-card-status">
        <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
        <SessionStamp session={s} />
        {activity && activity.burnRate > 0 && (
          <span class="session-card-rate">{formatTokens(activity.burnRate)}<span class="muted">/giờ</span></span>
        )}
      </div>
      <Sparkline values={activity?.buckets ?? []} label="Token mỗi phút trong 60 phút qua" width={240} height={36} />
      <div class="session-card-foot">{parts.length > 0 ? parts.join(' · ') : 'Không có job nền'}</div>
    </article>
  );
}

// All directory conflicts in one compact card (one banner each was louder than the waiting sessions).
function ConflictCard({ conflicts, sessions }: { conflicts: Conflict[]; sessions: Map<string, Session> }) {
  const high = conflicts.some((c) => c.level === 'high');
  return (
    <Card tone={high ? 'warning' : 'default'} class="conflicts" title={<>Trùng thư mục <span class="count">{conflicts.length}</span></>}>
      <ul class="list">
        {conflicts.map((c, i) => (
          <li key={i} class="row conflict-row">
            <span class={c.level === 'high' ? 'chip conflict-high' : 'chip'}>{c.level === 'high' ? 'Cùng thư mục' : 'Cùng repo, khác worktree'}</span>
            <span class="conflict-sessions">
              {c.sessionIds.map((id, j) => {
                const s = sessions.get(id);
                return (
                  <span key={id}>
                    {j > 0 && <span class="sep" aria-hidden="true"> · </span>}
                    <a href={sessionHref(id)}>{s ? sessionTitle(s) : id.slice(0, 8)}</a>
                  </span>
                );
              })}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function Overview() {
  const store = useLive();
  const { resyncs } = useConnection();
  const now = useNow();
  const t = useToday();
  const [summary, setSummary] = useState<Pick<OverviewResp, 'conflicts' | 'activity'> | null>(null);

  const error = useRefetch(async (signal) => {
    const r = await sharedOverview();
    if (signal.aborted) return;
    store.seedSessions(r.sessions);
    store.seedJobs(r.jobs);
    setSummary({ conflicts: r.conflicts, activity: r.activity });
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
      recent: interactive.filter((s) => {
        const at = s.endedAt ?? s.lastActivityAt ?? 0;
        return s.status === 'ended' && at < now - HOUR && at >= now - DAY;
      }).sort(byActivity),
      automated: all.filter((s) => s.mode === 'automated' && s.status !== 'ended').sort(byActivity),
    };
  }, [store.version, now]);

  const jobs = [...store.jobs.values()]
    .filter((j) => j.status === 'running' || (j.status === 'failed' && (j.endedAt ?? j.startedAt ?? 0) >= now - HOUR))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const running = jobs.filter((j) => j.status === 'running').length;
  const failed = jobs.length - running;
  const counts = countRunningBySession(jobs);
  const calm = [...groups.idle, ...groups.ended];
  const empty = groups.waiting.length + groups.working.length + calm.length + groups.recent.length + groups.automated.length === 0;
  const conflicts = summary?.conflicts ?? [];

  return (
    <div class="overview">
      <h1 class="sr-only">Tổng quan</h1>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}

      <PendingList titles={(id) => { const s = store.sessions.get(id); return s ? sessionTitle(s) : id.slice(0, 8); }} />

      <div class="waiting-list" role="status" aria-live="polite">
        {groups.waiting.map((s) => <WaitingBanner key={s.id} s={s} now={now} />)}
      </div>

      <div class="kpi-row">
        <Kpi label="Token hôm nay" value={t ? formatTokens(t.headline) : '—'}
          sub={t ? (t.costUsd === null ? 'chưa có giá' : `${formatCost(t.costUsd)} ước tính`) : 'Đang tải…'} />
        <Kpi label="Cache đọc hôm nay" value={t ? formatTokens(t.cacheRead) : '—'}
          sub={t && t.costUsd !== null && t.unpricedTokens > 0 ? `${formatTokens(t.unpricedTokens)} token chưa có giá` : 'tính riêng'} />
        <Kpi label="Job đang chạy" value={running} sub={failed > 0 ? `${failed} lỗi trong 1 giờ qua` : 'không có lỗi gần đây'} />
        <Kpi label="Session rảnh" value={groups.idle.length}
          sub={`${groups.working.length} đang làm · ${groups.waiting.length} chờ bạn`} />
      </div>

      {empty && !error && (
        <Card>
          <div class="empty-state">
            {summary ? (
              <>
                <p class="empty-title">Chưa có session nào đang chạy</p>
                <p class="muted">Mở một phiên Claude Code để thấy nó ở đây. Nếu vẫn trống, chạy <code>crowsnest hooks install</code> rồi khởi động lại phiên.</p>
              </>
            ) : <p class="muted">Đang tải…</p>}
          </div>
        </Card>
      )}

      {groups.working.length > 0 && (
        <section aria-labelledby="ov-working">
          <h2 class="section-title" id="ov-working">Đang làm <span class="count">{groups.working.length}</span></h2>
          <div class={groups.working.length <= 4 ? 'grid-cards fit' : 'grid-cards'}>
            {groups.working.map((s) => <WorkingCard key={s.id} s={s} activity={summary?.activity[s.id]} counts={counts.get(s.id)} />)}
          </div>
        </section>
      )}

      {conflicts.length > 0 && <ConflictCard conflicts={conflicts} sessions={store.sessions} />}

      {calm.length > 0 && (
        <Card title={<>Rảnh &amp; vừa dừng <span class="count">{calm.length}</span></>}>
          <ul class="list">{calm.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
        </Card>
      )}

      {groups.recent.length > 0 && (
        <details class="card auto-group" open={groups.recent.length <= 5}>
          <summary><h2 class="inline card-title">Gần đây (24 giờ) <span class="count">{groups.recent.length}</span></h2></summary>
          <ul class="list">{groups.recent.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
        </details>
      )}

      {groups.automated.length > 0 && (
        <details class="card auto-group">
          <summary><h2 class="inline card-title">Tự động <span class="count">{groups.automated.length}</span></h2></summary>
          <ul class="list">{groups.automated.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
        </details>
      )}

      <Card title={<>Job nền <span class="count">{running} đang chạy{failed > 0 ? ` · ${failed} lỗi gần đây` : ''}</span></>}>
        {jobs.length === 0 ? <p class="muted">Không có job nào.</p> : (
          <ul class="list">
            {jobs.map((j) => {
              const s = store.sessions.get(j.sessionId);
              return <JobItem key={j.id} job={j} now={now} sessionLabel={s ? sessionTitle(s) : j.sessionId.slice(0, 8)} />;
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
