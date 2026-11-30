import type { Job, Session, TimelineEventType, Usage } from '../core/model.ts';
import type { Collector } from '../core/ports.ts';
import { findConflicts } from '../core/conflicts.ts';
import type { Price } from './pricing.ts';
import type { Store } from './store/store.ts';
import { activityBuckets, burnRate, dayBreakdown, groupBy, repoResolver, totals } from './usage.ts';
import { jobViews, toEventView } from './views.ts';

// JSON API handlers (GET only). The router in http.ts handles security, methods, SSE and hooks.

export interface ApiContext { store: Store; collector: Collector; pricing: Record<string, Price>; tz?: string; version?: string }
export interface ApiResult { status: number; body: unknown }
export type ApiHandler = (query: URLSearchParams) => Promise<ApiResult>;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const EVENT_TYPES: ReadonlySet<string> = new Set<TimelineEventType>(['user_message', 'assistant_message', 'tool_call',
  'tool_result', 'job_started', 'job_ended', 'status_changed']);
const GROUPS = ['day', 'workspace', 'repo', 'model', 'session'] as const;
type Group = (typeof GROUPS)[number];

const ok = (body: unknown): ApiResult => ({ status: 200, body });
const notFound = (): never => { throw new HttpError(404, 'not found'); };
const badRequest = (): never => { throw new HttpError(400, 'bad request'); };

// Single optional value; a repeated parameter is a bad request.
function single(q: URLSearchParams, name: string): string | undefined {
  const all = q.getAll(name);
  if (all.length > 1) badRequest();
  return all[0];
}

// Strict non-negative integer (digits only, at most 15), clamped to [min, max].
export function intParam(q: URLSearchParams, name: string, def: number | undefined, min: number, max: number): number | undefined {
  const v = single(q, name);
  if (v === undefined) return def;
  if (!/^\d{1,15}$/.test(v)) badRequest();
  return Math.min(max, Math.max(min, Number(v)));
}

function overview(c: ApiContext): ApiResult {
  const now = Date.now();
  const all = c.store.listSessions();
  const endedAt = (s: Session): number => s.endedAt ?? s.lastActivityAt ?? 0;
  const recentlyEnded = all.filter((s) => s.status === 'ended' && endedAt(s) >= now - DAY)
    .sort((a, b) => endedAt(b) - endedAt(a)).slice(0, 50);
  const sessions = [...all.filter((s) => s.status !== 'ended'), ...recentlyEnded];
  const jobs = c.store.listActiveJobs(now - HOUR);
  return ok({
    sessions,
    jobs: jobViews(c.store, jobs),
    today: today(c, now),
    conflicts: findConflicts(all, c.store.listWorkspaces()),
    activity: activity(c, sessions, now),
    lastEvent: lastEvent(c, sessions),
  });
}

// Newest tool call or assistant message of each unfinished session; the snippet is the stored, already redacted one.
function lastEvent(c: ApiContext, sessions: Session[]): Record<string, { type: TimelineEventType; toolName: string | null; snippet: string | null; timestamp: number }> {
  const live = sessions.filter((s) => s.status !== 'ended').map((s) => s.id);
  const found = c.store.lastActivityEvents(live);
  // fromEntries defines own properties, so a session id such as "__proto__" cannot touch the prototype
  return Object.fromEntries([...found].map(([id, e]) => [id, { type: e.type, toolName: e.toolName, snippet: e.snippet, timestamp: e.timestamp }]));
}

// Per live session: burn rate and 5-minute buckets over the last hour. One query covers all sessions.
function activity(c: ApiContext, sessions: Session[], now: number): Record<string, { burnRate: number; buckets: number[] }> {
  const live = sessions.filter((s) => s.status !== 'ended');
  const bySession = new Map<string, Usage[]>(live.map((s) => [s.id, []]));
  for (const r of c.store.usageRows({ from: now - HOUR, to: now + 1 })) bySession.get(r.sessionId)?.push(r);
  // fromEntries defines own properties, so a session id such as "__proto__" cannot touch the prototype
  return Object.fromEntries(live.map((s) => {
    const rows = bySession.get(s.id)!;
    return [s.id, { burnRate: burnRate(rows, now), buckets: activityBuckets(rows, now) }];
  }));
}

// Totals for the current calendar day in the configured zone. A day is at most 25 h long,
// so the last 26 h always cover it.
function today(c: ApiContext, now: number) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: c.tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const key = fmt.format(new Date(now));
  const rows = c.store.usageRows({ from: now - 26 * HOUR, to: now + 1 }).filter((r) => fmt.format(new Date(r.timestamp)) === key);
  return totals(rows, c.pricing);
}

function getSession(c: ApiContext, id: string): Session {
  return c.store.getSession(id) ?? notFound();
}

function sessionDetail(c: ApiContext, id: string): ApiResult {
  const session = getSession(c, id);
  const rows = c.store.usageForSession(id);
  return ok({
    session,
    jobs: jobViews(c.store, c.store.listJobs({ sessionId: id })),
    usage: totals(rows, c.pricing),
    burnRate: burnRate(rows, Date.now()),
  });
}

function sessionEvents(c: ApiContext, id: string, q: URLSearchParams): ApiResult {
  getSession(c, id);
  const limit = intParam(q, 'limit', 100, 1, 500)!;
  const before = intParam(q, 'before', undefined, 0, Number.MAX_SAFE_INTEGER);
  const beforeId = single(q, 'beforeId');
  if (beforeId !== undefined && (before === undefined || beforeId.length === 0 || beforeId.length > 512)) badRequest(); // beforeId needs before
  const typesRaw = single(q, 'types');
  let types: TimelineEventType[] | undefined;
  if (typesRaw !== undefined) {
    const list = typesRaw.split(',');
    if (list.some((t) => !EVENT_TYPES.has(t))) badRequest();
    types = [...new Set(list)] as TimelineEventType[];
  }
  const events = c.store.listEvents(id, { before, beforeId, limit, types });
  const last = events.at(-1);
  return ok({
    events: events.map(toEventView),
    nextCursor: events.length === limit && last ? { before: last.timestamp, beforeId: last.id } : null,
  });
}

async function eventDetail(c: ApiContext, id: string): Promise<ApiResult> {
  const ref = c.store.getEvent(id)?.detailRef ?? notFound();
  const text = await c.collector.readEventDetail(ref);
  return text === null ? notFound() : ok({ text });
}

async function jobOutput(c: ApiContext, id: string, q: URLSearchParams): Promise<ApiResult> {
  const maxBytes = intParam(q, 'maxBytes', 65_536, 1, 262_144)!;
  const job: Job = c.store.getJob(id) ?? notFound();
  if (job.outputRef === null) notFound();
  const out = await c.collector.readJobOutput(job.outputRef!, maxBytes);
  return out === null ? notFound() : ok({ text: out.text, truncated: out.truncated });
}

function workspaces(c: ApiContext): ApiResult {
  const sessions = c.store.listSessions();
  const workspaceList = c.store.listWorkspaces();
  const byWs = new Map<string, Session[]>();
  for (const s of sessions) {
    if (s.workspaceId === null) continue;
    const list = byWs.get(s.workspaceId);
    if (list) list.push(s);
    else byWs.set(s.workspaceId, [s]);
  }
  // fromEntries defines own properties, so a key such as "__proto__" cannot touch the prototype
  return ok({ workspaces: workspaceList, sessionsByWorkspace: Object.fromEntries(byWs), conflicts: findConflicts(sessions, workspaceList) });
}

function usage(c: ApiContext, q: URLSearchParams): ApiResult {
  const now = Date.now();
  const to = intParam(q, 'to', now, 0, Number.MAX_SAFE_INTEGER)!;
  const from = intParam(q, 'from', Math.max(0, to - 30 * DAY), 0, Number.MAX_SAFE_INTEGER)!;
  if (from > to || to - from > 400 * DAY) badRequest();
  const g = single(q, 'groupBy') ?? 'day';
  if (!(GROUPS as readonly string[]).includes(g)) badRequest();
  const split = single(q, 'split');
  if (split !== undefined && (g !== 'day' || (split !== 'workspace' && split !== 'repo' && split !== 'model'))) badRequest();
  const rows = c.store.usageRows({ from, to });
  const repoOf = repoResolver(c.store.listWorkspaces());
  if (split !== undefined) return ok({ days: dayBreakdown(rows, split as 'workspace' | 'repo' | 'model', c.pricing, c.tz, { from, to }, repoOf) });
  return ok({ from, to, groupBy: g, groups: groupBy(rows, g as Group, c.pricing, c.tz, repoOf), totals: totals(rows, c.pricing) });
}

// Resolves decoded path segments after `/api/` to a handler, or null when no such route exists.
export function matchApi(c: ApiContext, seg: string[]): ApiHandler | null {
  const [a, id, sub] = seg;
  // Identifies a running Crow's Nest (the CLI checks it before starting a second one).
  if (seg.length === 1 && a === 'health') return async () => ok({ app: 'crowsnest', version: c.version ?? null });
  if (seg.length === 1 && a === 'overview') return async () => overview(c);
  if (seg.length === 1 && a === 'workspaces') return async () => workspaces(c);
  if (seg.length === 1 && a === 'usage') return async (q) => usage(c, q);
  if (id === undefined || id === '') return null;
  if (seg.length === 2 && a === 'sessions') return async () => sessionDetail(c, id);
  if (seg.length === 3 && a === 'sessions' && sub === 'events') return async (q) => sessionEvents(c, id, q);
  if (seg.length === 3 && a === 'events' && sub === 'detail') return async () => eventDetail(c, id);
  if (seg.length === 3 && a === 'jobs' && sub === 'output') return async (q) => jobOutput(c, id, q);
  return null;
}
