import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../../src/server/store/schema.ts';
import { Store } from '../../src/server/store/store.ts';
import type { CollectorRecord } from '../../src/core/ports.ts';
import type { Job, Session, TimelineEvent, Usage, Workspace } from '../../src/core/model.ts';

const session = (o: Partial<Session> = {}): Session => ({
  id: 's1', agentKind: 'claude-code', agentVersion: '2.0.0', mode: 'interactive', cwd: 'C:\\Dự án\\my app',
  workspaceId: 'c:\\Dự án\\my app', name: null, entrypoint: 'cli', pid: 42, status: 'working', statusSource: 'hook',
  waitingReason: null, startedAt: 1000, lastActivityAt: 2000, endedAt: null, model: 'opus', ...o });
const workspace = (o: Partial<Workspace> = {}): Workspace => ({
  id: 'c:\\w', path: 'C:\\w', repoRoot: 'C:\\w', remoteUrl: 'git@x:y.git', isWorktree: false, branch: 'main',
  dirty: false, ahead: 0, behind: 1, lastCheckedAt: 5, ...o });
const usage = (o: Partial<Usage> = {}): Usage => ({
  messageId: 'm1', sessionId: 's1', jobId: null, model: 'opus', timestamp: 1500, inputTokens: 1, outputTokens: 2,
  cacheCreationTokens: 3, cacheReadTokens: 4, thinkingTokens: 1, ...o });
const event = (o: Partial<TimelineEvent> = {}): TimelineEvent => ({
  id: 'e1', sessionId: 's1', jobId: null, timestamp: 100, type: 'tool_call', toolName: 'Bash', durationMs: null,
  snippet: 'ls', detailRef: null, ...o });
const job = (o: Partial<Job> = {}): Job => ({
  id: 'j1', sessionId: 's1', kind: 'background_command', description: 'd', status: 'running', exitCode: null,
  startedAt: 1, endedAt: null, outputRef: null, ...o });

test('apply upserts session and returns it as changed', () => {
  const s = Store.open(':memory:');
  const changed = s.apply([{ kind: 'session', value: session() }]);
  assert.deepEqual(changed, [{ kind: 'session', value: session() }]);
  assert.deepEqual(s.getSession('s1'), session());
  assert.equal(s.getSession('nope'), null);
  s.close();
});

test('apply returns nothing when record is identical', () => {
  const s = Store.open(':memory:');
  const recs: CollectorRecord[] = [{ kind: 'session', value: session() }, { kind: 'workspace', value: workspace() },
    { kind: 'job', value: job() }, { kind: 'event', value: event() }, { kind: 'usage', value: usage() }];
  assert.equal(s.apply(recs).length, 5);
  assert.deepEqual(s.apply(recs), []);
  const upd = s.apply([{ kind: 'session', value: session({ status: 'idle' }) }]);
  assert.equal(upd.length, 1);
  assert.equal(s.getSession('s1')?.status, 'idle');
  assert.deepEqual(s.getJob('j1'), job());
  assert.deepEqual(s.getEvent('e1'), event());
  assert.deepEqual(s.listWorkspaces(), [workspace()]);
  s.close();
});

test('usage with same messageId is stored once; token columns keep the max (R19)', () => {
  const s = Store.open(':memory:');
  s.apply([{ kind: 'session', value: session() }]);
  assert.equal(s.apply([{ kind: 'usage', value: usage() }]).length, 1);
  // identical or lower values: not a change
  assert.equal(s.apply([{ kind: 'usage', value: usage() }]).length, 0);
  assert.equal(s.apply([{ kind: 'usage', value: usage({ outputTokens: 1, timestamp: 1600 }) }]).length, 0);
  // a later duplicate line with more output tokens raises the count and keeps the earliest timestamp
  const changed = s.apply([{ kind: 'usage', value: usage({ outputTokens: 50, inputTokens: 0, timestamp: 1700, model: 'other', jobId: 'j9' }) }]);
  assert.equal(changed.length, 1);
  assert.deepEqual(changed[0]!.value, usage({ outputTokens: 50 }));
  assert.equal(s.apply([{ kind: 'usage', value: usage({ timestamp: 1400 }) }]).length, 0, 'only the timestamp moved: stored, not reported');
  const rows = s.usageRows({ from: 0, to: 9999 });
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.inputTokens, rows[0]!.outputTokens, rows[0]!.timestamp, rows[0]!.model, rows[0]!.jobId],
    [1, 50, 1400, 'opus', null]);
  assert.equal(rows[0]!.workspaceId, 'c:\\Dự án\\my app');
  assert.equal(s.usageRows({ from: 2000, to: 3000 }).length, 0);
  s.close();
});

test('null workspaceId does not overwrite remembered workspace', () => {
  const s = Store.open(':memory:');
  s.apply([{ kind: 'session', value: session() }, { kind: 'workspace', value: workspace() }]);
  s.apply([{ kind: 'session', value: session({ workspaceId: null, status: 'ended' }) },
    { kind: 'workspace', value: workspace({ repoRoot: null, remoteUrl: null, branch: 'dev' }) }]);
  const got = s.getSession('s1')!;
  assert.equal(got.workspaceId, 'c:\\Dự án\\my app');
  assert.equal(got.status, 'ended');
  const w = s.listWorkspaces()[0]!;
  assert.equal(w.repoRoot, 'C:\\w');
  assert.equal(w.remoteUrl, 'git@x:y.git');
  assert.equal(w.branch, 'dev');
  s.close();
});

test('listEvents pages by timestamp desc', () => {
  const s = Store.open(':memory:');
  s.apply([1, 2, 3, 4, 5].map((n): CollectorRecord => ({ kind: 'event',
    value: event({ id: `e${n}`, timestamp: n * 10, type: n % 2 ? 'tool_call' : 'user_message' }) })));
  assert.deepEqual(s.listEvents('s1', { limit: 2 }).map((e) => e.id), ['e5', 'e4']);
  assert.deepEqual(s.listEvents('s1', { before: 40, limit: 2 }).map((e) => e.id), ['e3', 'e2']);
  assert.deepEqual(s.listEvents('s1', { limit: 10, types: ['tool_call'] }).map((e) => e.id), ['e5', 'e3', 'e1']);
  s.close();
});

test('lastActivityEvents: newest tool_call/assistant_message per session, other types ignored', () => {
  const s = Store.open(':memory:');
  s.apply([
    event({ id: 'a1', sessionId: 'a', timestamp: 10, type: 'tool_call' }),
    event({ id: 'a2', sessionId: 'a', timestamp: 20, type: 'assistant_message' }),
    event({ id: 'a3', sessionId: 'a', timestamp: 30, type: 'tool_result' }),
    event({ id: 'a4', sessionId: 'a', timestamp: 40, type: 'user_message' }),
    event({ id: 'b1', sessionId: 'b', timestamp: 5, type: 'status_changed' }),
    event({ id: 'c1', sessionId: 'c', timestamp: 7, type: 'tool_call' }),
    event({ id: 'c2', sessionId: 'c', timestamp: 7, type: 'tool_call' }),
  ].map((value): CollectorRecord => ({ kind: 'event', value })));
  const m = s.lastActivityEvents(['a', 'b', 'c', 'zzz']);
  assert.equal(m.get('a')?.id, 'a2');
  assert.equal(m.has('b'), false);
  assert.equal(m.get('c')?.id, 'c2'); // same timestamp: higher id wins
  assert.equal(m.has('zzz'), false);
  s.close();
});

test('list filters for sessions and jobs', () => {
  const s = Store.open(':memory:');
  s.apply([{ kind: 'session', value: session() },
    { kind: 'session', value: session({ id: 's2', mode: 'automated', status: 'idle' }) },
    { kind: 'job', value: job() }, { kind: 'job', value: job({ id: 'j2', status: 'failed', startedAt: 50 }) }]);
  assert.equal(s.listSessions().length, 2);
  assert.deepEqual(s.listSessions({ mode: 'automated' }).map((x) => x.id), ['s2']);
  assert.deepEqual(s.listSessions({ status: ['working'] }).map((x) => x.id), ['s1']);
  assert.deepEqual(s.listJobs({ status: ['failed'] }).map((x) => x.id), ['j2']);
  assert.deepEqual(s.listJobs({ sessionId: 's1', since: 10 }).map((x) => x.id), ['j2']);
  s.close();
});

test('cursors round-trip', () => {
  const s = Store.open(':memory:');
  assert.equal(s.getCursor('a'), null);
  s.setCursor('a', '10');
  s.setCursor('a', '20');
  assert.equal(s.getCursor('a'), '20');
  s.close();
});

test('cursor batch writes, deletes and prefix listing', () => {
  const s = Store.open(':memory:');
  s.setCursors([['p:a', '1'], ['p:b', '2'], ['q:c', '3'], ['p%_', '4']]);
  assert.deepEqual(s.listCursors('p:'), [['p:a', '1'], ['p:b', '2']]);
  assert.deepEqual(s.listCursors('p%'), [['p%_', '4']], 'prefix is literal, not a LIKE pattern');
  s.setCursors([['p:a', null], ['p:b', '22']]);
  assert.deepEqual(s.listCursors('p:'), [['p:b', '22']]);
  s.deleteCursor('q:c');
  assert.equal(s.getCursor('q:c'), null);
  s.close();
});

test('cursor batch is atomic', () => {
  const s = Store.open(':memory:');
  s.setCursor('k', 'old');
  assert.throws(() => s.setCursors([['k', 'new'], [{} as unknown as string, 'x']]));
  assert.equal(s.getCursor('k'), 'old');
  s.close();
});

test('opening an existing db re-runs no migrations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cn-store-'));
  const file = join(dir, 'db.sqlite');
  try {
    const a = Store.open(file);
    a.apply([{ kind: 'session', value: session() }]);
    a.close();
    const raw = new DatabaseSync(file);
    const v1 = raw.prepare('SELECT schema_version AS v FROM meta').all();
    raw.close();
    const b = Store.open(file);
    assert.equal(b.getSession('s1')?.id, 's1');
    b.close();
    const raw2 = new DatabaseSync(file);
    const v2 = raw2.prepare('SELECT schema_version AS v FROM meta').all();
    raw2.close();
    assert.deepEqual(v1.map((r) => ({ ...r })), [{ v: MIGRATIONS.length }]);
    assert.deepEqual(v2, v1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('all queries use bound parameters', () => {
  const s = Store.open(':memory:');
  const evil = "'; DROP TABLE sessions;--";
  s.apply([{ kind: 'session', value: session({ id: evil }) }, { kind: 'event', value: event({ sessionId: evil }) }]);
  assert.equal(s.getSession(evil)?.id, evil);
  assert.equal(s.listEvents(evil, { limit: 5 }).length, 1);
  assert.equal(s.listSessions().length, 1);
  s.setCursor(evil, evil);
  assert.equal(s.getCursor(evil), evil);
  s.close();
});

test('apply returns the stored row and ignores COALESCE-kept nulls', () => {
  const s = Store.open(':memory:');
  s.apply([{ kind: 'session', value: session() }, { kind: 'workspace', value: workspace() }]);
  assert.deepEqual(s.apply([{ kind: 'session', value: session({ workspaceId: null }) },
    { kind: 'workspace', value: workspace({ repoRoot: null, remoteUrl: null }) }]), []);
  const out = s.apply([{ kind: 'session', value: session({ workspaceId: null, status: 'idle' }) },
    { kind: 'workspace', value: workspace({ repoRoot: null, branch: 'dev' }) }]);
  assert.equal(out.length, 2);
  assert.equal((out[0]!.value as Session).workspaceId, 'c:\\Dự án\\my app');
  assert.equal((out[1]!.value as Workspace).repoRoot, 'C:\\w');
  s.close();
});

test('failed batch rolls back and propagates the original error', () => {
  const s = Store.open(':memory:');
  const bad = session({ id: 's2', agentKind: null as unknown as string });
  assert.throws(() => s.apply([{ kind: 'session', value: session() }, { kind: 'session', value: bad }]),
    /NOT NULL/);
  assert.equal(s.getSession('s1'), null);
  assert.equal(s.apply([{ kind: 'session', value: session() }]).length, 1);
  s.close();
});

test('listEvents pages across equal timestamps via beforeId and clamps limit', () => {
  const s = Store.open(':memory:');
  s.apply(['a', 'b', 'c', 'd'].map((id): CollectorRecord => ({ kind: 'event', value: event({ id, timestamp: 10 }) })));
  const p1 = s.listEvents('s1', { limit: 2 });
  assert.deepEqual(p1.map((e) => e.id), ['d', 'c']);
  const last = p1[1]!;
  const p2 = s.listEvents('s1', { before: last.timestamp, beforeId: last.id, limit: 2 });
  assert.deepEqual(p2.map((e) => e.id), ['b', 'a']);
  assert.equal(s.listEvents('s1', { limit: 0 }).length, 1);
  assert.equal(s.listEvents('s1', { limit: -5 }).length, 1);
  s.close();
});

test('usageForSession returns that session rows ordered by time', () => {
  const s = Store.open(':memory:');
  s.apply([{ kind: 'usage', value: usage({ messageId: 'b', timestamp: 20 }) },
    { kind: 'usage', value: usage({ messageId: 'a', timestamp: 10, jobId: 'j1' }) },
    { kind: 'usage', value: usage({ messageId: 'c', sessionId: 's2' }) }]);
  assert.deepEqual(s.usageForSession('s1').map((u) => u.messageId), ['a', 'b']);
  assert.equal(s.usageForSession('s1')[0]!.jobId, 'j1');
  assert.deepEqual(s.usageForSession('nope'), []);
  s.close();
});

test('usage session index exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crowsnest-idx-'));
  try {
    Store.open(join(dir, 'db.sqlite')).close();
    const raw = new DatabaseSync(join(dir, 'db.sqlite'));
    const idx = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_session'").all();
    raw.close();
    assert.equal(idx.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('jobModels picks the most frequent model per job, ties to the latest', () => {
  const s = Store.open(':memory:');
  s.apply([
    { kind: 'usage', value: usage({ messageId: 'a', jobId: 'j1', model: 'sonnet', timestamp: 1 }) },
    { kind: 'usage', value: usage({ messageId: 'b', jobId: 'j1', model: 'sonnet', timestamp: 2 }) },
    { kind: 'usage', value: usage({ messageId: 'c', jobId: 'j1', model: 'haiku', timestamp: 9 }) },
    { kind: 'usage', value: usage({ messageId: 'd', jobId: 'j2', model: 'haiku', timestamp: 1 }) },
    { kind: 'usage', value: usage({ messageId: 'e', jobId: 'j2', model: 'opus', timestamp: 5 }) },
    { kind: 'usage', value: usage({ messageId: 'f', jobId: 'j3', model: null, timestamp: 5 }) },
    { kind: 'usage', value: usage({ messageId: 'g', jobId: null, model: 'opus', timestamp: 5 }) },
  ]);
  const m = s.jobModels(['j1', 'j2', 'j3', 'nope']);
  assert.deepEqual([...m].sort(), [['j1', 'sonnet'], ['j2', 'opus']]);
  assert.equal(s.jobModels([]).size, 0);
  // full tie (count and last timestamp): alphabetical model wins, regardless of insertion order
  s.apply([
    { kind: 'usage', value: usage({ messageId: 't1', jobId: 'j9', model: 'zeta', timestamp: 7 }) },
    { kind: 'usage', value: usage({ messageId: 't2', jobId: 'j9', model: 'alpha', timestamp: 7 }) },
  ]);
  assert.equal(s.jobModels(['j9']).get('j9'), 'alpha');
  const many = Array.from({ length: 1200 }, (_, i) => `x${i}`).concat('j1');
  assert.equal(s.jobModels(many).get('j1'), 'sonnet');
  s.close();
});

test('listActiveJobs returns running jobs and jobs ended since', () => {
  const s = Store.open(':memory:');
  s.apply([{ kind: 'job', value: job({ id: 'run', status: 'running', endedAt: null }) },
    { kind: 'job', value: job({ id: 'new', status: 'failed', endedAt: 500 }) },
    { kind: 'job', value: job({ id: 'old', status: 'succeeded', endedAt: 10 }) },
    { kind: 'job', value: job({ id: 'unk', status: 'unknown', endedAt: null }) }]);
  assert.deepEqual(s.listActiveJobs(100).map((j) => j.id).sort(), ['new', 'run']);
  s.close();
});

test('listEvents rejects beforeId without before', () => {
  const s = Store.open(':memory:');
  assert.throws(() => s.listEvents('s1', { beforeId: 'e1', limit: 5 }), /beforeId requires before/);
  s.close();
});

test('opening a version-1 database migrates it, keeping data and adding later indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crowsnest-mig-'));
  const file = join(dir, 'v1.db');
  try {
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE meta (schema_version INTEGER NOT NULL)');
    raw.exec(MIGRATIONS[0]!);
    raw.exec('INSERT INTO meta (schema_version) VALUES (1)');
    raw.prepare('INSERT INTO cursors (key, value) VALUES (?, ?)').run('k', 'v');
    raw.prepare(`INSERT INTO usage (message_id, session_id, job_id, model, timestamp, input_tokens, output_tokens,
      cache_creation_tokens, cache_read_tokens, thinking_tokens) VALUES ('m1','s1','j1','sonnet',5,1,2,3,4,0)`).run();
    const before = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_usage_session','idx_usage_job')").all();
    assert.equal(before.length, 0);
    raw.close();

    const s = Store.open(file);
    assert.equal(s.getCursor('k'), 'v');
    assert.equal(s.usageForSession('s1')[0]!.messageId, 'm1');
    s.close();
    const check = new DatabaseSync(file);
    const names = check.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => (r as { name: string }).name);
    assert.ok(names.includes('idx_usage_session') && names.includes('idx_usage_job'), names.join());
    assert.equal((check.prepare('SELECT schema_version AS v FROM meta').get() as { v: number }).v, MIGRATIONS.length);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
