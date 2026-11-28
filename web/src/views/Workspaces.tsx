import { useState } from 'preact/hooks';
import { fetchWorkspaces, type Conflict, type Session, type Workspace } from '../api.ts';
import { Meta } from '../components/Meta.tsx';
import { SessionRow } from '../components/SessionRow.tsx';
import { baseName } from '../format.ts';
import { useNow, useRefetch } from '../hooks.ts';
import { useConnection, useLive } from '../live.ts';

const ACTIVE = new Set(['working', 'waiting_for_user', 'idle']);

function WorktreeNode({ ws, sessions, now, conflicted }: { ws: Workspace; sessions: Session[]; now: number; conflicted: boolean }) {
  const sync = [ws.ahead ? `↑${ws.ahead}` : '', ws.behind ? `↓${ws.behind}` : ''].filter(Boolean).join(' ');
  return (
    <li class="tree-node">
      <div class="row-main">
        <strong title={ws.path}>{baseName(ws.path) || ws.path}</strong>
        <Meta items={[
          ws.isWorktree && 'worktree',
          ws.branch && <code>{ws.branch}</code>,
          ws.dirty === true && 'có thay đổi',
          ws.dirty === false && 'sạch',
          sync,
          conflicted && <strong class="warn">trùng session</strong>,
        ]} />
      </div>
      {sessions.length > 0 && <ul class="list nested">{sessions.map((s) => <SessionRow key={s.id} session={s} now={now} showDir={false} />)}</ul>}
    </li>
  );
}

export function Workspaces() {
  const store = useLive();
  const { resyncs } = useConnection();
  const now = useNow();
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

  return (
    <div>
      <h1>Workspaces</h1>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      {conflicts.length > 0 && (
        <p class="banner" role="alert">
          Có {conflicts.filter((c) => c.level === 'high').length} nhóm session trùng thư mục,{' '}
          {conflicts.filter((c) => c.level === 'info').length} nhóm cùng repo khác worktree.
        </p>
      )}
      {repoList.length === 0 && !error && <p class="muted">Chưa có workspace nào.</p>}
      {repoList.map(([root, list]) => (
        <section key={root} class="group">
          <h2 title={root}>{baseName(root) || root}</h2>
          <ul class="tree">
            {list.sort((a, b) => (a.path < b.path ? -1 : 1)).map((w) => {
              const ss = sessionsBy.get(w.id) ?? [];
              const hasActive = ss.some((s) => s.mode === 'interactive' && ACTIVE.has(s.status));
              return <WorktreeNode key={w.id} ws={w} sessions={ss} now={now} conflicted={conflictedWs.has(w.id) && hasActive} />;
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
