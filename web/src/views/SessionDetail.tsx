import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  errorMessage, fetchEvents, fetchSession, type Cursor, type EventView, type JobView, type SessionResp,
} from '../api.ts';
import type { TimelineEventType } from '../../../src/core/model.ts';
import { EventDetail } from '../components/JobOutput.tsx';
import { JobItem } from '../components/JobItem.tsx';
import { Meta, ModelTag } from '../components/Meta.tsx';
import { sessionTitle } from '../components/SessionRow.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { baseName, formatCost, formatDuration, formatTokens, relativeAgo } from '../format.ts';
import { useNow, useRefetch } from '../hooks.ts';
import { useConnection, useLive } from '../live.ts';

interface FilterDef { id: string; label: string; types: TimelineEventType[] }
const FILTERS: FilterDef[] = [
  { id: 'msg', label: 'Tin nhắn', types: ['user_message', 'assistant_message'] },
  { id: 'tool', label: 'Tool', types: ['tool_call', 'tool_result'] },
  { id: 'job', label: 'Job', types: ['job_started', 'job_ended'] },
  { id: 'status', label: 'Trạng thái', types: ['status_changed'] },
];
const TYPE_LABEL: Record<TimelineEventType, string> = {
  user_message: 'Bạn', assistant_message: 'Claude', tool_call: 'Tool', tool_result: 'Kết quả',
  job_started: 'Job bắt đầu', job_ended: 'Job kết thúc', status_changed: 'Trạng thái',
};

const clock = (ts: number): string => new Date(ts).toLocaleTimeString('vi-VN', { hour12: false });

function EventRow({ event: e }: { event: EventView }) {
  const [open, setOpen] = useState(false);
  const head = (
    <>
      <time class="muted" dateTime={new Date(e.timestamp).toISOString()}>{clock(e.timestamp)}</time>
      <span class={`etype t-${e.type}`}>{TYPE_LABEL[e.type]}</span>
      {e.toolName && <code>{e.toolName}</code>}
      {e.durationMs !== null && <span class="muted">{formatDuration(e.durationMs)}</span>}
      <span class="snippet">{e.snippet ?? ''}</span>
    </>
  );
  return (
    <li class="event">
      {e.hasDetail ? (
        <button type="button" class="event-head" aria-expanded={open} onClick={() => setOpen(!open)}>{head}</button>
      ) : <div class="event-head">{head}</div>}
      {open && <EventDetail eventId={e.id} />}
    </li>
  );
}

type Item = { kind: 'event'; event: EventView } | { kind: 'group'; job: JobView; events: EventView[] };

// Newest first. Events of a known subagent are nested under one group placed at its newest event.
function buildItems(events: EventView[], jobs: Map<string, JobView>): Item[] {
  const items: Item[] = [];
  const groups = new Map<string, Extract<Item, { kind: 'group' }>>();
  for (const e of events) {
    const job = e.jobId !== null ? jobs.get(e.jobId) : undefined;
    if (job && job.kind === 'subagent') {
      let g = groups.get(job.id);
      if (!g) { g = { kind: 'group', job, events: [] }; groups.set(job.id, g); items.push(g); }
      g.events.push(e);
    } else items.push({ kind: 'event', event: e });
  }
  return items;
}

function Timeline({ sessionId, jobs }: { sessionId: string; jobs: Map<string, JobView> }) {
  const store = useLive();
  const { resyncs } = useConnection();
  const [active, setActive] = useState<Set<string>>(() => new Set(FILTERS.map((f) => f.id)));
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  const types = useMemo(() => FILTERS.filter((f) => active.has(f.id)).flatMap((f) => f.types), [active]);
  const allOn = active.size === FILTERS.length;

  useEffect(() => store.watchSession(sessionId), [sessionId]);

  // A pending "load more" belongs to one filter set: abort it when filters change and on unmount.
  const moreCtl = useRef<AbortController | undefined>(undefined);
  useEffect(() => { setLoadingMore(false); setMoreError(null); return () => moreCtl.current?.abort(); }, [sessionId, resyncs, types.join(',')]);

  // First page (re-run on filter change and after a stream reconnect).
  const error = useRefetch(async (signal) => {
    if (types.length === 0) { setCursor(null); return; } // every filter off: nothing to ask for
    const r = await fetchEvents(sessionId, { types: allOn ? undefined : types }, signal);
    store.seedEvents(r.events);
    setCursor(r.nextCursor);
  }, [sessionId, resyncs, allOn, types.join(',')], 0);

  const loadMore = async (): Promise<void> => {
    if (!cursor || types.length === 0) return;
    moreCtl.current?.abort();
    const c = new AbortController();
    moreCtl.current = c;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const r = await fetchEvents(sessionId, { types: allOn ? undefined : types, cursor }, c.signal);
      if (c.signal.aborted) return;
      store.seedEvents(r.events);
      setCursor(r.nextCursor);
    } catch (e) { if (!c.signal.aborted) setMoreError(errorMessage(e)); }
    if (!c.signal.aborted) setLoadingMore(false);
  };

  const shown = [...store.events.values()]
    .filter((e) => e.sessionId === sessionId && types.includes(e.type))
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1));
  const items = buildItems(shown, jobs);

  const toggle = (id: string): void => {
    const next = new Set(active);
    if (next.has(id)) next.delete(id); else next.add(id);
    setActive(next);
  };

  return (
    <section>
      <h2>Timeline</h2>
      <div class="filters" role="group" aria-label="Lọc theo loại sự kiện">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" class="chip-btn" aria-pressed={active.has(f.id)} onClick={() => toggle(f.id)}>{f.label}</button>
        ))}
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      {items.length === 0 && !error && <p class="muted">Chưa có sự kiện.</p>}
      <ol class="timeline">
        {items.map((it) => it.kind === 'event' ? <EventRow key={it.event.id} event={it.event} /> : (
          <li key={`g-${it.job.id}`} class="event-group">
            <details open>
              <summary>
                <strong>Subagent</strong>{' '}
                <Meta items={[it.job.description, <ModelTag model={it.job.model} />, <StatusBadge status={it.job.status} />]} />
              </summary>
              <ol class="timeline nested">{it.events.map((e) => <EventRow key={e.id} event={e} />)}</ol>
            </details>
          </li>
        ))}
      </ol>
      {cursor && <button type="button" onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Đang tải…' : 'Tải thêm'}</button>}
      {moreError && <p class="error" role="alert">{moreError}</p>}
    </section>
  );
}

export function SessionDetail({ id }: { id: string }) {
  const store = useLive();
  const { resyncs } = useConnection();
  const now = useNow();
  const [extra, setExtra] = useState<Pick<SessionResp, 'usage' | 'burnRate'> | null>(null);

  const error = useRefetch(async (signal) => {
    const r = await fetchSession(id, signal);
    store.seedSessions([r.session]);
    store.seedJobs(r.jobs);
    setExtra({ usage: r.usage, burnRate: r.burnRate });
  }, [id, resyncs, store.summaryVersion]);

  const s = store.sessions.get(id);
  const jobs = new Map([...store.jobs].filter(([, j]) => j.sessionId === id));
  const jobList = [...jobs.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));

  if (!s) {
    return (
      <div>
        <p><a href="#/">← Tổng quan</a></p>
        {error ? <p class="error" role="alert">{error}</p> : <p class="muted">Đang tải…</p>}
      </div>
    );
  }
  const u = extra?.usage;
  return (
    <div>
      <p><a href="#/">← Tổng quan</a></p>
      <header class="session-head">
        <h1>{sessionTitle(s)}</h1>
        <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
        <ModelTag model={s.model} />
        {s.mode === 'automated' && <span class="chip">Tự động</span>}
      </header>
      {error && <p class="error" role="alert">{error}</p>}
      {s.status === 'waiting_for_user' && <p class="banner">Đang chờ bạn: {s.waitingReason ?? 'cần phản hồi'}</p>}
      <dl class="facts">
        <div><dt>Thư mục</dt><dd title={s.cwd ?? ''}>{baseName(s.cwd) || '—'}</dd></div>
        <div><dt>Bắt đầu</dt><dd>{s.startedAt !== null ? relativeAgo(s.startedAt, now) : '—'}</dd></div>
        <div><dt>Hoạt động cuối</dt><dd>{s.lastActivityAt !== null ? relativeAgo(s.lastActivityAt, now) : '—'}</dd></div>
        <div><dt>Phiên bản</dt><dd>{s.agentVersion ?? '—'}</dd></div>
        {u && <div><dt>Token</dt><dd>{formatTokens(u.headline)} <span class="muted">(cache đọc {formatTokens(u.cacheRead)})</span></dd></div>}
        {u && <div><dt>Chi phí</dt><dd>{u.costUsd === null ? '—' : `${formatCost(u.costUsd)} ước tính`}</dd></div>}
        {extra && <div><dt>Tốc độ</dt><dd>{formatTokens(extra.burnRate)} token/giờ</dd></div>}
      </dl>
      <section>
        <h2>Job và subagent <span class="count">({jobList.length})</span></h2>
        {jobList.length === 0 ? <p class="muted">Không có job.</p> : (
          <ul class="list">{jobList.map((j) => <JobItem key={j.id} job={j} now={now} withOutput />)}</ul>
        )}
      </section>
      <Timeline sessionId={id} jobs={jobs} />
    </div>
  );
}
