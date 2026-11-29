import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseTranscriptLine, type ParseContext, type ParsedLine } from '../../../src/adapters/claude/transcript.ts';
import type { Job, TimelineEvent, Usage } from '../../../src/core/model.ts';

const fixture = (name: string): string[] =>
  fs.readFileSync(new URL(`../../fixtures/claude/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean);

const mkCtx = (over: Partial<ParseContext> = {}): ParseContext => ({
  sessionId: 'sess-1', jobId: null, sourceRef: 'C:/x/sess-1.jsonl',
  toolStarts: new Map(), backgroundCommands: new Map(), ...over,
});

const events = (p: ParsedLine | null): TimelineEvent[] =>
  (p?.records ?? []).filter((r) => r.kind === 'event').map((r) => r.value as TimelineEvent);
const usages = (p: ParsedLine | null): Usage[] =>
  (p?.records ?? []).filter((r) => r.kind === 'usage').map((r) => r.value as Usage);
const jobs = (p: ParsedLine | null): Job[] =>
  (p?.records ?? []).filter((r) => r.kind === 'job').map((r) => r.value as Job);

test('assistant line yields usage with thinking as subset', () => {
  const lines = fixture('transcript-main.jsonl');
  const p = parseTranscriptLine(lines[2]!, 100, mkCtx());
  const [u] = usages(p);
  assert.deepEqual(u, {
    messageId: 'msg_1', sessionId: 'sess-1', jobId: null, model: 'claude-demo-1',
    timestamp: Date.parse('2026-01-01T10:00:02.000Z'),
    inputTokens: 10, outputTokens: 50, cacheCreationTokens: 5, cacheReadTokens: 7, thinkingTokens: 20,
  });
  const ev = events(p);
  assert.equal(ev[0]!.type, 'assistant_message');
  assert.equal(ev[0]!.snippet, 'Running the build.');
  assert.equal(ev[0]!.id, 'sess-1:100:1');
  assert.equal(ev[0]!.detailRef, 'C:/x/sess-1.jsonl#100');
  assert.equal(ev[1]!.type, 'tool_call');
  assert.equal(ev[1]!.toolName, 'Read');
  assert.equal(ev[1]!.id, 'sess-1:100:2');
  assert.deepEqual(p!.pendingToolUseIds, { add: ['toolu_read'], remove: [] });
  assert.equal(p!.sessionPatch.model, 'claude-demo-1');
});

test('thinking tokens default to 0 when usage has no details', () => {
  const p = parseTranscriptLine(fixture('transcript-main.jsonl')[4]!, 0, mkCtx());
  assert.equal(usages(p)[0]!.thinkingTokens, 0);
});

test('duplicate message id lines yield one messageId', () => {
  const lines = fixture('transcript-main.jsonl');
  const a = usages(parseTranscriptLine(lines[2]!, 1, mkCtx()))[0]!;
  const b = usages(parseTranscriptLine(lines[6]!, 2, mkCtx()))[0]!;
  assert.equal(a.messageId, b.messageId);
});

test('tool_use Bash background yields running job once result carries the id', () => {
  const lines = fixture('transcript-main.jsonl');
  const ctx = mkCtx();
  const use = parseTranscriptLine(lines[4]!, 10, ctx);
  assert.equal(jobs(use).length, 0); // id unknown until the tool_result
  assert.deepEqual(use!.pendingToolUseIds.add, ['toolu_bg']);
  const res = parseTranscriptLine(lines[5]!, 11, ctx);
  const [job] = jobs(res);
  assert.deepEqual(job, {
    id: 'bgtask01', sessionId: 'sess-1', kind: 'background_command', description: 'npm run watch',
    status: 'running', exitCode: null, startedAt: Date.parse('2026-01-01T10:00:05.000Z'), endedAt: null,
    outputRef: 'C:\\tmp\\tasks\\bgtask01.output',
  });
  assert.deepEqual(res!.pendingToolUseIds.remove, ['toolu_bg']);
});

test('Agent and Task tool_use yield subagent jobs', () => {
  const p = parseTranscriptLine(fixture('transcript-subagent.jsonl')[0]!, 5, mkCtx());
  const js = jobs(p);
  assert.equal(js.length, 2);
  assert.equal(js[0]!.id, 'toolu_agent');
  assert.equal(js[0]!.kind, 'subagent');
  assert.equal(js[0]!.status, 'running');
  assert.equal(js[0]!.description, 'Explore the demo repo');
  assert.equal(js[1]!.description, 'only a prompt here');
});

test('user tool_result pairs with tool_use for duration', () => {
  const lines = fixture('transcript-main.jsonl');
  const ctx = mkCtx();
  parseTranscriptLine(lines[2]!, 1, ctx);
  const p = parseTranscriptLine(lines[3]!, 2, ctx);
  const [e] = events(p);
  assert.equal(e!.type, 'tool_result');
  assert.equal(e!.durationMs, 2500);
  assert.equal(e!.snippet, 'file body');
  assert.deepEqual(p!.pendingToolUseIds, { add: [], remove: ['toolu_read'] });
  // without a start, duration is null
  const q = parseTranscriptLine(lines[3]!, 2, mkCtx());
  assert.equal(events(q)[0]!.durationMs, null);
});

test('array-form tool_result content and user text blocks', () => {
  const lines = fixture('transcript-subagent.jsonl');
  const ev = events(parseTranscriptLine(lines[2]!, 0, mkCtx()));
  assert.equal(ev[0]!.snippet, 'done exploring');
  const um = events(parseTranscriptLine(lines[1]!, 0, mkCtx()));
  assert.equal(um[0]!.type, 'user_message');
  assert.equal(um[0]!.snippet, 'sub prompt');
});

test('snippets are redacted', () => {
  const p = parseTranscriptLine(fixture('transcript-main.jsonl')[1]!, 0, mkCtx());
  const [e] = events(p);
  assert.equal(e!.type, 'user_message');
  assert.ok(!e!.snippet!.includes('ghp_'));
  assert.ok(e!.snippet!.includes('[REDACTED]'));
});

test('unknown type and broken json return null', () => {
  for (const l of fixture('transcript-unknown.jsonl')) {
    assert.equal(parseTranscriptLine(l, 0, mkCtx()), null, l);
  }
  assert.equal(parseTranscriptLine('', 0, mkCtx()), null);
});

test('cwd/version/entrypoint/timestamp go to sessionPatch', () => {
  const p = parseTranscriptLine(fixture('transcript-main.jsonl')[1]!, 0, mkCtx());
  const ts = Date.parse('2026-01-01T10:00:01.000Z');
  assert.deepEqual(p!.sessionPatch, {
    cwd: 'C:\\demo\\app', agentVersion: '2.1.0', entrypoint: 'cli', lastActivityAt: ts, startedAt: ts,
  });
});

test('jobId from context is stamped on usage and events', () => {
  const p = parseTranscriptLine(fixture('transcript-main.jsonl')[2]!, 0, mkCtx({ jobId: 'job-9' }));
  assert.equal(usages(p)[0]!.jobId, 'job-9');
  assert.ok(events(p).every((e) => e.jobId === 'job-9'));
});

const asst = (content: unknown[], extra: Record<string, unknown> = {}, ts: string | null = '2026-01-01T10:00:00.000Z'): string =>
  JSON.stringify({ type: 'assistant', ...(ts ? { timestamp: ts } : {}),
    message: { id: 'm', model: 'x', content, usage: { input_tokens: 1, output_tokens: 1 }, ...extra } });
const userResult = (id: string, ts: string | null): string =>
  JSON.stringify({ type: 'user', ...(ts ? { timestamp: ts } : {}),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

test('missing timestamp on tool_use records no start, so duration is null', () => {
  const ctx = mkCtx();
  parseTranscriptLine(asst([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }], {}, null), 0, ctx);
  assert.equal(ctx.toolStarts!.size, 0);
  const p = parseTranscriptLine(userResult('t1', '2026-01-01T10:00:05.000Z'), 1, ctx);
  assert.equal(events(p)[0]!.durationMs, null);
});

test('missing timestamp on tool_result gives null duration', () => {
  const ctx = mkCtx();
  parseTranscriptLine(asst([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]), 0, ctx);
  const p = parseTranscriptLine(userResult('t1', null), 1, ctx);
  assert.equal(events(p)[0]!.durationMs, null);
});

test('background job startedAt is null when tool_use had no timestamp', () => {
  const ctx = mkCtx();
  parseTranscriptLine(asst([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'x', run_in_background: true } }], {}, null), 0, ctx);
  const line = JSON.stringify({ type: 'user', timestamp: '2026-01-01T10:00:05.000Z',
    message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'Command running in background with ID: zz1. Output is being written to: C:/o/zz1.output.' }] } });
  assert.equal(jobs(parseTranscriptLine(line, 1, ctx))[0]!.startedAt, null);
});

test('sessionPatch startedAt and lastActivityAt are the per-line timestamp', () => {
  const p = parseTranscriptLine(asst([{ type: 'text', text: 'hi' }]), 0, mkCtx());
  const ts = Date.parse('2026-01-01T10:00:00.000Z');
  assert.equal(p!.sessionPatch.startedAt, ts);
  assert.equal(p!.sessionPatch.lastActivityAt, ts);
});

test('tool_call snippet is redacted', () => {
  const tok = 'ghp_' + 'x'.repeat(36);
  const p = parseTranscriptLine(asst([{ type: 'tool_use', id: 't', name: 'Bash', input: { command: `echo ${tok}` } }]), 0, mkCtx());
  const s = events(p)[0]!.snippet!;
  assert.ok(!s.includes('ghp_'));
  assert.ok(s.includes('[REDACTED]'));
});

test('huge tool input and tool name are bounded', () => {
  const p = parseTranscriptLine(
    asst([{ type: 'tool_use', id: 't', name: 'N'.repeat(500), input: { data: 'a '.repeat(200000) } }]), 0, mkCtx());
  const e = events(p)[0]!;
  assert.equal(e.toolName!.length, 200);
  assert.ok(e.snippet!.length <= 200);
});

test('assistant line without message.id yields no usage', () => {
  const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1 } } });
  const p = parseTranscriptLine(line, 0, mkCtx());
  assert.equal(usages(p).length, 0);
  assert.equal(events(p).length, 1);
});

test('thinking-only assistant line yields usage but no event (intended)', () => {
  const p = parseTranscriptLine(asst([{ type: 'thinking', thinking: 'hmm' }]), 0, mkCtx());
  assert.equal(usages(p).length, 1);
  assert.equal(events(p).length, 0);
});

const agentUse = (id: string, ts: string): string => JSON.stringify({ type: 'assistant', timestamp: ts,
  message: { role: 'assistant', id: 'm1', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'Explore it', prompt: 'p' } }] } });
const toolResult = (id: string, ts: string, isError: boolean): string => JSON.stringify({ type: 'user', timestamp: ts,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'refused', ...(isError ? { is_error: true } : {}) }] } });

test('an is_error tool_result for an Agent launch emits a failed subagent job ended at that line', () => {
  const ctx = mkCtx({ subagentJobs: new Map() });
  parseTranscriptLine(agentUse('toolu_x', '2026-01-01T10:00:00.000Z'), 0, ctx);
  const p = parseTranscriptLine(toolResult('toolu_x', '2026-01-01T10:00:03.000Z', true), 1, ctx);
  assert.deepEqual(jobs(p), [{
    id: 'toolu_x', sessionId: 'sess-1', kind: 'subagent', description: 'Explore it', status: 'failed', exitCode: null,
    startedAt: Date.parse('2026-01-01T10:00:00.000Z'), endedAt: Date.parse('2026-01-01T10:00:03.000Z'), outputRef: null,
  }]);
  assert.equal(ctx.subagentJobs!.size, 0, 'entry removed');
});

test('a successful or unrelated tool_result does not fail the subagent job', () => {
  const ctx = mkCtx({ subagentJobs: new Map() });
  parseTranscriptLine(agentUse('toolu_x', '2026-01-01T10:00:00.000Z'), 0, ctx);
  assert.equal(jobs(parseTranscriptLine(toolResult('toolu_x', '2026-01-01T10:00:03.000Z', false), 1, ctx)).length, 0);
  assert.equal(jobs(parseTranscriptLine(toolResult('toolu_other', '2026-01-01T10:00:04.000Z', true), 2, ctx)).length, 0);
});

test('every is_error tool_result is reported in toolErrors, with no in-memory pairing state', () => {
  const line = JSON.stringify({ type: 'user', timestamp: '2026-11-28T04:00:02.000Z', sessionId: 's',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: 'boom' },
      { type: 'tool_result', tool_use_id: 'toolu_ok', content: 'fine' }] } });
  const p = parseTranscriptLine(line, 0, { sessionId: 's', jobId: null, sourceRef: 'f' })!;
  assert.deepEqual(p.toolErrors, [{ id: 'toolu_x', ts: Date.parse('2026-11-28T04:00:02.000Z') }]);
});
