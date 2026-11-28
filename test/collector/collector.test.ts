import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollector, type AgentAdapter } from '../../src/collector/collector.ts';
import type { GitProbe } from '../../src/collector/git-probe.ts';
import type { CollectorRecord, CollectorSink } from '../../src/core/ports.ts';
import { workspaceIdFor } from '../../src/core/conflicts.ts';
import type { Session } from '../../src/core/model.ts';

const CWD = 'C:\\Work\\Thư Mục';
const session = (over: Partial<Session> = {}): Session => ({ id: 's1', agentKind: 'claude-code', agentVersion: null,
  mode: 'interactive', cwd: CWD, workspaceId: null, name: null, entrypoint: null, pid: null,
  status: 'working', statusSource: 'hook', waitingReason: null, startedAt: 1, lastActivityAt: 1, endedAt: null,
  model: null, ...over });

function fakeAdapter(records: CollectorRecord[]) {
  const hooks: unknown[] = [];
  const calls: string[] = [];
  const a: AgentAdapter = {
    async start(sink: CollectorSink) { sink.push(records); },
    async stop() {},
    ingestHook(p) { hooks.push(p); },
    async readJobOutput(ref) { calls.push('out:' + ref); return { text: 'o', truncated: false }; },
    async readEventDetail(ref) { calls.push('det:' + ref); return 'd'; },
  };
  return { a, hooks, calls };
}
function fakeGit() {
  const seen: Array<[string, boolean]> = [];
  const g = { observe: (c: string, act: boolean) => seen.push([c, act]), start() {}, stop() {} } as unknown as GitProbe;
  return { g, seen };
}

test('session records get workspaceId and trigger probe', async () => {
  const { a } = fakeAdapter([{ kind: 'session', value: session() }, { kind: 'session', value: session({ id: 's2', status: 'ended' }) }]);
  const { g, seen } = fakeGit();
  const out: CollectorRecord[] = [];
  const c = createCollector({ adapters: { 'claude-code': a }, git: g });
  await c.start({ push: (r) => out.push(...r) });
  const ids = out.map((r) => (r.value as Session).workspaceId);
  assert.deepEqual(ids, [workspaceIdFor(CWD), workspaceIdFor(CWD)]);
  assert.deepEqual(seen, [[CWD, true], [CWD, false]]);
  await c.stop();
});

test('prefixes outputRef/detailRef and routes queries back', async () => {
  const { a, calls } = fakeAdapter([
    { kind: 'job', value: { id: 'j', sessionId: 's1', kind: 'subagent', description: null, status: 'running', exitCode: null, startedAt: 1, endedAt: null, outputRef: 'raw/out' } },
    { kind: 'event', value: { id: 'e', sessionId: 's1', jobId: null, timestamp: 1, type: 'tool_call', toolName: null, durationMs: null, snippet: null, detailRef: 'raw:det' } },
  ]);
  const out: CollectorRecord[] = [];
  const c = createCollector({ adapters: { 'claude-code': a }, git: fakeGit().g });
  await c.start({ push: (r) => out.push(...r) });
  const job = out[0]!.value as { outputRef: string };
  const ev = out[1]!.value as { detailRef: string };
  assert.equal(job.outputRef, 'claude-code:raw/out');
  assert.equal(ev.detailRef, 'claude-code:raw:det');
  assert.deepEqual(await c.readJobOutput(job.outputRef, 10), { text: 'o', truncated: false });
  assert.equal(await c.readEventDetail(ev.detailRef), 'd');
  assert.equal(await c.readJobOutput('other:x', 10), null);
  assert.equal(await c.readEventDetail('noprefix'), null);
  assert.deepEqual(calls, ['out:raw/out', 'det:raw:det']);
});

test('unknown hook kind ignored; known dispatched', () => {
  const { a, hooks } = fakeAdapter([]);
  const c = createCollector({ adapters: { 'claude-code': a }, git: fakeGit().g });
  c.ingestHook('nope', { x: 1 });
  c.ingestHook('claude-code', { y: 2 });
  assert.deepEqual(hooks, [{ y: 2 }]);
});

test('start failure stops git and already-started adapters, then rethrows', async () => {
  const stopped: string[] = [];
  const mk = (name: string, fail: boolean): AgentAdapter => ({
    async start() { if (fail) throw new Error('boom'); },
    async stop() { stopped.push(name); if (name === 'a') throw new Error('stop fail'); },
    ingestHook() {}, async readJobOutput() { return null; }, async readEventDetail() { return null; },
  });
  let gitStopped = false;
  const g = { observe() {}, start() {}, stop() { gitStopped = true; } } as unknown as GitProbe;
  const c = createCollector({ adapters: { a: mk('a', false), b: mk('b', true), c: mk('c', false) }, git: g });
  await assert.rejects(c.start({ push() {} }), /boom/);
  assert.equal(gitStopped, true);
  assert.deepEqual(stopped.sort(), ['a', 'b']);
});

test('stop continues past a failing adapter', async () => {
  const stopped: string[] = [];
  const mk = (name: string): AgentAdapter => ({
    async start() {}, async stop() { stopped.push(name); throw new Error('x'); },
    ingestHook() {}, async readJobOutput() { return null; }, async readEventDetail() { return null; },
  });
  const c = createCollector({ adapters: { a: mk('a'), b: mk('b') }, git: fakeGit().g });
  await c.stop();
  assert.deepEqual(stopped.sort(), ['a', 'b']);
});

test('ingestHook swallows adapter exceptions', () => {
  const { a } = fakeAdapter([]);
  a.ingestHook = () => { throw new Error('bad'); };
  const c = createCollector({ adapters: { k: a }, git: fakeGit().g });
  assert.doesNotThrow(() => c.ingestHook('k', {}));
});

test('legacy "claude:" refs (stored before the adapter key became claude-code) still route to claude-code', async () => {
  const { a, calls, hooks } = fakeAdapter([]);
  const c = createCollector({ adapters: { 'claude-code': a }, git: fakeGit().g });
  assert.deepEqual(await c.readJobOutput('claude:raw/out', 10), { text: 'o', truncated: false });
  assert.equal(await c.readEventDetail('claude:f.jsonl#3'), 'd');
  assert.deepEqual(calls, ['out:raw/out', 'det:f.jsonl#3']);
  // the alias is only for refs; hooks for an unregistered kind are still dropped
  c.ingestHook('claude', { y: 1 });
  assert.deepEqual(hooks, []);
});
