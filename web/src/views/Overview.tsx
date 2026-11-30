import { useMemo, useState } from 'preact/hooks';
import { fetchUsage, fetchWorkspaces, type OverviewResp, type Session } from '../api.ts';
import { Banner } from '../components/Banner.tsx';
import { Card } from '../components/Card.tsx';
import { JobItem } from '../components/JobItem.tsx';
import { PendingList } from '../components/Pending.tsx';
import { Kpi } from '../components/Kpi.tsx';
import { Meta } from '../components/Meta.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { SessionStamp, sessionTitle } from '../components/SessionRow.tsx';
import { Sparkline } from '../components/Sparkline.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { baseName, countRunningBySession, formatCost, formatTokens, relativeAgo } from '../format.ts';
import { sessionHref, useNow, useRefetch } from '../hooks.ts';
import { sharedOverview, useConnection, useControl, useLive, useToday } from '../live.ts';
import {
  activityLine, bannerSessions, dayCompare, dayCompareText, formatHm, jobStats, repoName, splitCalm, statusCounts, DAY,
  type LastEvent,
} from '../overviewLogic.ts';
import { startOfDay } from '../usageLogic.ts';
import './overview.css';

const byActivity = (a: Session, b: Session): number => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);

type Activity = OverviewResp['activity'];

// Repo name, dimmed when it only repeats the session title.
function Repo({ repo, title }: { repo: string; title: string }) {
  if (repo === '') return null;
  return <span class={repo === title ? 'repo dim' : 'repo'} title={repo}>{repo}</span>;
}

// One waiting session. Rendered inside the single polite live region of the overview (no role of its own).
function WaitingBanner({ s, repo, now }: { s: Session; repo: string; now: number }) {
  const since = s.lastActivityAt ?? s.startedAt;
  const waited = since === null ? null : relativeAgo(since, now).replace(' trước', '');
  return (
    <Banner tone="warning" live={false}>
      <div class="waiting-row">
        <StatusBadge status="waiting_for_user" inferred={s.statusSource === 'inferred'} />
        <div class="waiting-main">
          <span class="waiting-title">
            <a class="waiting-name ellipsis" href={sessionHref(s.id)} title={sessionTitle(s)}>{sessionTitle(s)}</a>
            <Repo repo={repo} title={sessionTitle(s)} />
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

function ActivityRow({ ev }: { ev: LastEvent | undefined }) {
  const a = activityLine(ev);
  if (a.kind === 'none') return <div class="activity none" title={a.title}>{a.label}</div>;
  return (
    <div class="activity" title={a.title}>
      <span class={a.kind === 'tool' ? 'activity-tool' : 'activity-who'}>{a.label}</span>
      {a.snippet !== '' && <span class={a.mono ? 'activity-text mono' : 'activity-text'}>{a.snippet}</span>}
    </div>
  );
}

function WorkingCard({ s, repo, now, activity, last, counts }: {
  s: Session; repo: string; now: number; activity: Activity[string] | undefined; last: LastEvent | undefined;
  counts: { subagents: number; commands: number } | undefined;
}) {
  const parts = [
    counts && counts.subagents > 0 && `${counts.subagents} subagent`,
    counts && counts.commands > 0 && `${counts.commands} lệnh nền`,
  ].filter(Boolean);
  const title = sessionTitle(s);
  return (
    <a class="card interactive session-card" href={sessionHref(s.id)} title={`${title} (${s.id.slice(0, 8)})`}>
      <div class="session-card-head">
        <span class="session-card-title ellipsis">{title}</span>
        <ModelBadge model={s.model} />
      </div>
      <Meta items={[repo !== '' && repo, s.startedAt !== null && `bắt đầu ${formatHm(s.startedAt)}`, s.startedAt !== null && relativeAgo(s.startedAt, now)]} />
      <ActivityRow ev={last} />
      <div class="session-card-spark">
        <Sparkline values={activity?.buckets ?? []} label="Token mỗi phút trong 60 phút qua" width={240} height={32} />
        <span class="session-card-rate">
          {activity && activity.burnRate > 0 ? <>{formatTokens(activity.burnRate)}<span class="muted"> token/giờ</span></> : <span class="muted">chưa có token</span>}
        </span>
      </div>
      {parts.length > 0 && <div class="session-card-foot">{parts.join(' · ')}</div>}
    </a>
  );
}

// Idle or stopped session: status | name | repo | time | model (a compact two-line card on mobile).
function SessionLine({ s, repo, now }: { s: Session; repo: string; now: number }) {
  const title = sessionTitle(s);
  const at = s.status === 'ended' ? (s.endedAt ?? s.lastActivityAt) : (s.lastActivityAt ?? s.startedAt);
  return (
    <li class="ov-line">
      <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
      <a class="row-title ellipsis ov-line-name" href={sessionHref(s.id)} title={`${title} (${s.id.slice(0, 8)})`}>{title}</a>
      <span class="ov-line-sub">
        <span class="ov-line-stamp"><SessionStamp session={s} /></span>
        <span class="ov-line-repo"><Repo repo={repo} title={title} /></span>
      </span>
      <span class="ov-line-time stamp">{at !== null && at !== undefined ? relativeAgo(at, now) : ''}</span>
      <span class="ov-line-model"><ModelBadge model={s.model} /></span>
    </li>
  );
}

function SessionList({ list, repoOf, now }: { list: Session[]; repoOf: (s: Session) => string; now: number }) {
  return <ul class="list ov-list">{list.map((s) => <SessionLine key={s.id} s={s} repo={repoOf(s)} now={now} />)}</ul>;
}

export function Overview() {
  const store = useLive();
  const { resyncs } = useConnection();
  const now = useNow();
  const t = useToday();
  const control = useControl();
  const [summary, setSummary] = useState<Pick<OverviewResp, 'conflicts' | 'activity'> | null>(null);
  const [yesterday, setYesterday] = useState<number | null>(null);
  const day = startOfDay(now);

  const error = useRefetch(async (signal) => {
    const [r, w] = await Promise.all([sharedOverview(), fetchWorkspaces(signal).catch(() => null)]);
    if (signal.aborted) return;
    store.seedSessions(r.sessions);
    store.seedJobs(r.jobs);
    store.seedLastEvents(r.lastEvent ?? {});
    if (w) store.seedWorkspaces(w.workspaces);
    setSummary({ conflicts: r.conflicts, activity: r.activity });
  }, [resyncs, store.summaryVersion], 5000, true);

  // Yesterday up to the same time of day, so a half day is not compared with a whole one.
  useRefetch(async (signal) => {
    const to = Date.now() - DAY;
    const r = await fetchUsage({ from: startOfDay(Date.now(), 1), to, groupBy: 'model' }, signal).catch(() => null);
    if (!signal.aborted) setYesterday(r ? r.totals.headline : null);
  }, [resyncs, day], 60_000, true);

  const repoOf = (s: Session): string => repoName(s, store.workspaces, baseName);
  const pendingIds = control.pending.map((p) => p.sessionId);

  const groups = useMemo(() => {
    const all = [...store.sessions.values()];
    const interactive = all.filter((s) => s.mode === 'interactive');
    const pick = (st: string) => interactive.filter((s) => s.status === st).sort(byActivity);
    const calm = splitCalm(interactive, now);
    return {
      waiting: pick('waiting_for_user'),
      working: pick('working'),
      idle: calm.idle,
      stopped: calm.stopped,
      automated: all.filter((s) => s.mode === 'automated' && s.status !== 'ended').sort(byActivity),
      live: interactive.filter((s) => s.status !== 'ended'),
    };
  }, [store.version, now]);

  const jobs = [...store.jobs.values()]
    .filter((j) => j.status === 'running' || (j.status === 'failed' && (j.endedAt ?? j.startedAt ?? 0) >= now - 3_600_000))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const { running, failed } = jobStats(jobs, now);
  const counts = countRunningBySession(jobs);
  const status = statusCounts(groups.live);
  const empty = groups.waiting.length + groups.working.length + groups.idle.length + groups.stopped.length + groups.automated.length === 0;
  const conflicts = (summary?.conflicts ?? []).filter((c) => c.level === 'high');
  const cmp = t && yesterday !== null ? dayCompare(t.headline, yesterday) : null;
  const banners = bannerSessions(groups.waiting, pendingIds);
  const statusPart = (n: number, label: string, tone: string) => (
    <span class={n === 0 ? 'st st-zero' : 'st'}><span class={`dot status-${tone}`} aria-hidden="true" /> {n} {label}</span>
  );

  return (
    <div class="overview">
      <h1 class="sr-only">Tổng quan</h1>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}

      <PendingList titles={(id) => { const s = store.sessions.get(id); return s ? sessionTitle(s) : id.slice(0, 8); }} />

      <div class="waiting-list" role="status" aria-live="polite">
        {banners.map((s) => <WaitingBanner key={s.id} s={s} repo={repoOf(s)} now={now} />)}
      </div>

      <div class="kpi-row">
        <Kpi label="Trạng thái" value={<span class="kpi-status">{statusPart(status.waiting, 'chờ', 'waiting')}{statusPart(status.working, 'đang làm', 'working')}{statusPart(status.idle, 'rảnh', 'idle')}</span>}
          sub="session chưa dừng" />
        <Kpi label="Token hôm nay" value={t ? formatTokens(t.headline) : '—'}
          sub={t ? <>{t.costUsd === null ? 'chưa có giá' : `${formatCost(t.costUsd)} · `}
            <span class={cmp ? `trend trend-${cmp.kind}` : 'trend'}>{cmp ? dayCompareText(cmp) : 'chưa có hôm qua'}</span></> : 'Đang tải…'} />
        <Kpi label="Job nền" value={running}
          sub={failed > 0 ? <span class="kpi-bad">{failed} lỗi trong 1 giờ qua</span> : 'không có lỗi gần đây'} />
        <Kpi label="Cảnh báo" value={<span class={conflicts.length > 0 ? 'kpi-warn' : 'kpi-ok'}>{conflicts.length > 0 ? `⚠ ${conflicts.length}` : '0'}</span>}
          sub={conflicts.length > 0
            ? <><span>thư mục có 2+ session</span> · <a href="#/workspaces">Xem Workspaces →</a></>
            : <span class="muted">Không có cảnh báo</span>} />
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
          <div class="grid-cards ov-cards">
            {groups.working.map((s) => (
              <WorkingCard key={s.id} s={s} repo={repoOf(s)} now={now} activity={summary?.activity[s.id]} last={store.lastEvents.get(s.id)} counts={counts.get(s.id)} />
            ))}
          </div>
        </section>
      )}

      {groups.idle.length > 0 && (
        <Card title={<>Rảnh <span class="count">{groups.idle.length}</span></>}>
          <SessionList list={groups.idle} repoOf={repoOf} now={now} />
        </Card>
      )}

      {groups.stopped.length > 0 && (
        <details class="card auto-group">
          <summary><h2 class="inline card-title">Đã dừng (24 giờ) <span class="count">{groups.stopped.length}</span></h2></summary>
          <SessionList list={groups.stopped} repoOf={repoOf} now={now} />
        </details>
      )}

      {groups.automated.length > 0 && (
        <details class="card auto-group">
          <summary><h2 class="inline card-title">Tự động <span class="count">{groups.automated.length}</span></h2></summary>
          <SessionList list={groups.automated} repoOf={repoOf} now={now} />
        </details>
      )}

      <Card title={<>Job nền <span class="count">{running} đang chạy{failed > 0 ? ` · ${failed} lỗi gần đây` : ''}</span></>}>
        {jobs.length === 0 ? <p class="muted">Không có job nào.</p> : (
          <ul class="list">
            {jobs.map((j) => {
              const s = store.sessions.get(j.sessionId);
              const repo = s ? repoOf(s) : '';
              const title = s ? sessionTitle(s) : j.sessionId.slice(0, 8);
              return <JobItem key={j.id} job={j} now={now} sessionLabel={repo !== '' && repo !== title ? `${title} (${repo})` : title} />;
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
