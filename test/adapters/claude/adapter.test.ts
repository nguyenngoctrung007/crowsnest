import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CollectorRecord, CollectorSink } from '../../../src/core/ports.ts';
import type { Job, Session, TimelineEvent, Usage } from '../../../src/core/model.ts';
import type { ClaudePaths } from '../../../src/adapters/claude/paths.ts';
import { ClaudeCodeAdapter, type CursorStore } from '../../../src/adapters/claude/adapter.ts';

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');
const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const NOW = Date.parse('2026-11-28T05:00:00.000Z');

class MemCursors implements CursorStore {
  m = new Map<string, string>();
  get(k: string): string | null { return this.m.get(k) ?? null; }
  set(k: string, v: string): void { this.m.set(k, v); }
  delete(k: string): void { this.m.delete(k); }
  failNext = 0; // makes the next setMany calls throw (nothing written)
  setMany(entries: [string, string | null][]): void {
    if (this.failNext > 0) { this.failNext--; throw new Error('cursor store down'); }
    for (const [k, v] of entries) { if (v === null) this.m.delete(k); else this.m.set(k, v); }
  }
  list(prefix: string): [string, string][] { return [...this.m].filter(([k]) => k.startsWith(prefix)).sort(); }
}

interface Values { session: Session; job: Job; usage: Usage; event: TimelineEvent }

class Sink implements CollectorSink {
  batches: CollectorRecord[][] = [];
  push(records: CollectorRecord[]): void { this.batches.push(records); }
  get all(): CollectorRecord[] { return this.batches.flat(); }
  of<K extends keyof Values>(kind: K): Values[K][] {
    return this.all.filter((r) => r.kind === kind).map((r) => r.value) as Values[K][];
  }
  session(id: string): Session | undefined { return this.of('session').filter((s) => s.id === id).at(-1); }
  job(id: string): Job | undefined { return this.of('job').filter((j) => j.id === id).at(-1); }
  usage(id: string): Usage | undefined { return this.of('usage').find((u) => u.messageId === id); }
}

interface Env { root: string; paths: ClaudePaths; alive: Set<number>; cursors: MemCursors; now: { t: number } }

async function withEnv(fn: (e: Env) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crowsnest bộ chuyển đổi '));
  try {
    const home = path.join(root, 'claude home');
    const tempRoot = path.join(root, 'Temp', 'claude');
    await fs.cp(path.join(FX, 'claude-home'), home, { recursive: true });
    await fs.cp(path.join(FX, 'claude-temp'), tempRoot, { recursive: true });
    const paths: ClaudePaths = { home, sessionsDir: path.join(home, 'sessions'), projectsDir: path.join(home, 'projects'),
      tempRoot, settingsFile: path.join(home, 'settings.json') };
    await fn({ root, paths, alive: new Set([111]), cursors: new MemCursors(), now: { t: NOW } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function adapter(e: Env, reconcileMs = 60_000, onError?: (err: unknown) => void): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({ paths: e.paths, cursors: e.cursors, now: () => e.now.t, reconcileMs,
    isAlive: (pid) => e.alive.has(pid), onError });
}

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function running(e: Env, fn: (a: ClaudeCodeAdapter, s: Sink) => Promise<void>, reconcileMs?: number): Promise<void> {
  const a = adapter(e, reconcileMs);
  const s = new Sink();
  await a.start(s);
  try { await fn(a, s); } finally { await a.stop(); }
}

const mainFile = (e: Env) => path.join(e.paths.projectsDir, 'd--Work-space-D-n', `${A}.jsonl`);

test('backfill emits sessions, usage, events, jobs from fixtures', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    const a = s.session(A)!;
    assert.equal(a.agentKind, 'claude-code');
    assert.equal(a.status, 'working');
    assert.equal(a.statusSource, 'inferred');
    assert.equal(a.mode, 'interactive');
    assert.equal(a.name, 'Fixture one');
    assert.equal(a.pid, 111);
    assert.equal(a.cwd, 'd:\\Work space\\Dự án');
    assert.equal(a.entrypoint, 'claude-vscode');
    assert.equal(a.agentVersion, '2.1.332');
    assert.equal(a.workspaceId, null);
    assert.equal(a.model, 'claude-demo-2', 'latest main assistant model, never the subagent model');
    assert.equal(a.startedAt, 1795839161188, 'min of registry and transcript start');
    assert.equal(a.lastActivityAt, Date.parse('2026-11-28T04:13:00.000Z'));
    assert.equal(a.endedAt, null);

    const s1 = s.session('sess-0001')!;
    assert.equal(s1.status, 'ended', 'not in the registry: ended');
    assert.equal(s1.mode, 'interactive');
    assert.equal(s1.cwd, 'C:\\demo\\app');
    assert.equal(s1.startedAt, Date.parse('2026-01-01T10:00:01.000Z'));
    assert.equal(s1.lastActivityAt, Date.parse('2026-01-01T10:00:05.000Z'));
    assert.equal(s1.endedAt, s1.lastActivityAt);

    const b = s.session(B)!;
    assert.equal(b.status, 'ended', 'dead pid');
    assert.equal(b.mode, 'automated');
    assert.equal(b.endedAt, NOW);

    assert.equal(s.usage('msg_1')!.inputTokens, 10);
    assert.equal(s.usage('msg_1')!.jobId, null);
    // line without timestamp falls back to the previous line's timestamp
    assert.equal(s.usage('msg_3')!.timestamp, Date.parse('2026-01-01T10:00:05.000Z'));
    const ev = s.of('event');
    assert.ok(ev.every((x: TimelineEvent) => x.timestamp > 0));
    const um = ev.find((x) => x.sessionId === 'sess-0001' && x.type === 'user_message')!;
    assert.doesNotMatch(um.snippet!, /ghp_/);
    assert.ok(um.detailRef!.startsWith(path.join(e.paths.projectsDir, 'C--demo-app', 'sess-0001.jsonl') + '#'));
    assert.equal(new Set(ev.map((x) => x.id)).size, ev.length, 'event ids are unique across main and subagent files');

    assert.deepEqual([s.job('ok')!.status, s.job('ok')!.exitCode], ['succeeded', 0]);
    assert.equal(s.job('ok')!.description, 'npm run build');
    assert.ok(s.job('ok')!.endedAt! > 0);
    assert.ok(s.job('ok')!.outputRef!.startsWith(e.paths.tempRoot));
    assert.deepEqual([s.job('fail')!.status, s.job('fail')!.exitCode], ['failed', 2]);
    assert.deepEqual([s.job('running')!.status, s.job('running')!.endedAt], ['unknown', null], 'no trailer, session dead');
    const sub = s.job('toolu_agent1')!;
    assert.deepEqual([sub.kind, sub.sessionId, sub.status, sub.description], ['subagent', A, 'succeeded', 'Explore the repo']);
    assert.ok(sub.endedAt! > 0);

    for (const batch of s.batches) assert.ok(batch.length <= 500);
  }));
});

test('backfill batches are at most 500 records', async () => {
  await withEnv(async (e) => {
    const lines = [];
    for (let i = 0; i < 1200; i++) {
      lines.push(JSON.stringify({ type: 'user', timestamp: new Date(NOW - 100_000 + i).toISOString(), sessionId: 'big-1',
        message: { role: 'user', content: `line ${i}` } }));
    }
    await fs.mkdir(path.join(e.paths.projectsDir, 'big'), { recursive: true });
    await fs.writeFile(path.join(e.paths.projectsDir, 'big', 'big-1.jsonl'), lines.join('\n') + '\n');
    await running(e, async (_a, s) => {
      assert.equal(s.of('event').filter((x) => x.sessionId === 'big-1').length, 1200);
      assert.ok(s.batches.length > 2);
      for (const batch of s.batches) assert.ok(batch.length <= 500, `batch of ${batch.length}`);
    });
  });
});

test('second start resumes from cursors and emits nothing new', async () => {
  await withEnv(async (e) => {
    const first = new Sink();
    const a1 = adapter(e);
    await a1.start(first);
    await a1.stop();
    assert.ok(first.of('usage').length > 0);
    assert.ok([...e.cursors.m.keys()].some((k) => k === `claude:tail:${mainFile(e)}`));
    const tail = JSON.parse(e.cursors.get(`claude:tail:${mainFile(e)}`)!);
    assert.equal(tail.offset, (await fs.stat(mainFile(e))).size);

    const second = new Sink();
    const a2 = adapter(e);
    await a2.start(second);
    await a2.stop();
    assert.equal(second.of('usage').length, 0);
    assert.equal(second.of('event').length, 0);
    for (const r of second.all) {
      const prev = first.all.filter((p) => p.kind === r.kind && (p.value as { id: string }).id === (r.value as { id: string }).id).at(-1);
      assert.deepEqual(r.value, prev?.value, `${r.kind} re-emitted with a change`);
    }
  });
});

test('appending a line emits within 1s', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    const line = JSON.stringify({ type: 'assistant', timestamp: '2026-11-28T04:20:00.000Z', sessionId: A,
      message: { id: 'msg_live', model: 'claude-demo-4', role: 'assistant', content: [{ type: 'text', text: 'live!' }],
        usage: { input_tokens: 1, output_tokens: 1 } } });
    const t0 = Date.now();
    await fs.appendFile(mainFile(e), line + '\n');
    await waitFor(() => s.usage('msg_live') !== undefined, 1000);
    assert.ok(Date.now() - t0 < 1000);
    await waitFor(() => s.session(A)?.model === 'claude-demo-4');
    assert.equal(s.session(A)!.lastActivityAt, Date.parse('2026-11-28T04:20:00.000Z'));
  }));
});

test('new registry file emits a working session', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    e.alive.add(333);
    await fs.writeFile(path.join(e.paths.sessionsDir, '333.json'), JSON.stringify({ pid: 333, sessionId: 'cccc-new',
      cwd: 'C:\\Users\\me\\Thư mục mới', kind: 'interactive', entrypoint: 'cli', status: 'busy', name: 'New one', startedAt: NOW }));
    await waitFor(() => s.session('cccc-new')?.status === 'working');
    const c = s.session('cccc-new')!;
    assert.deepEqual([c.pid, c.name, c.mode, c.cwd, c.startedAt], [333, 'New one', 'interactive', 'C:\\Users\\me\\Thư mục mới', NOW]);
  }));
});

test('deleting registry file marks session ended', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    assert.equal(s.session(A)!.status, 'working');
    e.now.t = NOW + 1000;
    await fs.rm(path.join(e.paths.sessionsDir, '111.json'));
    await waitFor(() => s.session(A)?.status === 'ended');
    assert.equal(s.session(A)!.endedAt, NOW + 1000);
    // the session's open subagent/background jobs are re-evaluated: nothing left running
    assert.ok(s.of('job').filter((j) => j.sessionId === A).every((j) => s.job(j.id)!.status !== 'running'));
  }));
});

test('reconcile catches registry changes without watch events', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    e.alive.delete(111); // process died, registry file left behind
    await waitFor(() => s.session(A)?.status === 'ended');
  }, 50));
});

test('R16b: a new pid for a known session resets its status', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    e.alive.delete(111);
    await fs.rm(path.join(e.paths.sessionsDir, '111.json'));
    await waitFor(() => s.session(A)?.status === 'ended');
    e.alive.add(444);
    await fs.writeFile(path.join(e.paths.sessionsDir, '444.json'), JSON.stringify({ pid: 444, sessionId: A,
      cwd: 'd:\\Work space\\Dự án', kind: 'interactive', entrypoint: 'cli', status: 'busy' }));
    await waitFor(() => s.session(A)?.pid === 444);
    const a = s.session(A)!;
    assert.deepEqual([a.status, a.endedAt], ['working', null]);
  }, 50));
});

test('a session ended and later resumed by the same process (same pid) is revived by a newer registry status', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    const regFile = path.join(e.paths.sessionsDir, '111.json');
    const entry = JSON.parse(await fs.readFile(regFile, 'utf8')) as Record<string, unknown>;
    e.now.t = NOW + 1000;
    a.ingestHook({ session_id: A, hook_event_name: 'SessionEnd', cwd: '/w' }); // e.g. /clear
    await waitFor(() => s.session(A)?.status === 'ended');
    // a registry write from before the end does not revive it
    await fs.writeFile(regFile, JSON.stringify({ ...entry, status: 'idle', statusUpdatedAt: NOW + 500, updatedAt: NOW + 500 }));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(s.session(A)!.status, 'ended');
    // /resume in the same process: the registry reports it again after the end
    await fs.writeFile(regFile, JSON.stringify({ ...entry, status: 'idle', statusUpdatedAt: NOW + 5000, updatedAt: NOW + 5000 }));
    await waitFor(() => s.session(A)?.status === 'idle');
    const r = s.session(A)!;
    assert.deepEqual([r.pid, r.endedAt, r.statusSource], [111, null, 'inferred']);
  }, 50));
});

const hookFx = async (n: string) => JSON.parse(await fs.readFile(path.join(FX, 'hooks', `${n}.json`), 'utf8'));

test('hook payload updates status with source hook', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    a.ingestHook(await hookFx('notification-permission'));
    await waitFor(() => s.session(A)?.status === 'waiting_for_user');
    assert.equal(s.session(A)!.statusSource, 'hook');
    assert.match(s.session(A)!.waitingReason!, /permission/);
    a.ingestHook(await hookFx('stop'));
    await waitFor(() => s.session(A)?.status === 'idle');
    // unknown session: a minimal session is created with the payload cwd
    a.ingestHook({ session_id: 'dddd-hook-only', hook_event_name: 'UserPromptSubmit', cwd: 'D:\\Dự án\\x', extra: 1 });
    await waitFor(() => s.session('dddd-hook-only') !== undefined);
    const d = s.session('dddd-hook-only')!;
    assert.deepEqual([d.status, d.statusSource, d.cwd, d.agentKind], ['working', 'hook', 'D:\\Dự án\\x', 'claude-code']);
  }));
});

test('hook tool_use_id is used: a sibling PostToolUse keeps the permission wait, a PostToolUse of the waiting tool clears it', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    const base = { session_id: A, cwd: '/w' };
    a.ingestHook({ ...base, hook_event_name: 'Notification', notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash', tool_use_id: 'toolu_A' });
    await waitFor(() => s.session(A)?.status === 'waiting_for_user');
    a.ingestHook({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_B' });
    a.ingestHook({ ...base, hook_event_name: 'Notification', notification_type: 'auth_success', message: 'flush marker' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(s.session(A)!.status, 'waiting_for_user');
    a.ingestHook({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_A' });
    await waitFor(() => s.session(A)?.status === 'working');
  }));
});

test('R16a: new transcript activity clears waiting', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    e.now.t = Date.parse('2026-11-28T04:14:00.000Z');
    a.ingestHook(await hookFx('notification-permission'));
    await waitFor(() => s.session(A)?.status === 'waiting_for_user');
    await fs.appendFile(mainFile(e), JSON.stringify({ type: 'user', timestamp: '2026-11-28T04:14:05.000Z', sessionId: A,
      message: { role: 'user', content: 'go on' } }) + '\n');
    await waitFor(() => s.session(A)?.status === 'working');
    assert.equal(s.session(A)!.waitingReason, null);
  }));
});

test('malformed hook payload is ignored', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    const before = s.all.length;
    for (const p of [null, 'x', 42, [], {}, { session_id: 1, hook_event_name: 'Stop' }, { session_id: A },
      { session_id: '', hook_event_name: 'Stop' }, { session_id: A, hook_event_name: 7 }, { session_id: 'x'.repeat(500), hook_event_name: 'Stop' }]) {
      a.ingestHook(p);
    }
    a.ingestHook({ session_id: A, hook_event_name: 'Notification', notification_type: 5, message: { evil: true } });
    await a.stop();
    assert.equal(s.all.length, before);
    assert.equal(s.session(A)!.status, 'working');
  }));
});

test('readEventDetail returns the redacted line and refuses anything else', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    const um = s.of('event').find((x) => x.sessionId === 'sess-0001' && x.type === 'user_message')!;
    const text = await a.readEventDetail(um.detailRef!);
    assert.ok(text);
    assert.match(text!, /please deploy/);
    assert.doesNotMatch(text!, /ghp_x/);
    assert.ok(!text!.includes('\n'));

    const outside = path.join(e.root, 'outside.jsonl');
    await fs.writeFile(outside, '{"secret":true}\n');
    assert.equal(await a.readEventDetail(`${outside}#0`), null);
    const traversal = path.join(e.paths.projectsDir, '..', '..', 'outside.jsonl');
    assert.equal(await a.readEventDetail(`${traversal}#0`), null);
    assert.equal(await a.readEventDetail(`${path.join(e.paths.sessionsDir, '111.json')}#0`), null);
    const [file, off] = [um.detailRef!.slice(0, um.detailRef!.lastIndexOf('#')), Number(um.detailRef!.split('#').at(-1))];
    assert.equal(await a.readEventDetail(`${file}#${off + 1}`), null, 'not a line start');
    assert.equal(await a.readEventDetail(`${file}#999999999`), null);
    assert.equal(await a.readEventDetail(`${file}#-1`), null);
    assert.equal(await a.readEventDetail(`${file}`), null);
    assert.equal(await a.readEventDetail('relative.jsonl#0'), null);
  }));
});

test('readJobOutput reads task output under tempRoot only', async () => {
  await withEnv((e) => running(e, async (a, s) => {
    const r = await a.readJobOutput(s.job('fail')!.outputRef!, 10_000);
    assert.match(r!.text, /exited with code 2/);
    assert.equal(await a.readJobOutput(path.join(e.paths.sessionsDir, '111.json'), 10_000), null);
  }));
});

test('subagent file usage carries jobId', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    assert.equal(s.usage('msg_s1')!.jobId, 'toolu_agent1', 'mapped through agent-<id>.meta.json toolUseId');
    assert.equal(s.usage('msg_s1')!.sessionId, A);
    assert.equal(s.usage('msg_s2')!.jobId, 'agent-ffff0000', 'unmapped: synthetic job id');
    const j = s.job('agent-ffff0000')!;
    assert.deepEqual([j.kind, j.sessionId, j.status], ['subagent', A, 'running']);
    assert.ok(s.of('event').filter((x) => x.jobId === 'toolu_agent1').length > 0);
  }));
});

test('subagent mapping learned from toolUseResult.agentId when there is no meta file', async () => {
  await withEnv(async (e) => {
    const sub = path.join(e.paths.projectsDir, 'd--Work-space-D-n', A, 'subagents');
    await fs.rm(path.join(sub, 'agent-a1b2c3.meta.json'));
    await running(e, async (_a, s) => {
      await fs.appendFile(path.join(sub, 'agent-a1b2c3.jsonl'), JSON.stringify({ type: 'assistant', timestamp: '2026-11-28T04:12:58.000Z',
        sessionId: A, message: { id: 'msg_s3', model: 'claude-demo-3', role: 'assistant', content: [{ type: 'text', text: 'more' }],
          usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n');
      await waitFor(() => s.usage('msg_s3') !== undefined);
      assert.equal(s.usage('msg_s3')!.jobId, 'toolu_agent1');
    });
  });
});

test('tolerates missing directories and picks them up later', async () => {
  await withEnv(async (e) => {
    await fs.rm(e.paths.home, { recursive: true });
    await fs.rm(e.paths.tempRoot, { recursive: true });
    await running(e, async (_a, s) => {
      assert.equal(s.all.length, 0);
      await fs.mkdir(path.join(e.paths.projectsDir, 'late'), { recursive: true });
      await fs.mkdir(e.paths.sessionsDir, { recursive: true });
      await fs.writeFile(path.join(e.paths.sessionsDir, '111.json'), JSON.stringify({ pid: 111, sessionId: 'late-1', kind: 'interactive', status: 'busy' }));
      await fs.writeFile(path.join(e.paths.projectsDir, 'late', 'late-1.jsonl'), JSON.stringify({ type: 'user',
        timestamp: '2026-11-28T04:30:00.000Z', sessionId: 'late-1', message: { role: 'user', content: 'hi' } }) + '\n');
      await waitFor(() => s.of('event').some((x) => x.sessionId === 'late-1'), 2000);
      assert.equal(s.session('late-1')!.status, 'working');
    }, 50);
  });
});

const ALL_USAGE = ['msg_1', 'msg_2', 'msg_3', 'msg_a1', 'msg_a2', 'msg_s1', 'msg_s2'];
const ALL_JOBS = ['ok', 'fail', 'running', 'toolu_agent1', 'agent-ffff0000'];

test('stop during backfill loses nothing: a restart emits every session and job', async () => {
  await withEnv(async (e) => {
    const a1 = adapter(e);
    const s1 = new Sink();
    let stopping: Promise<void> | null = null;
    await a1.start({ push(r) { s1.push(r); stopping ??= a1.stop(); } });
    await stopping;
    assert.equal(s1.of('session').length, 0, 'stopped before sessions settled');
    const s2 = new Sink();
    const a2 = adapter(e);
    await a2.start(s2);
    await a2.stop();
    for (const id of [A, B, 'sess-0001']) assert.ok(s2.session(id), id);
    for (const id of ALL_JOBS) assert.ok(s2.job(id), id);
    for (const id of ALL_USAGE) assert.ok(s2.usage(id), id);
  });
});

test('a failing sink push is reported and retried without loss', async () => {
  await withEnv(async (e) => {
    const errors: unknown[] = [];
    const s = new Sink();
    let fail = 1;
    const a = adapter(e, 50, (err) => errors.push(err));
    await a.start({ push(r) { if (fail-- > 0) throw new Error('sink down'); s.push(r); } });
    try {
      await waitFor(() => ALL_JOBS.every((id) => s.job(id)) && [A, B, 'sess-0001'].every((id) => s.session(id)), 3000);
      for (const id of ALL_USAGE) assert.ok(s.usage(id), id);
      assert.equal(s.session(A)!.status, 'working');
      assert.equal(s.session('sess-0001')!.status, 'ended');
    } finally { await a.stop(); }
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /sink down/);
  });
});

test('a failing cursor write is retried; nothing is persisted half-way', async () => {
  await withEnv(async (e) => {
    e.cursors.failNext = 1;
    await running(e, async () => {
      assert.equal(e.cursors.get(`claude:tail:${mainFile(e)}`), null, 'the failed batch wrote nothing');
      await waitFor(() => e.cursors.get(`claude:tail:${mainFile(e)}`) !== null, 3000);
    }, 50);
    const second = new Sink();
    const a2 = adapter(e);
    await a2.start(second);
    await a2.stop();
    assert.equal(second.of('usage').length, 0);
  });
});

test('R18: registry waiting with waitingFor shows waiting_for_user', async () => {
  await withEnv(async (e) => {
    e.alive.add(222);
    await running(e, async (_a, s) => {
      const b = s.session(B)!;
      assert.deepEqual([b.status, b.statusSource, b.waitingReason], ['waiting_for_user', 'inferred', 'permission prompt']);
    });
  });
});

test('R18d: backfill feeds no transcript status input (no stale waiting/working from history)', async () => {
  await withEnv(async (e) => {
    // the registry says waiting; history (no pending tool uses) must not clear it
    await fs.writeFile(path.join(e.paths.sessionsDir, '111.json'), JSON.stringify({ pid: 111, sessionId: A, kind: 'interactive',
      status: 'waiting', waitingFor: 'input needed' }));
    await running(e, async (_a, s) => {
      assert.deepEqual([s.session(A)!.status, s.session(A)!.waitingReason], ['waiting_for_user', 'input needed']);
    });
  });
});

test('readEventDetail redacts before truncating a long line', async () => {
  await withEnv((e) => running(e, async (a) => {
    const file = path.join(e.paths.projectsDir, 'C--demo-app', 'long.jsonl');
    const prefix = '{"type":"user","message":{"role":"user","content":"';
    const pad = 'a '.repeat(Math.floor((64 * 1024 - prefix.length - 12) / 2));
    await fs.writeFile(file, `${prefix}${pad}ghp_${'Z'.repeat(40)} tail"}}\n`);
    const text = await a.readEventDetail(`${file}#0`);
    assert.ok(text);
    assert.ok(Buffer.byteLength(text!) <= 64 * 1024);
    assert.doesNotMatch(text!, /ghp_/);
  }));
});

test('startup GC drops cursors of vanished files and summaries of sessions ended over 30 days ago', async () => {
  await withEnv(async (e) => {
    const old = NOW - 40 * 24 * 3600 * 1000;
    const c = e.cursors;
    c.set(`claude:tail:${path.join(e.paths.projectsDir, 'gone', 'gone.jsonl')}`, '{"offset":5,"size":5}');
    c.set('claude:session:old-1', JSON.stringify({ id: 'old-1', st: { status: 'ended' }, tx: {}, openJobs: [], endedAt: old }));
    c.set('claude:job:old-job', JSON.stringify({ job: { id: 'old-job', sessionId: 'old-1', status: 'succeeded' } }));
    c.set('claude:agent:old-agent', 'old-job');
    c.set('claude:session:recent-1', JSON.stringify({ id: 'recent-1', st: { status: 'ended' }, tx: {}, openJobs: [], endedAt: NOW - 1000 }));
    c.set('claude:live', JSON.stringify(['old-1']));
    await running(e, async () => {});
    assert.deepEqual(c.list('claude:tail:').filter(([k]) => k.includes('gone')), []);
    assert.equal(c.get('claude:session:old-1'), null);
    assert.equal(c.get('claude:job:old-job'), null);
    assert.equal(c.get('claude:agent:old-agent'), null);
    assert.ok(c.get('claude:session:recent-1'));
    assert.ok(!JSON.parse(c.get('claude:live')!).includes('old-1'));
  });
});

test('a transcript truncated and regrown past the old offset is re-read from the start', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    const size = (await fs.stat(mainFile(e))).size;
    const line = JSON.stringify({ type: 'assistant', timestamp: '2026-11-28T04:40:00.000Z', sessionId: A,
      message: { id: 'msg_regrown', model: 'claude-demo-2', role: 'assistant', content: [{ type: 'text', text: 'new file' }],
        usage: { input_tokens: 1, output_tokens: 1 } } });
    const filler = JSON.stringify({ type: 'progress', pad: 'p'.repeat(size) });
    await fs.writeFile(mainFile(e), `${line}\n${filler}\n`);
    await waitFor(() => s.usage('msg_regrown') !== undefined, 2000);
  }, 100));
});

test('an ended session is reloaded from its summary when touched again', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    const before = s.session('sess-0001')!;
    const file = path.join(e.paths.projectsDir, 'C--demo-app', 'sess-0001.jsonl');
    await fs.appendFile(file, JSON.stringify({ type: 'user', timestamp: '2026-01-01T11:00:00.000Z', sessionId: 'sess-0001',
      message: { role: 'user', content: 'later' } }) + '\n');
    await waitFor(() => s.session('sess-0001')!.lastActivityAt === Date.parse('2026-01-01T11:00:00.000Z'));
    const after = s.session('sess-0001')!;
    assert.deepEqual({ ...after, lastActivityAt: before.lastActivityAt }, before);
  }));
});

const subDir = (e: Env) => path.join(e.paths.projectsDir, 'd--Work-space-D-n', A, 'subagents');
const subLine = (id: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-28T04:50:00.000Z', sessionId: A,
  message: { id, model: 'claude-demo-3', role: 'assistant', content: [{ type: 'text', text: 'sub' }], usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n';

test('a new unmapped subagent file waits for its mapping from the main transcript', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    await fs.writeFile(path.join(subDir(e), 'agent-yy88.jsonl'), subLine('msg_y'));
    await new Promise((r) => setTimeout(r, 400)); // past the debounce: the file was seen and deferred
    assert.equal(s.usage('msg_y'), undefined);
    await fs.appendFile(mainFile(e), JSON.stringify({ type: 'user', timestamp: '2026-11-28T04:50:01.000Z', sessionId: A,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_yy', content: 'launched' }] },
      toolUseResult: { status: 'async_launched', agentId: 'yy88' } }) + '\n');
    await waitFor(() => s.usage('msg_y') !== undefined);
    assert.equal(s.usage('msg_y')!.jobId, 'toolu_yy');
  }));
});

test('an unmapped subagent file falls back to agent-<id> after one reconcile', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    await fs.writeFile(path.join(subDir(e), 'agent-zz99.jsonl'), subLine('msg_z'));
    await waitFor(() => s.usage('msg_z') !== undefined, 2000);
    assert.equal(s.usage('msg_z')!.jobId, 'agent-zz99');
    assert.equal(s.job('agent-zz99')!.kind, 'subagent');
  }, 100));
});

test('old ended session whose transcript still exists is kept: second start emits nothing', async () => {
  await withEnv(async (e) => {
    const first = new Sink();
    const a1 = adapter(e);
    await a1.start(first);
    await a1.stop();
    assert.equal(first.session('sess-0001')!.status, 'ended');
    assert.ok(e.cursors.get('claude:session:sess-0001'), 'older than 30 days, yet summary kept while the file exists');
    const second = new Sink();
    const a2 = adapter(e);
    await a2.start(second);
    await a2.stop();
    assert.equal(second.of('usage').length, 0);
    assert.equal(second.of('event').length, 0);
    assert.ok(e.cursors.get('claude:session:sess-0001'));
  });
});

test('startup GC removes summary and tail keys of an old session whose transcript was deleted', async () => {
  await withEnv(async (e) => {
    await running(e, async () => {});
    const file = path.join(e.paths.projectsDir, 'C--demo-app', 'sess-0001.jsonl');
    assert.ok(e.cursors.get(`claude:tail:${file}`));
    await fs.rm(file);
    await running(e, async () => {});
    assert.equal(e.cursors.get(`claude:tail:${file}`), null);
    assert.equal(e.cursors.get('claude:session:sess-0001'), null);
  });
});

test('a resumed session without a summary is rebuilt from a full re-read of its transcript', async () => {
  await withEnv(async (e) => {
    await running(e, async () => {});
    const file = path.join(e.paths.projectsDir, 'C--demo-app', 'sess-0001.jsonl');
    assert.ok(e.cursors.get(`claude:tail:${file}`));
    e.cursors.delete('claude:session:sess-0001');
    e.alive.add(555);
    await fs.writeFile(path.join(e.paths.sessionsDir, '555.json'), JSON.stringify({ pid: 555, sessionId: 'sess-0001',
      cwd: 'C:\\demo\\app', kind: 'interactive', entrypoint: 'cli', status: 'busy', startedAt: NOW }));
    const s = new Sink();
    const a = adapter(e);
    await a.start(s);
    await a.stop();
    const got = s.session('sess-0001')!;
    assert.equal(got.startedAt, Date.parse('2026-01-01T10:00:01.000Z'));
    assert.equal(got.cwd, 'C:\\demo\\app');
  });
});

test('settled sessions are evicted from the task/agent/meta maps', async () => {
  await withEnv(async (e) => {
    const a = adapter(e);
    await a.start(new Sink());
    try {
      assert.equal(a._debugSizes().tasksOf('sess-0001'), 0);
    } finally { await a.stop(); }
  });
});

test('jobs set to unknown because their session died are re-evaluated when the session is alive again', async () => {
  await withEnv((e) => running(e, async (_a, s) => {
    assert.equal(s.job('running')!.status, 'unknown');
    assert.equal(s.job('running')!.sessionId, 'sess-0001');
    e.alive.add(555);
    await fs.writeFile(path.join(e.paths.sessionsDir, '555.json'), JSON.stringify({ pid: 555, sessionId: 'sess-0001',
      cwd: 'C:\\demo\\app', kind: 'interactive', entrypoint: 'cli', status: 'busy', startedAt: NOW }));
    await waitFor(() => s.job('running')!.status === 'running', 2000);
  }, 50));
});

const C = 'cccccccc-3333-4333-8333-cccccccccccc';
const asstAgent = (ts: string) => JSON.stringify({ type: 'assistant', timestamp: ts, sessionId: C, cwd: 'C:\\demo\\app',
  message: { role: 'assistant', id: 'mc1', content: [{ type: 'tool_use', id: 'toolu_refused', name: 'Agent', input: { description: 'Try it' } }] } });
const userErr = (ts: string) => JSON.stringify({ type: 'user', timestamp: ts, sessionId: C,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_refused', is_error: true, content: 'refused' }] } });

test('an errored Agent launch ends as a failed job and a later re-read does not revive it', async () => {
  await withEnv(async (e) => {
    const dir = path.join(e.paths.projectsDir, 'C--demo-app');
    await fs.mkdir(dir, { recursive: true });
    const f = path.join(dir, `${C}.jsonl`);
    const t1 = '2026-11-28T04:00:00.000Z', t2 = '2026-11-28T04:00:02.000Z';
    await fs.writeFile(f, asstAgent(t1) + '\n' + userErr(t2) + '\n');
    await running(e, async (_a, s) => {
      const j = s.job('toolu_refused')!;
      assert.deepEqual([j.status, j.exitCode, j.endedAt, j.kind], ['failed', null, Date.parse(t2), 'subagent']);
      assert.equal(s.of('job').filter((x) => x.id === 'toolu_refused').at(-1)!.status, 'failed');
    });
  });
});

test('startup repair sets stale open jobs of a dead session to unknown, leaves fresh ones and live sessions alone', async () => {
  await withEnv(async (e) => {
    const old = NOW - 25 * 3600_000, fresh = NOW - 3600_000;
    const acc = (id: string, pid: number | null, jobs: string[]) => JSON.stringify({ id, name: null, pid, lastPid: pid, startedAt: old,
      lastActivityAt: old, endedAt: null, model: null, reg: null, tx: { entrypoint: null, version: null, cwd: null },
      hookCwd: null, st: { status: 'idle' }, openJobs: jobs });
    const job = (id: string, sid: string, startedAt: number) => JSON.stringify({ job: { id, sessionId: sid, kind: 'subagent',
      description: 'd', status: 'running', exitCode: null, startedAt, endedAt: null, outputRef: null } });
    e.cursors.set('claude:session:dead', acc('dead', 999, ['old1', 'new1']));
    e.cursors.set('claude:job:old1', job('old1', 'dead', old));
    e.cursors.set('claude:job:new1', job('new1', 'dead', fresh));
    assert.ok(e.alive.has(111) && !e.alive.has(999), 'pid 111 is alive, pid 999 is dead');
    e.cursors.set('claude:session:alive', acc('alive', 111, ['old2']));
    e.cursors.set('claude:job:old2', job('old2', 'alive', old));
    await running(e, async (_a, s) => {
      assert.deepEqual([s.job('old1')!.status, s.job('old1')!.endedAt], ['unknown', null]);
      assert.equal(s.job('new1'), undefined, 'fresh job untouched');
      assert.equal(s.job('old2'), undefined, 'live session untouched');
      const persisted = JSON.parse(e.cursors.get('claude:session:dead')!) as { openJobs: string[]; unknownJobs: string[] };
      assert.deepEqual([persisted.openJobs, persisted.unknownJobs], [['new1'], ['old1']]);
      assert.equal((JSON.parse(e.cursors.get('claude:job:old1')!) as { job: Job }).job.status, 'unknown');
    });
    // second start: already repaired, so no record for the repaired job is emitted again
    const a2 = adapter(e); const s2 = new Sink();
    await a2.start(s2);
    try { assert.equal(s2.of('job').filter((j) => j.id === 'old1').length, 0); }
    finally { await a2.stop(); }
  });
});

const cFile = (e: Env) => path.join(e.paths.projectsDir, 'C--demo-app', `${C}.jsonl`);
const T1 = '2026-11-28T04:00:00.000Z', T2 = '2026-11-28T04:00:02.000Z';

test('a failed result arriving live turns an open job failed (incoming terminal status wins over running/unknown)', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAgent(T1) + '\n');
    e.alive.add(222);
    await fs.writeFile(path.join(e.paths.sessionsDir, '222.json'), JSON.stringify({ pid: 222, sessionId: C,
      cwd: 'C:\\demo\\app', kind: 'interactive', entrypoint: 'cli', status: 'busy', startedAt: NOW }));
    await running(e, async (_a, s) => {
      assert.equal(s.job('toolu_refused')!.status, 'running', 'launched, session alive');
      await fs.appendFile(cFile(e), userErr(T2) + '\n');
      await waitFor(() => s.job('toolu_refused')!.status === 'failed', 2000);
      assert.equal(s.job('toolu_refused')!.endedAt, Date.parse(T2));
    }, 50);
  });
});

test('a failed job is not revived by a live session, a re-emitted running record, or a sync completion', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAgent(T1) + '\n' + userErr(T2) + '\n');
    e.alive.add(222);
    await fs.writeFile(path.join(e.paths.sessionsDir, '222.json'), JSON.stringify({ pid: 222, sessionId: C,
      cwd: 'C:\\demo\\app', kind: 'interactive', entrypoint: 'cli', status: 'busy', startedAt: NOW }));
    await running(e, async (_a, s) => {
      assert.equal(s.session(C)!.status, 'working', 'session is alive: job refresh runs against a live session');
      assert.equal(s.job('toolu_refused')!.status, 'failed');
      const before = s.of('job').filter((j) => j.id === 'toolu_refused').length;
      assert.ok(before > 0);
      // re-emitted running record (the tool_use line again) plus a "completed" result that sets syncDoneAt
      const done = JSON.stringify({ type: 'user', timestamp: '2026-11-28T04:00:05.000Z', sessionId: C,
        toolUseResult: { agentId: 'abc123', status: 'completed' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_refused', content: 'late' }] } });
      await fs.appendFile(cFile(e), asstAgent('2026-11-28T04:00:04.000Z') + '\n' + done + '\n');
      await waitFor(() => s.of('event').filter((x) => x.sessionId === C && x.type === 'tool_result').length >= 2, 2000);
      await new Promise((r) => setTimeout(r, 300));
      const all = s.of('job').filter((j) => j.id === 'toolu_refused');
      assert.ok(all.length >= before);
      assert.ok(all.every((j) => j.status === 'failed'), 'never running/unknown/succeeded after failing');
    }, 50);
  });
});

// ---- restart-safe failure detection and one-time rescan of stale open jobs
const asstAt = (ts: string, id = 'toolu_refused', name = 'Agent') => JSON.stringify({ type: 'assistant', timestamp: ts, sessionId: C,
  cwd: 'C:\\demo\\app', message: { role: 'assistant', id: 'm-' + id, content: [{ type: 'tool_use', id, name, input: { description: 'Try it' } }] } });
const errAt = (ts: string, id = 'toolu_refused') => JSON.stringify({ type: 'user', timestamp: ts, sessionId: C,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'refused' }] } });
const OLD1 = '2026-11-28T02:00:00.000Z', OLD2 = '2026-11-28T02:00:02.000Z';
const REC1 = '2026-11-28T04:50:00.000Z', REC2 = '2026-11-28T04:50:02.000Z';

async function liveSession(e: Env): Promise<void> {
  e.alive.add(222);
  await fs.writeFile(path.join(e.paths.sessionsDir, '222.json'), JSON.stringify({ pid: 222, sessionId: C,
    cwd: 'C:\\demo\\app', kind: 'interactive', entrypoint: 'cli', status: 'busy', startedAt: NOW }));
}
// Simulates state written by an older version: job running and open again, cursor at EOF.
function reopen(e: Env, id: string): void {
  const jk = `claude:job:${id}`;
  const b = JSON.parse(e.cursors.get(jk)!) as { job: Job };
  b.job = { ...b.job, status: 'running', endedAt: null };
  e.cursors.set(jk, JSON.stringify(b));
  const sk = `claude:session:${C}`;
  const acc = JSON.parse(e.cursors.get(sk)!) as { openJobs: string[] };
  acc.openJobs = [id];
  e.cursors.set(sk, JSON.stringify(acc));
}
const jobsOf = (s: Sink, id: string) => s.of('job').filter((j) => j.id === id);

test('an error result fails a job created by a previous adapter instance (restart between tool_use and tool_result)', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAt(REC1) + '\n');
    await liveSession(e);
    await running(e, async (_a, s) => { assert.equal(s.job('toolu_refused')!.status, 'running'); });
    await fs.appendFile(cFile(e), errAt(REC2) + '\n');
    await running(e, async (_a, s) => {
      const j = s.job('toolu_refused')!;
      assert.deepEqual([j.status, j.endedAt], ['failed', Date.parse(REC2)]);
    });
    assert.equal((JSON.parse(e.cursors.get('claude:job:toolu_refused')!) as { job: Job }).job.status, 'failed');
  });
});

test('a stale open job of a live session whose error is behind the cursor is failed by a one-time rescan', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAt(OLD1) + '\n' + errAt(OLD2) + '\n');
    await liveSession(e);
    await running(e, async () => {});
    assert.ok(e.cursors.get(`claude:rescan:v1:${cFile(e)}`) !== null, 'a full first read records the marker');
    e.cursors.delete(`claude:rescan:v1:${cFile(e)}`); // state written by an older version has no marker
    reopen(e, 'toolu_refused');
    await running(e, async (_a, s) => {
      const j = s.job('toolu_refused')!;
      assert.deepEqual([j.status, j.endedAt], ['failed', Date.parse(OLD2)]);
    });
    assert.ok(e.cursors.get(`claude:rescan:v1:${cFile(e)}`) !== null, 'marker recorded');
    reopen(e, 'toolu_refused');
    await running(e, async (_a, s) => {
      assert.equal(jobsOf(s, 'toolu_refused').length, 0, 'second start does not rescan');
      assert.equal((JSON.parse(e.cursors.get('claude:job:toolu_refused')!) as { job: Job }).job.status, 'running');
    });
  });
});

test('ordinary tool errors for non-job ids change nothing', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAt(OLD1, 'toolu_bash', 'Bash') + '\n' + errAt(OLD2, 'toolu_bash') + '\n' + errAt(OLD2, 'toolu_unknown') + '\n');
    await running(e, async (_a, s) => {
      assert.equal(s.of('job').filter((j) => j.sessionId === C).length, 0);
      assert.equal(s.of('event').filter((x) => x.sessionId === C && x.type === 'tool_result').length, 2);
    });
  });
});

test('recent open jobs (under 1 h) do not trigger a rescan', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAt(REC1) + '\n' + errAt(REC2) + '\n');
    await liveSession(e);
    await running(e, async () => {});
    e.cursors.delete(`claude:rescan:v1:${cFile(e)}`);
    reopen(e, 'toolu_refused');
    const tail = e.cursors.get(`claude:tail:${cFile(e)}`);
    await running(e, async (_a, s) => {
      assert.equal(jobsOf(s, 'toolu_refused').length, 0);
    });
    assert.equal(e.cursors.get(`claude:rescan:v1:${cFile(e)}`), null);
    assert.equal(e.cursors.get(`claude:tail:${cFile(e)}`), tail);
  });
});

test('a job already demoted to unknown by the 24 h repair is rescanned and failed', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), asstAt(OLD1) + '\n' + errAt(OLD2) + '\n');
    await running(e, async () => {}); // dead session: job ends failed or open; force the demoted state below
    const jk = 'claude:job:toolu_refused';
    const b = JSON.parse(e.cursors.get(jk)!) as { job: Job };
    b.job = { ...b.job, status: 'unknown', endedAt: null };
    e.cursors.set(jk, JSON.stringify(b));
    const sk = `claude:session:${C}`;
    const acc = JSON.parse(e.cursors.get(sk)!) as { openJobs: string[]; unknownJobs: string[] };
    acc.openJobs = []; acc.unknownJobs = ['toolu_refused'];
    e.cursors.set(sk, JSON.stringify(acc));
    for (const [k] of e.cursors.list('claude:rescan:')) e.cursors.delete(k);
    await running(e, async (_a, s) => {
      assert.equal(s.job('toolu_refused')!.status, 'failed');
      assert.equal(s.job('toolu_refused')!.endedAt, Date.parse(OLD2));
    });
  });
});

test('an error for an id that belongs to a job of another session leaves that job unchanged', async () => {
  await withEnv(async (e) => {
    await fs.mkdir(path.dirname(cFile(e)), { recursive: true });
    await fs.writeFile(cFile(e), errAt(REC2, 'toolu_other') + '\n');
    e.cursors.set('claude:job:toolu_other', JSON.stringify({ job: { id: 'toolu_other', sessionId: 'someone-else', kind: 'subagent',
      description: 'd', status: 'running', exitCode: null, startedAt: REC1 ? Date.parse(REC1) : 0, endedAt: null, outputRef: null } }));
    await running(e, async () => {});
    assert.equal((JSON.parse(e.cursors.get('claude:job:toolu_other')!) as { job: Job }).job.status, 'running');
  });
});

test('startup GC removes rescan markers of vanished files only', async () => {
  await withEnv(async (e) => {
    e.cursors.set('claude:rescan:v1:' + path.join(e.root, 'gone.jsonl'), '1');
    e.cursors.set('claude:rescan:v1:' + e.paths.settingsFile.replace('settings.json', 'sessions'), '1');
    await fs.mkdir(path.join(e.paths.home, 'sessions'), { recursive: true });
    await running(e, async () => {});
    const names = e.cursors.list('claude:rescan:').map(([k]) => path.basename(k));
    assert.ok(names.includes('sessions') && !names.includes('gone.jsonl'));
  });
});

const EA = 'cccccccc-3333-4333-8333-cccccccccccc';
async function addSession(e: Env, pid: number, lastTs: number, regStatusAt: number | null): Promise<void> {
  const dir = path.join(e.paths.projectsDir, 'EA--ended-at');
  await fs.mkdir(dir, { recursive: true });
  const line = (type: string, ts: number) => JSON.stringify({ type, uuid: `u${ts}`, timestamp: new Date(ts).toISOString(), cwd: '/w',
    version: '2.1.332', entrypoint: 'cli', sessionId: EA, message: { role: type, content: 'hi' } });
  await fs.writeFile(path.join(dir, `${EA}.jsonl`), [line('user', lastTs - 60_000), line('user', lastTs)].join('\n') + '\n');
  await fs.writeFile(path.join(e.paths.sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId: EA, cwd: '/w', kind: 'interactive',
    entrypoint: 'cli', status: 'idle', ...(regStatusAt === null ? {} : { updatedAt: regStatusAt, statusUpdatedAt: regStatusAt }) }));
}

test('a dead registry entry never seen alive ends at the last activity, not now (and is outside the recent window)', async () => {
  await withEnv(async (e) => {
    const last = NOW - 3 * 3600_000;
    await addSession(e, 333, last, NOW - 5 * 3600_000);
    await running(e, async (_a, s) => {
      await waitFor(() => s.session(EA)?.status === 'ended');
      const c = s.session(EA)!;
      assert.equal(c.endedAt, last, 'max(last activity, registry timestamp)');
      assert.ok(c.endedAt! < NOW - 3600_000, 'not in the overview recently-ended hour');
    }, 50);
  });
});

test('a session seen alive this run that then dies ends at now', async () => {
  await withEnv(async (e) => {
    await addSession(e, 333, NOW - 3 * 3600_000, NOW - 3 * 3600_000);
    e.alive.add(333);
    await running(e, async (_a, s) => {
      await waitFor(() => s.session(EA)?.pid === 333 && s.session(EA)!.status !== 'ended');
      e.now.t = NOW + 7000;
      e.alive.delete(333);
      await waitFor(() => s.session(EA)?.status === 'ended');
      assert.equal(s.session(EA)!.endedAt, NOW + 7000);
    }, 50);
  });
});

test('SessionEnd hook always ends at the hook time', async () => {
  await withEnv(async (e) => {
    await running(e, async (a, s) => {
      e.now.t = NOW + 9000;
      a.ingestHook({ session_id: 'hook-only', hook_event_name: 'SessionEnd', cwd: '/w' });
      await waitFor(() => s.session('hook-only')?.status === 'ended');
      assert.equal(s.session('hook-only')!.endedAt, NOW + 9000);
    });
  });
});
