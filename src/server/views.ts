import type { Job, TimelineEvent, Usage } from '../core/model.ts';
import type { CollectorRecord } from '../core/ports.ts';
import type { Store } from './store/store.ts';

// API shapes. outputRef/detailRef are collector-private paths and never leave the server;
// clients refer to jobs and events by id and only learn whether the content exists.
export type JobView = Omit<Job, 'outputRef'> & { model: string | null; hasOutput: boolean };
export type EventView = Omit<TimelineEvent, 'detailRef'> & { hasDetail: boolean };
export type RecordView =
  | Exclude<CollectorRecord, { kind: 'job' } | { kind: 'event' }>
  | { kind: 'job'; value: JobView } | { kind: 'event'; value: EventView };

export function toJobView(job: Job, model: string | null): JobView {
  const { outputRef, ...rest } = job;
  return { ...rest, model, hasOutput: outputRef !== null };
}

export function toEventView(event: TimelineEvent): EventView {
  const { detailRef, ...rest } = event;
  return { ...rest, hasDetail: detailRef !== null };
}

// Most frequent model per job; ties go to the model seen latest.
export function jobModels(rows: Usage[]): Map<string, string> {
  const stats = new Map<string, Map<string, { n: number; last: number }>>();
  for (const r of rows) {
    if (r.jobId === null || r.model === null) continue;
    let byModel = stats.get(r.jobId);
    if (!byModel) { byModel = new Map(); stats.set(r.jobId, byModel); }
    const s = byModel.get(r.model) ?? { n: 0, last: -Infinity };
    s.n++;
    s.last = Math.max(s.last, r.timestamp);
    byModel.set(r.model, s);
  }
  const out = new Map<string, string>();
  for (const [jobId, byModel] of stats) {
    let best: [string, { n: number; last: number }] | null = null;
    for (const e of byModel) {
      if (!best || e[1].n > best[1].n || (e[1].n === best[1].n && e[1].last > best[1].last)) best = e;
    }
    if (best) out.set(jobId, best[0]);
  }
  return out;
}

// Job views for jobs of any sessions, loading usage once per distinct session.
export function jobViews(store: Store, jobs: Job[]): JobView[] {
  const models = new Map<string, string>();
  for (const sessionId of new Set(jobs.map((j) => j.sessionId))) {
    for (const [k, v] of jobModels(store.usageForSession(sessionId))) models.set(k, v);
  }
  return jobs.map((j) => toJobView(j, models.get(j.id) ?? null));
}

export function toRecordViews(store: Store, records: CollectorRecord[]): RecordView[] {
  const jobs = records.flatMap((r) => (r.kind === 'job' ? [r.value] : []));
  const views = jobViews(store, jobs); // same order as the job records
  let next = 0;
  return records.map((r): RecordView => {
    if (r.kind === 'job') return { kind: 'job', value: views[next++]! };
    if (r.kind === 'event') return { kind: 'event', value: toEventView(r.value) };
    return r;
  });
}
