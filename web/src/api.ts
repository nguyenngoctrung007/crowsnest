import type { Session, TimelineEventType, Workspace } from '../../src/core/model.ts';
import type { Conflict } from '../../src/core/conflicts.ts';
import type { EventView, JobView } from '../../src/server/views.ts';
import type { UsageTotals } from '../../src/server/usage.ts';

export type { Conflict, EventView, JobView, Session, UsageTotals, Workspace };

export interface OverviewResp { sessions: Session[]; jobs: JobView[]; today: UsageTotals; conflicts: Conflict[]; activity: Record<string, { burnRate: number; buckets: number[] }>;
  lastEvent: Record<string, { type: TimelineEventType; toolName: string | null; snippet: string | null; timestamp: number }> }
export interface SessionResp { session: Session; jobs: JobView[]; usage: UsageTotals; burnRate: number }
export interface Cursor { before: number; beforeId: string }
export interface EventsResp { events: EventView[]; nextCursor: Cursor | null }
export interface WorkspacesResp { workspaces: Workspace[]; sessionsByWorkspace: Record<string, Session[]>; conflicts: Conflict[] }
export type UsageGroupBy = 'day' | 'workspace' | 'repo' | 'model' | 'session';
export interface UsageResp { from: number; to: number; groupBy: UsageGroupBy; groups: { key: string; totals: UsageTotals }[]; totals: UsageTotals }

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number) { super(`HTTP ${status}`); this.status = status; }
}

export const errorMessage = (e: unknown): string =>
  e instanceof ApiError && e.status === 404 ? 'Không tìm thấy' : e instanceof Error ? e.message : 'Lỗi không rõ';

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new ApiError(res.status);
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const fetchOverview = (signal?: AbortSignal) => getJson<OverviewResp>('/api/overview', signal);
export const fetchSession = (id: string, signal?: AbortSignal) => getJson<SessionResp>(`/api/sessions/${enc(id)}`, signal);
export const fetchWorkspaces = (signal?: AbortSignal) => getJson<WorkspacesResp>('/api/workspaces', signal);

export function fetchEvents(id: string, o: { types?: TimelineEventType[]; cursor?: Cursor | null; limit?: number }, signal?: AbortSignal) {
  const q = new URLSearchParams({ limit: String(o.limit ?? 100) });
  if (o.types && o.types.length > 0) q.set('types', o.types.join(','));
  if (o.cursor) { q.set('before', String(o.cursor.before)); q.set('beforeId', o.cursor.beforeId); }
  return getJson<EventsResp>(`/api/sessions/${enc(id)}/events?${q}`, signal);
}

export const fetchEventDetail = (id: string, signal?: AbortSignal) =>
  getJson<{ text: string }>(`/api/events/${enc(id)}/detail`, signal);

export const fetchJobOutput = (id: string, signal?: AbortSignal) =>
  getJson<{ text: string; truncated: boolean }>(`/api/jobs/${enc(id)}/output?maxBytes=65536`, signal);

export function fetchUsage(o: { from: number; to: number; groupBy: UsageGroupBy }, signal?: AbortSignal) {
  const q = new URLSearchParams({ from: String(Math.floor(o.from)), to: String(Math.floor(o.to)), groupBy: o.groupBy });
  return getJson<UsageResp>(`/api/usage?${q}`, signal);
}

export interface UsageDay { day: string; totals: UsageTotals; series: { key: string; totals: UsageTotals }[] }

// One request, bucketed by day in the server's time zone and split by workspace or model.
export function fetchUsageDays(o: { from: number; to: number; split: 'workspace' | 'repo' | 'model' }, signal?: AbortSignal) {
  const q = new URLSearchParams({ from: String(Math.floor(o.from)), to: String(Math.floor(o.to)), groupBy: 'day', split: o.split });
  return getJson<{ days: UsageDay[] }>(`/api/usage?${q}`, signal);
}

export type OpenTarget = 'vscode' | 'terminal' | 'explorer';

// Ask the local server to open a session's / workspace's folder. Never throws: failures map to { ok: false, error }.
export async function openIn(kind: 'session' | 'workspace', id: string, target: OpenTarget): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`/api/${kind === 'session' ? 'sessions' : 'workspaces'}/${enc(id)}/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Crowsnest-Action': 'open' },
      body: JSON.stringify({ target }),
    });
    if (res.status === 204) return { ok: true };
    let error = 'error';
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === 'string') error = j.error;
    } catch { /* non-JSON body */ }
    return { ok: false, error };
  } catch {
    return { ok: false, error: 'network' };
  }
}

// ---- Phase 2: away mode / control. Types mirror the server contract (src/server/control.ts); do not import from src/.
export type PendingKind = 'permission' | 'question' | 'turn_end';
export interface QuestionView {
  question: string; header: string | null; multiSelect: boolean;
  options: Array<{ label: string; description: string | null }>;
}
export interface PendingView {
  id: string; sessionId: string; kind: PendingKind; createdAt: number; expiresAt: number;
  toolName: string | null; toolInput: unknown | null; questions: QuestionView[] | null; lastMessage: string | null;
  inputTruncated?: boolean; // the server dropped a tool input over 32 KB: toolInput is null and it cannot be allowed here
}
export interface ControlState { away: { on: boolean; until: number | null }; pending: PendingView[] }
export type Resolution =
  | { action: 'allow' } | { action: 'deny'; text?: string } | { action: 'terminal' }
  | { action: 'answer'; text: string } | { action: 'reply'; text: string } | { action: 'done' };

export type ControlResult<T = undefined> = { ok: true; data?: T } | { ok: false; error: string };

export const EMPTY_CONTROL: ControlState = { away: { on: false, until: null }, pending: [] };

// Cheap shape check for state arriving over SSE / HTTP before it reaches the UI.
export function isControlState(x: unknown): x is ControlState {
  if (typeof x !== 'object' || x === null) return false;
  const c = x as { away?: { on?: unknown; until?: unknown }; pending?: unknown };
  return typeof c.away === 'object' && c.away !== null && typeof c.away.on === 'boolean'
    && (c.away.until === null || typeof c.away.until === 'number')
    && Array.isArray(c.pending)
    && c.pending.every((p) => typeof p === 'object' && p !== null && typeof (p as PendingView).id === 'string'
      && typeof (p as PendingView).sessionId === 'string' && typeof (p as PendingView).expiresAt === 'number');
}

export const fetchControl = (signal?: AbortSignal) => getJson<ControlState>('/api/control', signal);

// POST a control command. Never throws: 2xx maps to { ok: true, data? }, anything else to { ok: false, error }.
async function controlPost<T>(path: string, body: unknown): Promise<ControlResult<T>> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Crowsnest-Action': 'control' },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      if (res.status === 204) return { ok: true };
      try { return { ok: true, data: (await res.json()) as T }; } catch { return { ok: true }; }
    }
    let error = 'error';
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === 'string') error = j.error;
    } catch { /* non-JSON body */ }
    return { ok: false, error };
  } catch {
    return { ok: false, error: 'network' };
  }
}

export const setAway = (on: boolean, hours?: number) =>
  controlPost<ControlState>('/api/control/away', on && hours !== undefined ? { on, hours } : { on });
export const resolvePending = (id: string, r: Resolution) => controlPost<never>(`/api/control/pending/${enc(id)}`, r);
export const stopSession = (id: string) => controlPost<never>(`/api/sessions/${enc(id)}/stop`, {});
export const resumeSession = (id: string) => controlPost<never>(`/api/sessions/${enc(id)}/resume`, {});
