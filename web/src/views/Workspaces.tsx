import { useState } from 'preact/hooks';
import { fetchWorkspaces, type Conflict, type Session, type Workspace } from '../api.ts';
import './workspaces.css';
import { Banner } from '../components/Banner.tsx';
import { Card } from '../components/Card.tsx';
import { OpenButtons } from '../components/OpenButtons.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { Segmented } from '../components/Segmented.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { sessionTitle } from '../components/SessionRow.tsx';
import { baseName, formatStamp, pathKey, relativeAgo, remoteHost, subPath } from '../format.ts';
import { sessionHref, useRefetch } from '../hooks.ts';
import { useConnection, useLive } from '../live.ts';
import {
  attentionRank, compareAttention, FILTER_KEY, gitParts, lastActivity, needsAttention, parseFilter, shortenPath,
  statusParts, summarize, summaryParts, type Filter,
} from '../workspaceLogic.ts';

const ACTIVE = new Set(['working', 'waiting_for_user', 'idle']);
const FILTERS: { value: Filter; label: string }[] = [{ value: 'attention', label: 'Cần chú ý' }, { value: 'all', label: 'Tất cả' }];

function loadFilter(): Filter {
  try { return parseFilter(window.localStorage.getItem(FILTER_KEY)); } catch { return 'all'; }
}
function saveFilter(f: Filter): void {
  try { window.localStorage.setItem(FILTER_KEY, f); } catch { /* storage unavailable: choice just isn't remembered */ }
}

const GIT_TITLES: Record<string, string> = { ahead: 'Số commit local chưa đẩy', behind: 'Số commit remote chưa kéo về' };

function SessionList({ sessions, now }: { sessions: Session[]; now: number }) {
  return (
    <ul class="sess-list">
      {sessions.map((s) => {
        const t = s.lastActivityAt ?? s.startedAt;
        return (
          <li key={s.id}>
            <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
            <a class="sess-name" href={sessionHref(s.id)} title={`${sessionTitle(s)} (${s.id.slice(0, 8)})`}>{sessionTitle(s)}</a>
            <span class="sess-model"><ModelBadge model={s.model} /></span>
            <span class="stamp" title={s.startedAt === null ? undefined : `Bắt đầu ${formatStamp(s.startedAt)}`}>{t === null ? '' : relativeAgo(t, now)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function WorktreeNode({ ws, sessions, high, info, now }: { ws: Workspace; sessions: Session[]; high: boolean; info: boolean; now: number }) {
  // A workspace opened in a subfolder of its worktree: show that folder (from a session's cwd, original case).
  const sub = sessions.map((s) => subPath(ws.path, s.cwd)).find((p) => p !== '') ?? '';
  const live = sessions.filter((s) => s.status !== 'ended');
  const ended = sessions.filter((s) => s.status === 'ended');
  const full = sub ? `${ws.path} / ${sub}` : ws.path;
  const sharing = live.filter((s) => s.mode === 'interactive' && ACTIVE.has(s.status)).length;
  return (
    <li class="wt">
      <div class="wt-row">
        <div class="wt-info">
          <div class="wt-title">
            {/* The repo name is already the card title: the main worktree is named by its role, not repeated. */}
            <span class="wt-name">{ws.repoRoot && !ws.isWorktree ? 'Worktree chính' : (baseName(ws.path) || ws.path)}
              {sub && <span class="wt-sub"> / {sub}</span>}</span>
            {ws.isWorktree && <span class="wt-tag">worktree</span>}
          </div>
          <div class="wt-path" title={full}>{shortenPath(full)}</div>
          <div class="wt-git">
            {gitParts(ws).map((p) => (
              <span key={p.kind} class={`git-${p.kind}`} title={GIT_TITLES[p.kind] ?? (p.kind === 'branch' ? ws.branch ?? undefined : undefined)}>{p.text}</span>
            ))}
          </div>
        </div>
        <OpenButtons kind="workspace" id={ws.id} compact />
      </div>
      {high && <p class="wt-note warn">⚠ {Math.max(sharing, 2)} session cùng sửa thư mục này — có thể ghi đè lẫn nhau</p>}
      {!high && info && <p class="wt-note">Cùng repo với worktree khác đang có session</p>}
      {live.length > 0 && <SessionList sessions={live} now={now} />}
      {ended.length > 0 && (
        <details class="wt-ended">
          <summary>{ended.length} session đã dừng</summary>
          <SessionList sessions={ended} now={now} />
        </details>
      )}
    </li>
  );
}

export function Workspaces() {
  const store = useLive();
  const { resyncs } = useConnection();
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [filter, setFilter] = useState<Filter>(loadFilter);
  const now = Date.now();

  const error = useRefetch(async (signal) => {
    const r = await fetchWorkspaces(signal);
    store.seedWorkspaces(r.workspaces);
    store.seedSessions(Object.values(r.sessionsByWorkspace).flat());
    setConflicts(r.conflicts);
  }, [resyncs, store.summaryVersion]);

  const sessionsBy = new Map<string, Session[]>();
  for (const s of store.sessions.values()) {
    if (s.workspaceId === null) continue;
    const list = sessionsBy.get(s.workspaceId);
    if (list) list.push(s); else sessionsBy.set(s.workspaceId, [s]);
  }
  for (const list of sessionsBy.values()) list.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));

  // repo -> worktrees, keyed by the normalized repo root (one repo seen through differently-cased paths stays one card).
  const repos = new Map<string, { root: string; list: Workspace[] }>();
  const rootOf = (w: Workspace): string => w.repoRoot ?? w.path;
  for (const w of store.workspaces.values()) {
    const key = pathKey(rootOf(w));
    const g = repos.get(key);
    if (g) g.list.push(w); else repos.set(key, { root: rootOf(w), list: [w] });
  }
  const highWs = new Set(conflicts.filter((c) => c.level === 'high').flatMap((c) => c.workspaceIds));
  const infoWs = new Set(conflicts.filter((c) => c.level === 'info').flatMap((c) => c.workspaceIds));
  const wsHigh = (w: Workspace): boolean => highWs.has(w.id) && (sessionsBy.get(w.id) ?? []).some((s) => s.mode === 'interactive' && ACTIVE.has(s.status));
  const liveOf = (w: Workspace): Session[] => (sessionsBy.get(w.id) ?? []).filter((s) => s.status !== 'ended');

  const repoOf = (wsId: string): string | undefined => {
    const w = store.workspaces.get(wsId);
    return w ? pathKey(rootOf(w)) : undefined;
  };
  const orphans = conflicts.filter((c) => c.workspaceIds.map(repoOf).every((r) => r === undefined));

  const cards = [...repos].map(([key, { root, list }]) => {
    const wts = list.map((w) => ({
      w, live: liveOf(w), rank: attentionRank(liveOf(w), wsHigh(w)),
      activity: lastActivity(liveOf(w)), name: w.path, main: !w.isWorktree,
    })).sort(compareAttention);
    const live = wts.flatMap((x) => x.live);
    return { key, root, wts, live, rank: Math.min(...wts.map((x) => x.rank)), activity: lastActivity(live), name: baseName(root).toLowerCase() };
  }).sort(compareAttention);

  const allLive = cards.flatMap((c) => c.live);
  const wsCount = cards.reduce((n, c) => n + c.wts.length, 0);
  const parts = summaryParts(summarize(cards.length, wsCount, allLive, conflicts));
  const shown = filter === 'attention' ? cards.filter((c) => needsAttention(c.rank)) : cards;
  const pick = (f: Filter): void => { setFilter(f); saveFilter(f); };

  return (
    <div class="stack">
      <div class="page-head">
        <div class="ws-head">
          <h1>Workspaces</h1>
          {parts.length > 0 && (
            <p class="ws-summary">
              {parts.map((p) => <span key={p.key} class={p.tone ? `sum-${p.tone}` : undefined}>{p.text}</span>)}
            </p>
          )}
        </div>
        <Segmented value={filter} options={FILTERS} onChange={pick} label="Bộ lọc" />
      </div>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      {orphans.length > 0 && <Banner tone="warning">Có {orphans.length} nhóm session trùng thư mục hoặc repo.</Banner>}
      {cards.length === 0 && !error && <p class="muted">Chưa có workspace nào.</p>}
      {cards.length > 0 && shown.length === 0 && <p class="muted">Không có repo nào cần chú ý.</p>}
      {shown.map(({ key, root, wts, live, rank }) => {
        const host = remoteHost(wts.find((x) => x.w.remoteUrl)?.w.remoteUrl ?? null);
        const st = statusParts(live);
        return (
          <Card key={key} class={rank === 0 ? 'ws-waiting' : rank === 1 ? 'ws-conflict' : undefined}
            title={<><span title={root}>{baseName(root) || root}</span>{host && <span class="repo-host">{host}</span>}</>}
            actions={st.length > 0 ? (
              <span class="repo-status">
                {st.map((p) => <span key={p.key} class={`rs-${p.key}`}>{p.text}</span>)}
              </span>
            ) : undefined}>
            <ul class="wt-list">
              {wts.map(({ w }) => (
                <WorktreeNode key={w.id} ws={w} sessions={sessionsBy.get(w.id) ?? []} high={wsHigh(w)} info={infoWs.has(w.id)} now={now} />
              ))}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}
