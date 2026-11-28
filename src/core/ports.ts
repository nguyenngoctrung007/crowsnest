import type { Job, Session, TimelineEvent, Usage, Workspace } from './model.ts';

export type CollectorRecord =
  | { kind: 'session'; value: Session } | { kind: 'job'; value: Job } | { kind: 'workspace'; value: Workspace }
  | { kind: 'usage'; value: Usage } | { kind: 'event'; value: TimelineEvent };
export interface CollectorSink { push(records: CollectorRecord[]): void; }
export interface CollectorQueries {
  readJobOutput(outputRef: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null>;
  readEventDetail(detailRef: string): Promise<string | null>;
}
export interface Collector extends CollectorQueries {
  start(sink: CollectorSink): Promise<void>;   // backfill, then live
  stop(): Promise<void>;
  ingestHook(agentKind: string, payload: unknown): void;  // opaque to server
}
