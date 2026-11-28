import path from 'node:path';
import type { Session, Workspace } from './model.ts';

export interface Conflict { level: 'high' | 'info'; workspaceIds: string[]; sessionIds: string[] }

// Normalized absolute path used as Workspace.id (win32: lowercase, backslashes).
export function workspaceIdFor(cwd: string, platform: string = process.platform): string {
  if (platform === 'win32') return path.win32.resolve(cwd).toLowerCase();
  return path.posix.resolve(cwd);
}

const norm = (p: string): string => (p.includes('\\') || /^[a-z]:/i.test(p) ? workspaceIdFor(p, 'win32') : p);

const isActive = (s: Session): boolean =>
  s.mode === 'interactive' && s.workspaceId !== null &&
  (s.status === 'working' || s.status === 'waiting_for_user' || s.status === 'idle');

// high: 2+ active interactive sessions in the same worktree path.
// info: active sessions in different worktrees of the same repo.
export function findConflicts(sessions: Session[], workspaces: Workspace[]): Conflict[] {
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const byPath = new Map<string, { repo: string | null; wsIds: Set<string>; sessionIds: string[] }>();
  for (const s of sessions) {
    if (!isActive(s)) continue;
    const w = wsById.get(s.workspaceId!);
    const key = norm(w?.path ?? s.workspaceId!);
    let g = byPath.get(key);
    if (!g) {
      g = { repo: w?.repoRoot ? norm(w.repoRoot) : null, wsIds: new Set(), sessionIds: [] };
      byPath.set(key, g);
    }
    g.wsIds.add(s.workspaceId!);
    g.sessionIds.push(s.id);
  }
  const out: Conflict[] = [];
  const byRepo = new Map<string, Array<{ wsIds: Set<string>; sessionIds: string[] }>>();
  for (const g of byPath.values()) {
    if (g.sessionIds.length >= 2) out.push({ level: 'high', workspaceIds: [...g.wsIds], sessionIds: [...g.sessionIds] });
    if (g.repo) {
      const list = byRepo.get(g.repo) ?? [];
      list.push(g);
      byRepo.set(g.repo, list);
    }
  }
  for (const list of byRepo.values()) {
    if (list.length < 2) continue;
    out.push({
      level: 'info',
      workspaceIds: list.flatMap((g) => [...g.wsIds]),
      sessionIds: list.flatMap((g) => g.sessionIds),
    });
  }
  return out;
}
