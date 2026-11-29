import { ClaudeCodeAdapter, type CursorStore } from '../adapters/claude/adapter.ts';
import type { ClaudePaths } from '../adapters/claude/paths.ts';
import { createCollector } from '../collector/collector.ts';
import { GitProbe } from '../collector/git-probe.ts';
import type { Collector, CollectorRecord } from '../core/ports.ts';

export interface WireOptions {
  paths: ClaudePaths;
  cursors: CursorStore;
  onError: (err: unknown) => void;
  git?: GitProbe;
  reconcileMs?: number; // tests only
}

// The collector exactly as `crowsnest start` runs it. Adapters are keyed by Session.agentKind: the server passes the
// kind from the hook route (/api/hooks/<agentKind>) to ingestHook, and ref prefixes use the same key.
export function buildCollector(o: WireOptions): Collector {
  // A refused delivery was already reported by guardedCollector (or is expected during shutdown): not reported twice.
  const onError = (err: unknown): void => { if (!(err instanceof DeliveryRefused)) o.onError(err); };
  const adapter = new ClaudeCodeAdapter({ paths: o.paths, cursors: o.cursors, onError, reconcileMs: o.reconcileMs });
  return createCollector({ adapters: { 'claude-code': adapter }, git: o.git ?? new GitProbe() });
}

// Thrown back into the adapter when records were not delivered, so it keeps them and skips its cursor writes (they are
// retried on its next flush, or re-read after a restart). Already reported (or expected, while stopping): adapters must
// not report it again.
export class DeliveryRefused extends Error {
  readonly reason: 'stopping' | 'failed';
  constructor(reason: 'stopping' | 'failed', cause?: unknown) {
    super(reason === 'stopping' ? 'stopping' : 'delivery failed', cause === undefined ? undefined : { cause });
    this.name = 'DeliveryRefused';
    this.reason = reason;
  }
}

// Starts the collector right away (the initial scan runs in the background) and makes shutdown safe against it:
// once stop() is called, pushes are refused (the store may be about to close) and stop() resolves only after the
// in-flight start() has settled, so the caller can close the store afterwards. A failing apply is reported and refused.
export function guardedCollector(
  collector: Collector,
  apply: (records: CollectorRecord[]) => void,
  onError: (err: unknown) => void,
): { started: Promise<void>; stop(): Promise<void> } {
  let stopping = false;
  const report = (err: unknown): void => { if (!(err instanceof DeliveryRefused)) onError(err); };
  const started = collector.start({
    push: (recs) => {
      if (stopping) throw new DeliveryRefused('stopping');
      try { apply(recs); } catch (err) { onError(err); throw new DeliveryRefused('failed', err); }
    },
  }).catch(report);
  return {
    started, // settles once the initial scan is done (or start failed)
    async stop() {
      stopping = true;
      try { await collector.stop(); } catch (err) { report(err); }
      await started;
    },
  };
}
