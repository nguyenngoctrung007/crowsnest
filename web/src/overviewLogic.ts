// Pure helpers for the Overview page (no DOM, no JSX): status counts, KPI comparison, activity line, grouping.
import { compare, type Compare } from './usageLogic.ts';

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export interface SessLike { id: string; status: string; mode?: string; lastActivityAt: number | null; endedAt: number | null }
export interface LastEvent { type: string; toolName: string | null; snippet: string | null; timestamp: number }

export interface StatusCounts { waiting: number; working: number; idle: number }

// Unfinished sessions by status; 'unknown' counts as idle.
export function statusCounts(sessions: { status: string }[]): StatusCounts {
  const n: StatusCounts = { waiting: 0, working: 0, idle: 0 };
  for (const s of sessions) {
    if (s.status === 'waiting_for_user') n.waiting++;
    else if (s.status === 'working') n.working++;
    else if (s.status === 'idle' || s.status === 'unknown') n.idle++;
  }
  return n;
}

export const DAY_COMPARE_NONE = 'chưa có hôm qua';

// Today vs the same elapsed time yesterday; 'none' when yesterday has no tokens.
export const dayCompare = (today: number | null, yesterday: number | null): Compare => compare(today, yesterday);

export function dayCompareText(c: Compare): string {
  switch (c.kind) {
    case 'up': return `▲ ${c.pct}% so với hôm qua`;
    case 'down': return `▼ ${c.pct}% so với hôm qua`;
    case 'flat': return '— như hôm qua';
    case 'none': return DAY_COMPARE_NONE;
  }
}

export const endedAt = (s: SessLike): number => s.endedAt ?? s.lastActivityAt ?? 0;

// Interactive sessions that are not working/waiting: Rảnh (idle/unknown, unfinished) vs Đã dừng (ended within 24 h).
export function splitCalm<T extends SessLike>(sessions: T[], now: number): { idle: T[]; stopped: T[] } {
  const recent = (a: T, b: T): number => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
  return {
    idle: sessions.filter((s) => s.status === 'idle' || s.status === 'unknown').sort(recent),
    stopped: sessions.filter((s) => s.status === 'ended' && endedAt(s) >= now - DAY).sort((a, b) => endedAt(b) - endedAt(a)),
  };
}

// The waiting banner is redundant for a session that already has a pending request in "Cần bạn xử lý".
export function bannerSessions<T extends { id: string }>(waiting: T[], pendingSessionIds: Iterable<string>): T[] {
  const skip = new Set(pendingSessionIds);
  return waiting.filter((s) => !skip.has(s.id));
}

const MONO_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep']);

export interface ActivityLine { kind: 'tool' | 'text' | 'none'; label: string; snippet: string; mono: boolean; title: string }

// "▸ Bash npm test" / "Claude: ..." / "Chưa có hoạt động". The snippet is the stored, already redacted one.
export function activityLine(ev: LastEvent | undefined | null): ActivityLine {
  if (!ev) return { kind: 'none', label: 'Chưa có hoạt động', snippet: '', mono: false, title: 'Chưa có hoạt động' };
  const snippet = (ev.snippet ?? '').replace(/\s+/g, ' ').trim();
  if (ev.type === 'assistant_message') {
    return { kind: 'text', label: 'Claude:', snippet, mono: false, title: `Claude: ${snippet}`.trim() };
  }
  const label = `▸ ${ev.toolName ?? 'Tool'}`;
  const shown = toolGist(snippet);
  return { kind: 'tool', label, snippet: shown, mono: ev.toolName !== null && MONO_TOOLS.has(ev.toolName), title: `${label} ${shown}`.trim() };
}

// A tool_call snippet is the (redacted, possibly cut) JSON of the tool input. Show its gist - the command, path,
// pattern or URL - instead of raw JSON. Works on truncated JSON, so it reads the first matching key by regex.
const GIST_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'query', 'description', 'prompt'];
export function toolGist(snippet: string): string {
  if (!snippet.startsWith('{')) return snippet;
  for (const key of GIST_KEYS) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("|…?$)`).exec(snippet);
    if (m && m[1]) {
      let v = m[1];
      try { v = JSON.parse(`"${v}"`) as string; } catch { /* cut mid-escape: keep the raw text */ }
      return m[2] === '"' ? v : `${v.replace(/…$/, '')}…`;
    }
  }
  return snippet;
}

// Keeps the newer of the stored and the incoming tool_call / assistant_message; other event types are ignored.
export function mergeLastEvent(map: Map<string, LastEvent>, sessionId: string, ev: LastEvent): boolean {
  if (ev.type !== 'tool_call' && ev.type !== 'assistant_message') return false;
  const cur = map.get(sessionId);
  if (cur && cur.timestamp > ev.timestamp) return false;
  map.set(sessionId, { type: ev.type, toolName: ev.toolName, snippet: ev.snippet, timestamp: ev.timestamp });
  return true;
}

// 14:05 (24 h, local).
export function formatHm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Repo display name: the workspace's repo root (else its path, else the session cwd) base name.
export function repoName(
  s: { workspaceId: string | null; cwd: string | null },
  workspaces: { get(id: string): { path: string; repoRoot: string | null } | undefined },
  base: (p: string | null) => string,
): string {
  const w = s.workspaceId === null ? undefined : workspaces.get(s.workspaceId);
  return base(w ? (w.repoRoot ?? w.path) : s.cwd);
}

export function jobStats(jobs: { status: string; endedAt: number | null; startedAt: number | null }[], now: number): { running: number; failed: number } {
  let running = 0; let failed = 0;
  for (const j of jobs) {
    if (j.status === 'running') running++;
    else if (j.status === 'failed' && (j.endedAt ?? j.startedAt ?? 0) >= now - HOUR) failed++;
  }
  return { running, failed };
}
