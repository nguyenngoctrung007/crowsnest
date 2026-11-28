import type { Job, TimelineEvent } from '../core/model.ts';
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

// Job views with the per-job model resolved in one grouped query.
export function jobViews(store: Store, jobs: Job[]): JobView[] {
  const models = store.jobModels(jobs.map((j) => j.id));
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
