import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CursorStore } from '../../src/adapters/claude/adapter.ts';
import type { ClaudePaths } from '../../src/adapters/claude/paths.ts';
import { buildCollector } from '../../src/cli/wire.ts';
import type { GitProbe } from '../../src/collector/git-probe.ts';
import type { Session } from '../../src/core/model.ts';
import type { CollectorRecord } from '../../src/core/ports.ts';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/hooks/notification-permission.json', import.meta.url), 'utf8')) as
  Record<string, unknown>;

function memCursors(): CursorStore {
  const m = new Map<string, string>();
  return {
    get: (k) => m.get(k) ?? null, set: (k, v) => { m.set(k, v); }, delete: (k) => { m.delete(k); },
    setMany: (e) => { for (const [k, v] of e) { if (v === null) m.delete(k); else m.set(k, v); } },
    list: (p) => [...m].filter(([k]) => k.startsWith(p)).sort(),
  };
}

test('the collector wired like `crowsnest start` routes hooks posted for "claude-code" to the Claude adapter', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crowsnest dây nối '));
  const home = path.join(root, 'claude home'); // no files: nothing to scan
  const paths: ClaudePaths = { home, sessionsDir: path.join(home, 'sessions'), projectsDir: path.join(home, 'projects'),
    tempRoot: path.join(root, 'Temp', 'claude'), settingsFile: path.join(home, 'settings.json') };
  const git = { observe() {}, start() {}, stop() {} } as unknown as GitProbe;
  const collector = buildCollector({ paths, cursors: memCursors(), onError: (e) => { throw e; }, git });
  const got: CollectorRecord[] = [];
  let arrived: () => void = () => {};
  const seen = new Promise<void>((r) => { arrived = r; });
  try {
    await collector.start({ push: (recs) => { got.push(...recs); if (recs.some((r) => r.kind === 'session')) arrived(); } });
    collector.ingestHook('claude-code', fixture);
    await Promise.race([seen, new Promise((_, rej) => setTimeout(() => rej(new Error('hook never reached the adapter')), 2000))]);
    const s = got.filter((r) => r.kind === 'session').at(-1)!.value as Session;
    assert.equal(s.id, fixture.session_id);
    assert.equal(s.agentKind, 'claude-code');
    assert.equal(s.status, 'waiting_for_user');
    assert.equal(s.statusSource, 'hook');
  } finally {
    await collector.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
