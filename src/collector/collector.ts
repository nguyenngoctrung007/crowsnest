import type { Collector, CollectorQueries, CollectorRecord, CollectorSink } from '../core/ports.ts';
import { workspaceIdFor } from '../core/conflicts.ts';
import type { GitProbe } from './git-probe.ts';

export interface AgentAdapter extends CollectorQueries {
  start(sink: CollectorSink): Promise<void>;
  stop(): Promise<void>;
  ingestHook(payload: unknown): void;
}

// Ref prefixes written by earlier builds, which registered the Claude Code adapter under "claude".
// Refs stored in existing databases keep routing to the adapter now registered under its agentKind.
const LEGACY_REF_KINDS: Record<string, string> = { claude: 'claude-code' };

export function createCollector(opts: { adapters: Record<string, AgentAdapter>; git: GitProbe }): Collector {
  const { adapters, git } = opts;
  const own = (k: string): AgentAdapter | undefined => (Object.hasOwn(adapters, k) ? adapters[k] : undefined);

  const route = (ref: string): { adapter: AgentAdapter; raw: string } | null => {
    const i = ref.indexOf(':');
    if (i <= 0) return null;
    const kind = ref.slice(0, i);
    const adapter = own(kind) ?? (Object.hasOwn(LEGACY_REF_KINDS, kind) ? own(LEGACY_REF_KINDS[kind]!) : undefined);
    return adapter ? { adapter, raw: ref.slice(i + 1) } : null;
  };

  const wrap = (kind: string, sink: CollectorSink): CollectorSink => ({
    push(records: CollectorRecord[]) {
      const out = records.map((r): CollectorRecord => {
        switch (r.kind) {
          case 'session': {
            const s = r.value;
            if (!s.cwd) return r;
            git.observe(s.cwd, s.status !== 'ended');
            return { kind: 'session', value: { ...s, workspaceId: workspaceIdFor(s.cwd) } };
          }
          case 'job':
            return r.value.outputRef === null ? r
              : { kind: 'job', value: { ...r.value, outputRef: `${kind}:${r.value.outputRef}` } };
          case 'event':
            return r.value.detailRef === null ? r
              : { kind: 'event', value: { ...r.value, detailRef: `${kind}:${r.value.detailRef}` } };
          default:
            return r;
        }
      });
      sink.push(out);
    },
  });

  const stopAll = async (list: AgentAdapter[]): Promise<void> => {
    git.stop();
    await Promise.allSettled(list.map((a) => a.stop()));
  };

  return {
    async start(sink) {
      git.start(sink);
      const started: AgentAdapter[] = [];
      try {
        for (const [kind, a] of Object.entries(adapters)) {
          started.push(a); // include the failing one: it may be half-started
          await a.start(wrap(kind, sink));
        }
      } catch (err) {
        await stopAll(started);
        throw err;
      }
    },
    async stop() { await stopAll(Object.values(adapters)); },
    ingestHook(agentKind, payload) {
      try { own(agentKind)?.ingestHook(payload); } catch { /* never throw to the hook caller */ }
    },
    async readJobOutput(ref, maxBytes) {
      const r = route(ref);
      return r ? r.adapter.readJobOutput(r.raw, maxBytes) : null;
    },
    async readEventDetail(ref) {
      const r = route(ref);
      return r ? r.adapter.readEventDetail(r.raw) : null;
    },
  };
}
