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

function adapter(e: Env, reconcileMs = 60_000): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({ paths: e.paths, cursors: e.cursors, now: () => e.now.t, reconcileMs,
    isAlive: (pid) => e.alive.has(pid) });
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
