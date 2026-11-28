import { ClaudeCodeAdapter, type CursorStore } from '../adapters/claude/adapter.ts';
import type { ClaudePaths } from '../adapters/claude/paths.ts';
import { createCollector } from '../collector/collector.ts';
import { GitProbe } from '../collector/git-probe.ts';
import type { Collector } from '../core/ports.ts';

export interface WireOptions {
  paths: ClaudePaths;
  cursors: CursorStore;
  onError: (err: unknown) => void;
  git?: GitProbe;
}

// The collector exactly as `crowsnest start` runs it. Adapters are keyed by Session.agentKind: the server passes the
// kind from the hook route (/api/hooks/<agentKind>) to ingestHook, and ref prefixes use the same key.
export function buildCollector(o: WireOptions): Collector {
  const adapter = new ClaudeCodeAdapter({ paths: o.paths, cursors: o.cursors, onError: o.onError });
  return createCollector({ adapters: { 'claude-code': adapter }, git: o.git ?? new GitProbe() });
}
