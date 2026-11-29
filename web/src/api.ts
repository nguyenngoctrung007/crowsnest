import type { Session, TimelineEventType, Workspace } from '../../src/core/model.ts';
import type { Conflict } from '../../src/core/conflicts.ts';
import type { EventView, JobView } from '../../src/server/views.ts';
import type { UsageTotals } from '../../src/server/usage.ts';

export type { Conflict, EventView, JobView, Session, UsageTotals, Workspace };

export interface OverviewResp { sessions: Session[]; jobs: JobView[]; today: UsageTotals; conflicts: Conflict[]; activity: Record<string, { burnRate: number; buckets: number[] }> }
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
