import { useEffect, useMemo, useState } from 'preact/hooks';
import { fetchOverview, type Conflict, type OverviewResp, type Session } from '../api.ts';
import { Banner } from '../components/Banner.tsx';
import { Card } from '../components/Card.tsx';
import { JobItem } from '../components/JobItem.tsx';
import { Kpi } from '../components/Kpi.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { SessionRow, SessionStamp, sessionTitle } from '../components/SessionRow.tsx';
import { Sparkline } from '../components/Sparkline.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { countRunningBySession, formatCost, formatTokens, relativeTime } from '../format.ts';
import { sessionHref, useNow, useRefetch } from '../hooks.ts';
import { useConnection, useLive } from '../live.ts';
import './overview.css';

const HOUR = 3_600_000;
const byActivity = (a: Session, b: Session): number => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);

type Today = OverviewResp['today'];
type Activity = OverviewResp['activity'];

// Today's totals shared with the topbar (main.tsx) without a second fetch.
let todayValue: Today | null = null;
const todayListeners = new Set<() => void>();
function publishToday(t: Today): void { todayValue = t; todayListeners.forEach((l) => l()); }
export function useToday(): Today | null {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = (): void => bump((n) => n + 1);
    todayListeners.add(l);
    return () => { todayListeners.delete(l); };
  }, []);
  return todayValue;
}

function WaitingBanner({ s, now }: { s: Session; now: number }) {
  const since = s.lastActivityAt ?? s.startedAt;
  const waited = since === null ? null : relativeTime(since, now);
  return (
    <Banner tone="warning">
      <div class="waiting-row">
        <StatusBadge status="waiting_for_user" inferred={s.statusSource === 'inferred'} />
        <a class="waiting-name ellipsis" href={sessionHref(s.id)} title={sessionTitle(s)}>{sessionTitle(s)}</a>
        <SessionStamp session={s} />
        <span class="waiting-reason ellipsis" title={s.waitingReason ?? undefined}>{s.waitingReason ?? 'đang chờ bạn'}</span>
        {waited !== null && <span class="waiting-time">{waited === 'vừa xong' ? 'vừa mới chờ' : `chờ ${waited}`}</span>}
        <span class="waiting-model"><ModelBadge model={s.model} /></span>
      </div>
    </Banner>
  );
}

function WorkingCard({ s, activity, counts }: {
  s: Session; activity: Activity[string] | undefined; counts: { subagents: number; commands: number } | undefined;
}) {
  const parts = [
    counts && counts.subagents > 0 && `${counts.subagents} subagent`,
    counts && counts.commands > 0 && `${counts.commands} job`,
  ].filter(Boolean);
  return (
    <article class="card interactive session-card">
      <div class="session-card-head">
        <a class="session-card-title ellipsis" href={sessionHref(s.id)} title={`${sessionTitle(s)} (${s.id.slice(0, 8)})`}>{sessionTitle(s)}</a>
        <SessionStamp session={s} />
        <span class="session-card-model"><ModelBadge model={s.model} /></span>
      </div>
      <div class="session-card-status">
        <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
        {activity && activity.burnRate > 0 && <span class="muted num">{formatTokens(activity.burnRate)}/giờ</span>}
      </div>
      {activity && <Sparkline values={activity.buckets} label="Hoạt động 60 phút" width={240} height={32} />}
      <div class="meta">{parts.length > 0 ? parts.join(' · ') : 'Không có job nền'}</div>
    </article>
  );
}

function ConflictBanners({ conflicts, sessions }: { conflicts: Conflict[]; sessions: Map<string, Session> }) {
  return (
    <>
      {conflicts.map((c, i) => (
        <Banner key={i} tone="warning">
          <strong>{c.level === 'high' ? 'Trùng thư mục' : 'Trùng repo, khác worktree'}:</strong>{' '}
          {c.sessionIds.map((id, j) => {
            const s = sessions.get(id);
            return <span key={id}>{j > 0 && ', '}<a href={sessionHref(id)}>{s ? sessionTitle(s) : id.slice(0, 8)}</a></span>;
          })}
        </Banner>
      ))}
    </>
  );
}

export function Overview() {
  const store = useLive();
  const { resyncs } = useConnection();
  const now = useNow();
  const [summary, setSummary] = useState<Pick<OverviewResp, 'today' | 'conflicts' | 'activity'> | null>(null);

  const error = useRefetch(async (signal) => {
    const r = await fetchOverview(signal);
    store.seedSessions(r.sessions);
    store.seedJobs(r.jobs);
    setSummary({ today: r.today, conflicts: r.conflicts, activity: r.activity });
    publishToday(r.today);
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
  const counts = countRunningBySession(jobs);
  const calm = [...groups.idle, ...groups.ended];
  const t = summary?.today;
  const empty = groups.waiting.length + groups.working.length + calm.length + groups.automated.length === 0;

  return (
    <div class="overview">
      <h1 class="sr-only">Tổng quan</h1>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}

      {groups.waiting.map((s) => <WaitingBanner key={s.id} s={s} now={now} />)}

      <div class="kpi-row">
        <Kpi label="Token hôm nay" value={t ? formatTokens(t.headline) : '—'}
          sub={t ? (t.costUsd === null ? '—' : `${formatCost(t.costUsd)} ước tính`) : 'Đang tải…'} />
        <Kpi label="Cache đọc" value={t ? formatTokens(t.cacheRead) : '—'}
          sub={t && t.costUsd !== null && t.unpricedTokens > 0 ? `${formatTokens(t.unpricedTokens)} token chưa có giá` : undefined} />
        <Kpi label="Job đang chạy" value={running} />
        <Kpi label="Session rảnh" value={groups.idle.length} />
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
        <section class="stack" aria-label="Đang làm">
          <h2 class="section-title">Đang làm <span class="count">({groups.working.length})</span></h2>
          <div class="grid-cards">
            {groups.working.map((s) => <WorkingCard key={s.id} s={s} activity={summary?.activity[s.id]} counts={counts.get(s.id)} />)}
          </div>
        </section>
      )}

      {summary && <ConflictBanners conflicts={summary.conflicts} sessions={store.sessions} />}

      {calm.length > 0 && (
        <Card title={<>Rảnh &amp; vừa dừng <span class="count">({calm.length})</span></>}>
          <ul class="list">{calm.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
        </Card>
      )}

      {groups.automated.length > 0 && (
        <details class="card auto-group">
          <summary><h2 class="inline card-title">Tự động <span class="count">({groups.automated.length})</span></h2></summary>
          <ul class="list">{groups.automated.map((s) => <SessionRow key={s.id} session={s} now={now} />)}</ul>
        </details>
      )}

      <Card title={<>Job nền <span class="count">({running} đang chạy · {jobs.length - running} lỗi gần đây)</span></>}>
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
