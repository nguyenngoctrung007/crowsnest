import { useEffect, useState } from 'preact/hooks';
import { EMPTY_CONTROL, fetchControl, isControlState, fetchOverview, type ControlState, type EventView, type JobView, type OverviewResp, type Session, type Workspace } from './api.ts';
import { useRefetch } from './hooks.ts';
import type { RecordView } from '../../src/server/views.ts';
import { mergeLastEvent, type LastEvent } from './overviewLogic.ts';

// In-memory store of everything the dashboard has seen, merged by kind + id (one Map per kind).
// API snapshots seed it, the SSE stream keeps it current, views subscribe and re-render.
export class LiveStore {
  readonly sessions = new Map<string, Session>();
  readonly jobs = new Map<string, JobView>();
  readonly workspaces = new Map<string, Workspace>();
  readonly events = new Map<string, EventView>(); // only for watched sessions (the stream carries all of them)
  readonly lastEvents = new Map<string, LastEvent>(); // newest tool call / assistant message per session
  version = 0;
  summaryVersion = 0; // bumps when sessions or usage change: totals and conflicts need a refetch
  readonly #watched = new Set<string>();
  readonly #listeners = new Set<() => void>();
  #timer: ReturnType<typeof setTimeout> | undefined;

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  }

  watchSession(id: string): () => void {
    this.#watched.add(id);
    return () => {
      this.#watched.delete(id);
      for (const [k, e] of this.events) if (e.sessionId === id) this.events.delete(k);
    };
  }

  seedSessions(list: Session[]): void { for (const s of list) this.sessions.set(s.id, s); this.#changed(false); }
  seedJobs(list: JobView[]): void { for (const j of list) this.jobs.set(j.id, j); this.#changed(false); }
  seedLastEvents(map: Record<string, LastEvent>): void {
    for (const [id, e] of Object.entries(map)) mergeLastEvent(this.lastEvents, id, e);
    this.#changed(false);
  }
  seedWorkspaces(list: Workspace[]): void { for (const w of list) this.workspaces.set(w.id, w); this.#changed(false); }
  seedEvents(list: EventView[]): void {
    for (const e of list) if (this.#watched.has(e.sessionId)) this.events.set(e.id, e);
    this.#changed(false);
  }

  apply(records: RecordView[]): void {
    let summary = false;
    for (const r of records) {
      switch (r.kind) {
        case 'session': this.sessions.set(r.value.id, r.value); summary = true; break;
        case 'job': this.jobs.set(r.value.id, r.value); break;
        case 'workspace': this.workspaces.set(r.value.id, r.value); break;
        case 'event':
          mergeLastEvent(this.lastEvents, r.value.sessionId, r.value);
          if (this.#watched.has(r.value.sessionId)) this.events.set(r.value.id, r.value); break;
        case 'usage': summary = true; break;
      }
    }
    this.#changed(summary);
  }

  // Coalesces bursts: listeners fire at most once per 100 ms.
  #changed(summary: boolean): void {
    if (summary) this.summaryVersion++;
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.version++;
      for (const fn of this.#listeners) fn();
    }, 100);
  }
}

export const store = new LiveStore();

const isRecord = (x: unknown): x is RecordView => {
  if (typeof x !== 'object' || x === null) return false;
  const r = x as { kind?: unknown; value?: unknown };
  return typeof r.kind === 'string' && typeof r.value === 'object' && r.value !== null;
};

// Connection state. `resyncs` increases every time the stream reopens after the first open: views refetch their snapshot.
const conn = { connected: false, resyncs: 0 };
const connListeners = new Set<() => void>();
const notifyConn = (): void => { for (const fn of connListeners) fn(); };

// Away mode + pending approvals (pushed over SSE as `control`, snapshot via GET /api/control).
let control: ControlState = EMPTY_CONTROL;
const controlListeners = new Set<() => void>();
export function setControl(c: ControlState): void {
  control = c;
  for (const fn of controlListeners) fn();
}
export async function refreshControl(): Promise<void> {
  try { const c = await fetchControl(); if (isControlState(c)) setControl(c); } catch { /* keep the last state */ }
}
export function useControl(): ControlState {
  useTick((fn) => { controlListeners.add(fn); return () => { controlListeners.delete(fn); }; });
  return control;
}

let started = false;
let attempts = 0;
let opened = false;

function connect(): void {
  const es = new EventSource('/api/stream');
  es.onopen = () => {
    attempts = 0;
    conn.connected = true;
    if (opened) conn.resyncs++; // the first open needs no refetch: views load their own snapshot on mount
    opened = true;
    notifyConn();
    void refreshControl(); // the SSE stream only pushes changes: take a snapshot on every (re)open
  };
  es.addEventListener('control', (ev) => {
    try {
      const data: unknown = JSON.parse((ev as MessageEvent<string>).data);
      if (isControlState(data)) setControl(data);
    } catch { /* ignore a malformed frame */ }
  });
  es.addEventListener('records', (ev) => {
    try {
      const data: unknown = JSON.parse((ev as MessageEvent<string>).data);
      if (Array.isArray(data)) store.apply(data.filter(isRecord));
    } catch { /* ignore a malformed frame */ }
  });
  es.onerror = () => {
    // Close and reconnect ourselves so the delay backs off (EventSource would retry every few seconds forever).
    es.close();
    conn.connected = false;
    notifyConn();
    const delay = Math.min(30_000, 1000 * 2 ** attempts) * (0.75 + Math.random() * 0.5);
    attempts++;
    setTimeout(connect, delay);
  };
}

export function startLive(): void {
  if (started) return;
  started = true;
  connect();
}

function useTick(subscribe: (fn: () => void) => () => void): void {
  const [, setN] = useState(0);
  useEffect(() => subscribe(() => setN((n) => n + 1)), []);
}

// Re-renders the caller whenever the store changes; returns the store.
export function useLive(): LiveStore {
  useTick((fn) => store.subscribe(fn));
  return store;
}

export function useConnection(): { connected: boolean; resyncs: number } {
  useTick((fn) => { connListeners.add(fn); return () => { connListeners.delete(fn); }; });
  return { connected: conn.connected, resyncs: conn.resyncs };
}

// /api/overview shared by everything that needs it at the same moment (the topbar's today totals and the Overview
// page refetch on the same store changes): a request started less than a second ago is reused, not repeated.
// Callers pass no signal (the request is shared); they drop a result their own signal has aborted.
let overviewInFlight: { at: number; p: Promise<OverviewResp> } | null = null;
export function sharedOverview(): Promise<OverviewResp> {
  if (!overviewInFlight || Date.now() - overviewInFlight.at > 1000) {
    const p = fetchOverview();
    overviewInFlight = { at: Date.now(), p };
    p.catch(() => { if (overviewInFlight?.p === p) overviewInFlight = null; });
  }
  return overviewInFlight.p;
}

// Today's token totals, kept fresh on every page: refetched (throttled, paused while the tab is hidden) whenever
// sessions or usage change or the stream reconnects. All callers share one value.
let today: OverviewResp['today'] | null = null;
const todayListeners = new Set<() => void>();
export function useToday(): OverviewResp['today'] | null {
  const live = useLive();
  const { resyncs } = useConnection();
  useTick((fn) => { todayListeners.add(fn); return () => { todayListeners.delete(fn); }; });
  useRefetch(async (signal) => {
    const r = await sharedOverview();
    if (signal.aborted) return;
    today = r.today;
    for (const fn of todayListeners) fn();
  }, [resyncs, live.summaryVersion], 5000, true);
  return today;
}
