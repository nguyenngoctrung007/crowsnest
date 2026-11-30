// Pure helpers for the Workspaces page (no DOM, no JSX) so they can be unit-tested under plain Node.


export interface WsLike { id: string; path: string; repoRoot: string | null; isWorktree: boolean; branch: string | null;
  dirty: boolean | null; ahead: number | null; behind: number | null }
export interface SessLike { status: string; lastActivityAt: number | null }
export interface ConflictLike { level: 'high' | 'info'; workspaceIds: string[] }

// Lower = needs more attention.
export const RANK = { waiting: 0, conflict: 1, working: 2, idle: 3, inactive: 4 } as const;
export type Rank = (typeof RANK)[keyof typeof RANK];

export function sessionRank(status: string): Rank {
  if (status === 'waiting_for_user') return RANK.waiting;
  if (status === 'working') return RANK.working;
  if (status === 'ended') return RANK.inactive;
  return RANK.idle; // idle / unknown
}

// Best (lowest) rank over live sessions, with a high conflict counting as RANK.conflict.
export function attentionRank(sessions: SessLike[], highConflict: boolean): Rank {
  let r: Rank = RANK.inactive;
  for (const s of sessions) r = Math.min(r, sessionRank(s.status)) as Rank;
  if (highConflict && r > RANK.conflict) r = RANK.conflict;
  return r;
}

export const lastActivity = (sessions: SessLike[]): number => sessions.reduce((m, s) => Math.max(m, s.lastActivityAt ?? 0), 0);

export interface Rankable { rank: number; activity: number; name: string; main?: boolean }

// Rank, then most recent activity, then main worktree first, then name.
export function compareAttention(a: Rankable, b: Rankable): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.activity !== b.activity) return b.activity - a.activity;
  if ((a.main ?? false) !== (b.main ?? false)) return a.main ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export interface Summary { repos: number; worktrees: number; working: number; waiting: number; conflicts: number }

export function summarize(repos: number, worktrees: number, liveSessions: SessLike[], conflicts: ConflictLike[]): Summary {
  return {
    repos, worktrees,
    working: liveSessions.filter((s) => s.status === 'working').length,
    waiting: liveSessions.filter((s) => s.status === 'waiting_for_user').length,
    conflicts: conflicts.filter((c) => c.level === 'high').length,
  };
}

export interface SummaryPart { key: keyof Summary; text: string; tone: 'waiting' | 'conflict' | null }

// Parts with a zero count are dropped.
export function summaryParts(s: Summary): SummaryPart[] {
  const parts: SummaryPart[] = [
    { key: 'repos', text: `${s.repos} repo`, tone: null },
    { key: 'worktrees', text: `${s.worktrees} worktree`, tone: null },
    { key: 'working', text: `${s.working} đang làm`, tone: null },
    { key: 'waiting', text: `${s.waiting} chờ bạn`, tone: 'waiting' },
    { key: 'conflicts', text: `⚠ ${s.conflicts} thư mục có 2+ session`, tone: 'conflict' },
  ];
  return parts.filter((p) => s[p.key] > 0);
}

// Repo-level status counts for the card header, zero parts dropped.
export function statusParts(sessions: SessLike[]): { key: 'waiting' | 'working' | 'idle'; text: string }[] {
  const n = { waiting: 0, working: 0, idle: 0 };
  for (const s of sessions) {
    const r = sessionRank(s.status);
    if (r === RANK.waiting) n.waiting++; else if (r === RANK.working) n.working++; else if (r === RANK.idle) n.idle++;
  }
  const all: { key: 'waiting' | 'working' | 'idle'; text: string }[] = [
    { key: 'waiting', text: `${n.waiting} chờ bạn` }, { key: 'working', text: `${n.working} đang làm` }, { key: 'idle', text: `${n.idle} rảnh` },
  ];
  return all.filter((p) => n[p.key] > 0);
}

const HOME = /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root|[a-z]:[\\/]+Users[\\/]+[^\\/]+)(?=[\\/]|$)/i;

// Replace the home directory with '~' and, when longer than `max`, drop middle segments: '~/…/a/b'.
export function shortenPath(p: string, max = 44): string {
  const m = HOME.exec(p);
  const sep = p.includes('\\') && !p.includes('/') ? '\\' : '/';
  const rest = (m ? p.slice(m[0].length) : p).split(/[\\/]+/).filter((x) => x !== '');
  const head = m ? '~' : /^[a-z]:$/i.test(rest[0] ?? '') ? rest.shift()! : p.startsWith('/') ? '' : (rest.shift() ?? '');
  const full = [head, ...rest].join(sep) || sep;
  if (full.length <= max || rest.length < 3) return full;
  const tail: string[] = [];
  let len = head.length + 2; // head + sep + '…'
  for (let i = rest.length - 1; i >= 1; i--) {
    if (len + rest[i]!.length + 1 > max && tail.length > 0) break;
    tail.unshift(rest[i]!);
    len += rest[i]!.length + 1;
  }
  return [head, '…', ...tail].join(sep);
}

export interface GitPart { kind: 'branch' | 'clean' | 'dirty' | 'ahead' | 'behind' | 'unknown'; text: string }

export function gitParts(w: Pick<WsLike, 'branch' | 'dirty' | 'ahead' | 'behind'>): GitPart[] {
  const parts: GitPart[] = [{ kind: 'branch', text: `⎇ ${w.branch ?? '(không có nhánh)'}` }];
  if (w.dirty === true) parts.push({ kind: 'dirty', text: '● có thay đổi' });
  else if (w.dirty === false) parts.push({ kind: 'clean', text: '✓ sạch' });
  else parts.push({ kind: 'unknown', text: '? chưa rõ' });
  if (w.ahead) parts.push({ kind: 'ahead', text: `↑${w.ahead}` });
  if (w.behind) parts.push({ kind: 'behind', text: `↓${w.behind}` });
  return parts;
}

// '⎇ main · ✓ sạch' / '⎇ main · ● có thay đổi · ↑2 ↓1'
export function gitLineText(w: Pick<WsLike, 'branch' | 'dirty' | 'ahead' | 'behind'>): string {
  const parts = gitParts(w);
  const sync = parts.filter((p) => p.kind === 'ahead' || p.kind === 'behind').map((p) => p.text).join(' ');
  return [...parts.filter((p) => p.kind !== 'ahead' && p.kind !== 'behind').map((p) => p.text), ...(sync ? [sync] : [])].join(' · ');
}

export type Filter = 'attention' | 'all';
export const FILTER_KEY = 'crowsnest.ws.filter';
export const parseFilter = (v: string | null): Filter => (v === 'attention' ? 'attention' : 'all');
export const needsAttention = (rank: number): boolean => rank <= RANK.working;

