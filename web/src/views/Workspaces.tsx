import { useState } from 'preact/hooks';
import { fetchWorkspaces, type Conflict, type Session, type Workspace } from '../api.ts';
import './workspaces.css';
import { Banner } from '../components/Banner.tsx';
import { Card } from '../components/Card.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { SessionStamp, sessionTitle } from '../components/SessionRow.tsx';
import { baseName, remoteHost } from '../format.ts';
import { sessionHref, useRefetch } from '../hooks.ts';
import { useConnection, useLive } from '../live.ts';

const ACTIVE = new Set(['working', 'waiting_for_user', 'idle']);

function WorktreeNode({ ws, sessions, conflicted }: { ws: Workspace; sessions: Session[]; conflicted: boolean }) {
  return (
    <li class="wt">
      <div class="wt-head">
        <span class="wt-name" title={ws.path}>{baseName(ws.path) || ws.path}</span>
        {ws.isWorktree && <span class="chip">worktree</span>}
        {ws.branch && <code class="chip branch clip" title={ws.branch}>{ws.branch}</code>}
        {ws.dirty === true && <span class="chip dirty">có thay đổi</span>}
        {ws.dirty === false && <span class="chip clean">sạch</span>}
        {!!ws.ahead && <span class="chip sync" title="Số commit local chưa đẩy">↑{ws.ahead}</span>}
        {!!ws.behind && <span class="chip sync" title="Số commit remote chưa kéo về">↓{ws.behind}</span>}
        {conflicted && <span class="chip conflict">trùng session</span>}
      </div>
      {sessions.length > 0 && (
        <ul class="sess-chips">
          {sessions.map((s) => (
            <li key={s.id}>
              <StatusBadge status={s.status} inferred={s.statusSource === 'inferred'} />
              <a href={sessionHref(s.id)} title={s.id.slice(0, 8)}>{sessionTitle(s)}</a>
              <SessionStamp session={s} />
              <ModelBadge model={s.model} />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function Workspaces() {
  const store = useLive();
  const { resyncs } = useConnection();
  const [conflicts, setConflicts] = useState<Conflict[]>([]);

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

  // repo -> worktrees. Workspaces without a known repo root form their own group.
  const repos = new Map<string, Workspace[]>();
  for (const w of store.workspaces.values()) {
    const key = w.repoRoot ?? w.path;
    const list = repos.get(key);
    if (list) list.push(w); else repos.set(key, [w]);
  }
  const conflictedWs = new Set(conflicts.filter((c) => c.level === 'high').flatMap((c) => c.workspaceIds));
  const repoList = [...repos].sort(([a], [b]) => (a < b ? -1 : 1));

  const repoOf = (wsId: string): string | undefined => {
    const w = store.workspaces.get(wsId);
    return w ? (w.repoRoot ?? w.path) : undefined;
  };
  const conflictsByRepo = new Map<string, Conflict[]>();
  const orphans: Conflict[] = [];
  for (const c of conflicts) {
    const roots = new Set(c.workspaceIds.map(repoOf).filter((r): r is string => r !== undefined));
    if (roots.size === 0) orphans.push(c);
    for (const r of roots) conflictsByRepo.set(r, [...(conflictsByRepo.get(r) ?? []), c]);
  }
  const summary = (cs: Conflict[]): string => {
    const high = cs.filter((c) => c.level === 'high').length;
    const info = cs.length - high;
    return [high > 0 && `${high} nhóm session trùng thư mục`, info > 0 && `${info} nhóm cùng repo khác worktree`].filter(Boolean).join(', ');
  };

  return (
    <div class="stack">
      <div class="page-head"><h1>Workspaces</h1></div>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      {orphans.length > 0 && <Banner tone="warning">Có {summary(orphans)}.</Banner>}
      {repoList.length === 0 && !error && <p class="muted">Chưa có workspace nào.</p>}
      {repoList.map(([root, list]) => {
        const rc = conflictsByRepo.get(root) ?? [];
        const host = remoteHost(list.find((w) => w.remoteUrl)?.remoteUrl ?? null);
        return (
          <Card key={root} title={baseName(root) || root} tone={rc.some((c) => c.level === 'high') ? 'warning' : 'default'}>
            <div class="repo-sub muted">
              <span class="path" title={root}>{root}</span>
              {host && <span class="chip clip" title={host}>{host}</span>}
            </div>
            {rc.length > 0 && <Banner tone={rc.some((c) => c.level === 'high') ? 'warning' : 'info'}>Có {summary(rc)}.</Banner>}
            <ul class="wt-list">
              {list.sort((a, b) => (a.path < b.path ? -1 : 1)).map((w) => {
                const ss = sessionsBy.get(w.id) ?? [];
                const hasActive = ss.some((s) => s.mode === 'interactive' && ACTIVE.has(s.status));
                return <WorktreeNode key={w.id} ws={w} sessions={ss} conflicted={conflictedWs.has(w.id) && hasActive} />;
              })}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}
