import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CursorStore } from '../../src/adapters/claude/adapter.ts';
import type { ClaudePaths } from '../../src/adapters/claude/paths.ts';
import { buildCollector, guardedCollector } from '../../src/cli/wire.ts';
import type { GitProbe } from '../../src/collector/git-probe.ts';
import type { Session } from '../../src/core/model.ts';
import type { CollectorRecord } from '../../src/core/ports.ts';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/hooks/notification-permission.json', import.meta.url), 'utf8')) as
  Record<string, unknown>;

function memCursors(): CursorStore & { m: Map<string, string> } {
  const m = new Map<string, string>();
  return { m,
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

const FX = fileURLToPath(new URL('../fixtures/', import.meta.url));
const noGit = { observe() {}, start() {}, stop() {} } as unknown as GitProbe;

// fs/promises cp: fs.cpSync silently copies nothing into a non-ASCII destination on Windows (Node 24).
async function fixtureHome(): Promise<{ root: string; paths: ClaudePaths }> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crowsnest giao nhận '));
  const home = path.join(root, 'claude home');
  const tempRoot = path.join(root, 'Temp', 'claude');
  await cp(path.join(FX, 'claude-home'), home, { recursive: true });
  await cp(path.join(FX, 'claude-temp'), tempRoot, { recursive: true });
  return { root, paths: { home, sessionsDir: path.join(home, 'sessions'), projectsDir: path.join(home, 'projects'), tempRoot,
    settingsFile: path.join(home, 'settings.json') } };
}

async function until(what: string, ms: number, cond: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const recKey = (r: CollectorRecord): string => `${r.kind}:${JSON.stringify(r.value)}`;

test('a failing store apply is reported once, advances no cursor, and the records are delivered on the next flush', async () => {
  const { root, paths } = await fixtureHome();
  const cursors = memCursors();
  const adapterErrors: unknown[] = [];
  const guardErrors: unknown[] = [];
  const collector = buildCollector({ paths, cursors, onError: (e) => adapterErrors.push(e), git: noGit, reconcileMs: 50 });
  const failed: CollectorRecord[] = [];
  const applied = new Set<string>();
  let fail = 1;
  let tailWrittenBeforeRetry = false;
  const g = guardedCollector(collector, (recs) => {
    if (fail-- > 0) { failed.push(...recs); throw new Error('SQLITE_FULL'); }
    if (applied.size === 0) tailWrittenBeforeRetry = [...cursors.m.keys()].some((k) => k.includes(':tail:'));
    for (const r of recs) applied.add(recKey(r));
  }, (e) => guardErrors.push(e));
  try {
    await until('retried delivery', 3000, () => failed.length > 0 && failed.every((r) => applied.has(recKey(r))));
    assert.equal(tailWrittenBeforeRetry, false, 'no tail cursor was persisted for undelivered records');
    await until('tail cursors persisted after delivery', 3000, () => [...cursors.m.keys()].some((k) => k.includes(':tail:')));
  } finally {
    await g.stop();
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(guardErrors.length, 1);
  assert.match(String(guardErrors[0]), /SQLITE_FULL/);
  assert.deepEqual(adapterErrors, [], 'the delivery failure is not reported a second time by the adapter');
});

test('a push while stopping is refused: the adapter persists nothing for it and reports nothing', async () => {
  const { root, paths } = await fixtureHome();
  const cursors = memCursors();
  const adapterErrors: unknown[] = [];
  const guardErrors: unknown[] = [];
  const collector = buildCollector({ paths, cursors, onError: (e) => adapterErrors.push(e), git: noGit, reconcileMs: 60_000 });
  const applied: CollectorRecord[] = [];
  let started!: () => void;
  const ready = new Promise<void>((r) => { started = r; });
  const g = guardedCollector(collector, (recs) => { applied.push(...recs); started(); }, (e) => guardErrors.push(e));
  try {
    await ready;
    await until('backfill persisted', 3000, () => [...cursors.m.keys()].some((k) => k.startsWith('claude:session:')));
    const before = applied.length;
    collector.ingestHook('claude-code', { session_id: 'eeee-late-hook', hook_event_name: 'UserPromptSubmit', cwd: 'D:\\Dự án' });
    await g.stop(); // the queued hook flushes while stopping
    assert.equal(applied.length, before, 'nothing applied after stop');
    assert.equal(cursors.m.has('claude:session:eeee-late-hook'), false, 'no summary persisted for an undelivered session');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(guardErrors, []);
  assert.deepEqual(adapterErrors, []);
});
