import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Notifier, type Notice } from '../../src/notify/notifier.ts';
import type { Job, Session } from '../../src/core/model.ts';
import type { CollectorRecord } from '../../src/core/ports.ts';

function session(id: string, over: Partial<Session> = {}): CollectorRecord {
  const value = {
    id, agentKind: 'claude-code', agentVersion: null, mode: 'interactive', cwd: null, workspaceId: null, name: id,
    entrypoint: null, pid: null, status: 'working', statusSource: 'hook', waitingReason: null, startedAt: null,
    lastActivityAt: null, endedAt: null, model: null, ...over,
  } as Session;
  return { kind: 'session', value };
}
const waiting = (id: string, over: Partial<Session> = {}) => session(id, { status: 'waiting_for_user', ...over });
function job(id: string, sessionId: string, over: Partial<Job> = {}): CollectorRecord {
  const value: Job = {
    id, sessionId, kind: 'background_command', description: null, status: 'failed', exitCode: 1, startedAt: null,
    endedAt: null, outputRef: null, ...over,
  };
  return { kind: 'job', value };
}

function setup(opts: { maxPerMinute?: number; send?: (n: Notice) => void } = {}) {
  const sent: Notice[] = [];
  let time = 0;
  let nextId = 0;
  const timers = new Map<number, () => void>();
  const n = new Notifier({
    send: opts.send ?? ((x) => { sent.push(x); }),
    now: () => time,
    setTimer: (fn) => { timers.set(++nextId, fn); return nextId; },
    clearTimer: (h) => { timers.delete(h as number); },
    maxPerMinute: opts.maxPerMinute,
  });
  const fire = () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); };
  return { n, sent, fire, timers, advance: (ms: number) => { time += ms; } };
}

test('does not notify before arm but remembers state', () => {
  const { n, sent, fire, timers } = setup();
  n.observe([waiting('a')]);
  n.arm();
  n.observe([waiting('a')]);
  fire();
  assert.equal(timers.size, 0);
  assert.deepEqual(sent, []);
});

test('notifies a session that starts waiting after arm', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a', { name: 'my app', waitingReason: 'Allow rm?', model: 'opus' })]);
  fire();
  assert.deepEqual(sent, [{ title: 'Đang chờ bạn · my app', body: 'Allow rm? · opus', sessionId: 'a' }]);
});

test('uses a default body without a reason', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a')]);
  fire();
  assert.equal(sent[0].body, 'Cần bạn phản hồi');
});

test('re-notifies after waiting → working → waiting across windows', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a')]);
  fire();
  n.observe([session('a')]);
  n.observe([waiting('a')]);
  fire();
  assert.equal(sent.length, 2);
});

test('batches several sessions in one window into one notice', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe(['a', 'b', 'c', 'd', 'e'].map((id) => waiting(id)));
  fire();
  assert.deepEqual(sent, [{ title: '5 session đang chờ bạn', body: 'a, b, c, +2', sessionId: null }]);
});

test('flapping within a window notifies once', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a')]);
  n.observe([session('a')]);
  n.observe([waiting('a')]);
  fire();
  assert.equal(sent.length, 1);
});

test('drops a waiting event whose session stopped waiting before flush', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a'), waiting('b')]);
  n.observe([session('a', { status: 'ended' })]);
  fire();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Đang chờ bạn · b');
  assert.equal(sent[0].sessionId, 'b');
});

test('sends nothing when every event was dropped', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a')]);
  n.observe([session('a')]);
  fire();
  assert.deepEqual(sent, []);
});

test('notifies a failed job with the session label', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([session('s1', { name: 'proj' })]);
  n.observe([job('j1', 's1', { description: 'npm test' })]);
  n.observe([job('j1', 's1', { description: 'npm test' })]);
  fire();
  assert.deepEqual(sent, [{ title: 'Job lỗi · proj', body: 'npm test', sessionId: 's1' }]);
});

test('a job already failed before arm is not announced; an unseen job failing after arm is', () => {
  const { n, sent, fire } = setup();
  n.observe([job('old', 's1')]);
  n.arm();
  n.observe([job('old', 's1'), job('new', 's1')]);
  fire();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, 'Job nền');
});

test('mixed events use the generic title and shared session id', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a')]);
  n.observe([job('j', 'a')]);
  fire();
  assert.deepEqual(sent, [{ title: '2 việc cần bạn xem', body: 'a, a', sessionId: 'a' }]);
});

test('several failed jobs get a job title', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([job('j1', 'a'), job('j2', 'b')]);
  fire();
  assert.equal(sent[0].title, '2 job lỗi');
  assert.equal(sent[0].sessionId, null);
});

test('label falls back to cwd basename then id prefix', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('abcdefghijkl', { name: null, cwd: 'C:\\x\\repo' })]);
  fire();
  n.observe([session('abcdefghijkl')]);
  n.observe([waiting('abcdefghijkl', { name: null, cwd: '/home/u/proj/' })]);
  fire();
  n.observe([session('abcdefghijkl')]);
  n.observe([waiting('abcdefghijkl', { name: null, cwd: null })]);
  fire();
  assert.deepEqual(sent.map((s) => s.title), ['Đang chờ bạn · repo', 'Đang chờ bạn · proj', 'Đang chờ bạn · abcdefgh']);
});

test('rate-limits to maxPerMinute', () => {
  const { n, sent, fire, advance } = setup({ maxPerMinute: 2 });
  n.arm();
  const cycle = () => { n.observe([session('a')]); n.observe([waiting('a')]); fire(); };
  cycle(); cycle(); cycle();
  assert.equal(sent.length, 2);
  advance(60_001);
  cycle();
  assert.equal(sent.length, 3);
});

test('redacts secrets in reasons', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a', { waitingReason: 'use sk-ant-' + 'A'.repeat(30) + ' ok' })]);
  fire();
  assert.ok(sent[0].body.includes('[REDACTED]'));
  assert.ok(!sent[0].body.includes('sk-ant-'));
});

test('swallows send errors', () => {
  let calls = 0;
  const { n, fire } = setup({ send: () => { calls++; throw new Error('boom'); } });
  n.arm();
  n.observe([waiting('a')]);
  assert.doesNotThrow(fire);
  n.observe([session('a')]);
  n.observe([waiting('a')]);
  fire();
  assert.equal(calls, 2);
});

test('dispose cancels a pending flush', () => {
  const { n, sent, fire, timers } = setup();
  n.arm();
  n.observe([waiting('a')]);
  n.dispose();
  fire();
  assert.equal(timers.size, 0);
  assert.deepEqual(sent, []);
  n.observe([session('a')]);
  n.observe([waiting('a')]);
  assert.equal(timers.size, 0);
});

test('a permission request becomes a notice with the tool and its command', () => {
  const { n, sent, fire } = setup();
  n.observe([session('a', { name: 'api' })]);
  n.noteControl({ id: 'p1', sessionId: 'a', kind: 'permission', toolName: 'Bash', toolInput: { command: 'npm run db:migrate' } });
  fire();
  assert.deepEqual(sent, [{ title: 'Cần cấp quyền · api', body: 'Bash: npm run db:migrate', sessionId: 'a' }]);
});

test('question and turn-end requests have their own wording', () => {
  const { n, sent, fire } = setup();
  n.observe([session('a', { name: 'api' })]);
  n.noteControl({ id: 'q1', sessionId: 'a', kind: 'question', toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: 'Dùng Postgres hay SQLite?' }] } });
  fire();
  n.noteControl({ id: 't1', sessionId: 'a', kind: 'turn_end', toolName: null, toolInput: null });
  fire();
  assert.deepEqual(sent.map((s) => [s.title, s.body]), [
    ['Câu hỏi · api', 'Dùng Postgres hay SQLite?'],
    ['Hết lượt · api', 'Gửi tin nhắn để Claude làm tiếp'],
  ]);
});

test('a control request replaces the plain waiting notice for the same session', () => {
  const { n, sent, fire } = setup();
  n.arm();
  n.observe([waiting('a', { name: 'api' })]);
  n.noteControl({ id: 'p1', sessionId: 'a', kind: 'permission', toolName: 'Bash', toolInput: { command: 'ls' } });
  fire();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.title, 'Cần cấp quyền · api');
});

test('several control requests batch into one notice', () => {
  const { n, sent, fire } = setup();
  n.observe([session('a', { name: 'api' }), session('b', { name: 'web' })]);
  n.noteControl({ id: 'p1', sessionId: 'a', kind: 'permission', toolName: 'Bash', toolInput: {} });
  n.noteControl({ id: 'p2', sessionId: 'b', kind: 'turn_end', toolName: null, toolInput: null });
  fire();
  assert.deepEqual(sent, [{ title: '2 yêu cầu cần bạn xử lý', body: 'api, web', sessionId: null }]);
});

test('redacts secrets in a permission command', () => {
  const { n, sent, fire } = setup();
  n.noteControl({ id: 'p1', sessionId: 'a', kind: 'permission', toolName: 'Bash',
    toolInput: { command: 'curl -H "Authorization: Bearer sk-ant-api03-' + 'x'.repeat(40) + '"' } });
  fire();
  assert.match(sent[0]!.body, /\[REDACTED\]/);
  assert.doesNotMatch(sent[0]!.body, /sk-ant/);
});
