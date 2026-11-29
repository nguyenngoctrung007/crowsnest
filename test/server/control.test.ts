import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ControlHub, type ControlState, type PendingView } from '../../src/server/control.ts';

const perm = (o: Record<string, unknown> = {}) => ({
  hook_event_name: 'PermissionRequest', session_id: 'sess-1', tool_name: 'Bash',
  tool_input: { command: 'rm -rf build', description: 'clean' }, ...o });
const ask = (o: Record<string, unknown> = {}) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-1', tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which DB?', header: 'DB', multiSelect: false,
    options: [{ label: 'SQLite', description: 'embedded' }, { label: 'Postgres' }] }] }, ...o });
const stop = (o: Record<string, unknown> = {}) => ({
  hook_event_name: 'Stop', session_id: 'sess-1', stop_hook_active: false,
  last_assistant_message: 'Done. token=sk-abcdefghijklmnopqrstuvwxyz0123', ...o });

const never = (): AbortSignal => new AbortController().signal;
const flush = () => new Promise<void>((r) => setImmediate(r));

function hub(o: ConstructorParameters<typeof ControlHub>[0] = {}) {
  const changes: ControlState[] = [];
  const created: PendingView[] = [];
  const h = new ControlHub({ onChange: (s) => changes.push(s), onPending: (p) => created.push(p), isInteractive: () => true, ...o });
  return { h, changes, created };
}

test('hold returns null immediately while away is off', async () => {
  const { h } = hub();
  assert.equal(await h.hold(perm(), never()), null);
  assert.equal(h.state().pending.length, 0);
  h.close();
});

test('setAway: default 8 hours, integer 1..24, off releases', () => {
  let now = 1_000;
  const { h, changes } = hub({ now: () => now });
  assert.deepEqual(h.setAway(true), { away: { on: true, until: 1_000 + 8 * 3_600_000 }, pending: [] });
  assert.equal(h.setAway(true, 2).away.until, 1_000 + 2 * 3_600_000);
  for (const bad of [0, 25, 1.5, NaN, -1]) assert.throws(() => h.setAway(true, bad), RangeError, String(bad));
  assert.deepEqual(h.setAway(false), { away: { on: false, until: null }, pending: [] });
  assert.equal(changes.length, 3);
  h.close();
});

test('invalid payloads and other events are not held', async () => {
  const { h } = hub();
  h.setAway(true);
  const bad: unknown[] = [null, 'x', [], {}, perm({ session_id: '' }), perm({ session_id: 5 }), perm({ tool_name: 7 }),
    perm({ hook_event_name: 'Notification' }), ask({ tool_name: 'Bash' }), ask({ tool_input: { questions: [] } }),
    ask({ tool_input: { questions: [{ question: 'q', options: 'x' }] } }), ask({ tool_input: null }),
    { hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash' }, perm({ session_id: 'x'.repeat(300) })];
  for (const p of bad) assert.equal(await h.hold(p, never()), null, JSON.stringify(p)?.slice(0, 80));
  assert.equal(h.state().pending.length, 0);
  h.close();
});

test('permission pending keeps the full tool input; allow / deny produce the spec output', async () => {
  const { h, created, changes } = hub({ now: () => 5_000, maxHoldMs: 60_000 });
  h.setAway(true, 1);
  const p1 = h.hold(perm(), never());
  const [v] = h.state().pending;
  assert.ok(v);
  assert.match(v.id, /^[0-9a-f]{16}$/);
  assert.equal(v.kind, 'permission');
  assert.equal(v.sessionId, 'sess-1');
  assert.equal(v.toolName, 'Bash');
  assert.deepEqual(v.toolInput, { command: 'rm -rf build', description: 'clean' });
  assert.equal(v.inputTruncated, false);
  assert.equal(v.questions, null);
  assert.equal(v.lastMessage, null);
  assert.equal(v.createdAt, 5_000);
  assert.equal(v.expiresAt, 65_000);
  assert.deepEqual(created, [v]);
  assert.equal(changes.at(-1)!.pending.length, 1);
  assert.equal(h.resolve(v.id, { action: 'allow' }), 'ok');
  assert.deepEqual(await p1, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  assert.equal(h.state().pending.length, 0);
  assert.equal(changes.at(-1)!.pending.length, 0);

  const p2 = h.hold(perm(), never());
  assert.equal(h.resolve(h.state().pending[0]!.id, { action: 'deny', text: '  not now\n"quoted" \\ ✓  ' }), 'ok');
  assert.deepEqual(await p2, { hookSpecificOutput: { hookEventName: 'PermissionRequest',
    decision: { behavior: 'deny', message: 'not now\n"quoted" \\ ✓' } } });

  for (const text of [undefined, '', '   ']) {
    const p3 = h.hold(perm(), never());
    const r = text === undefined ? { action: 'deny' as const } : { action: 'deny' as const, text };
    assert.equal(h.resolve(h.state().pending[0]!.id, r), 'ok');
    assert.deepEqual(await p3, { hookSpecificOutput: { hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: "The user denied this in Crow's Nest." } } });
  }

  const p4 = h.hold(perm(), never());
  assert.equal(h.resolve(h.state().pending[0]!.id, { action: 'terminal' }), 'ok');
  assert.equal(await p4, null);
  h.close();
});

test('question pending exposes the questions; answer produces a PreToolUse deny with the answer', async () => {
  const { h } = hub();
  h.setAway(true);
  const p = h.hold(ask(), never());
  const v = h.state().pending[0]!;
  assert.equal(v.kind, 'question');
  assert.equal(v.toolName, 'AskUserQuestion');
  assert.deepEqual(v.questions, [{ question: 'Which DB?', header: 'DB', multiSelect: false,
    options: [{ label: 'SQLite', description: 'embedded' }, { label: 'Postgres', description: null }] }]);
  assert.equal(h.resolve(v.id, { action: 'allow' }), 'bad_action');
  assert.equal(h.resolve(v.id, { action: 'answer', text: '   ' }), 'bad_action');
  assert.equal(h.resolve(v.id, { action: 'answer', text: 'DB: SQLite\nNote: "fast"' }), 'ok');
  assert.deepEqual(await p, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: "The user answered in Crow's Nest instead of the terminal. Their answer: DB: SQLite\nNote: \"fast\"" } });

  const q = h.hold(ask(), never());
  assert.equal(h.resolve(h.state().pending[0]!.id, { action: 'terminal' }), 'ok');
  assert.equal(await q, null);
  h.close();
});

test('turn_end pending carries a redacted snippet; reply blocks with the text, done releases', async () => {
  const { h } = hub();
  h.setAway(true);
  const p = h.hold(stop({ last_assistant_message: `Done.\n\napi_key=sk-abcdefghijklmnopqrstuvwxyz0123 ${'x '.repeat(400)}` }), never());
  const v = h.state().pending[0]!;
  assert.equal(v.kind, 'turn_end');
  assert.equal(v.toolName, null);
  assert.equal(v.toolInput, null);
  assert.ok(v.lastMessage!.startsWith('Done. api_key=[REDACTED]'), v.lastMessage!);
  assert.ok(v.lastMessage!.length <= 300);
  assert.ok(!v.lastMessage!.includes('sk-abc'));
  assert.equal(h.resolve(v.id, { action: 'deny' }), 'bad_action');
  const long = 'é'.repeat(4000);
  assert.equal(h.resolve(v.id, { action: 'reply', text: long + 'x' }), 'bad_action');
  assert.equal(h.resolve(v.id, { action: 'reply', text: long }), 'ok');
  assert.deepEqual(await p, { decision: 'block', reason: long });

  const q = h.hold(stop({ last_assistant_message: undefined }), never());
  assert.equal(h.state().pending[0]!.lastMessage, null);
  assert.equal(h.resolve(h.state().pending[0]!.id, { action: 'done' }), 'ok');
  assert.equal(await q, null);
  h.close();
});

test('resolve validates the action shape and only the first resolution counts', async () => {
  const { h } = hub();
  h.setAway(true);
  const p = h.hold(perm(), never());
  const id = h.state().pending[0]!.id;
  const bad: unknown[] = [null, 'allow', [], {}, { action: 'ALLOW' }, { action: 'answer', text: 'x' },
    { action: 'deny', text: 5 }, { action: 'deny', text: 'x'.repeat(4001) }, { action: 'reply', text: 'x' }];
  for (const r of bad) assert.equal(h.resolve(id, r as never), 'bad_action', JSON.stringify(r));
  assert.equal(h.resolve('0123456789abcdef', { action: 'allow' }), 'not_found');
  assert.equal(h.resolve('__proto__', { action: 'allow' }), 'not_found');
  assert.equal(h.resolve(id, { action: 'allow' }), 'ok');
  assert.equal(h.resolve(id, { action: 'deny' }), 'not_found');
  assert.ok(await p);
  h.close();
});

test('abort signal, setAway(false) and close release holds without a decision', async () => {
  const { h } = hub();
  h.setAway(true);
  const ac = new AbortController();
  const a = h.hold(perm(), ac.signal);
  const b = h.hold(stop(), never());
  assert.equal(h.state().pending.length, 2);
  ac.abort();
  assert.equal(await a, null);
  assert.equal(h.state().pending.length, 1);
  h.setAway(false);
  assert.equal(await b, null);
  assert.equal(h.state().pending.length, 0);

  const pre = new AbortController();
  pre.abort();
  h.setAway(true);
  assert.equal(await h.hold(perm(), pre.signal), null);
  assert.equal(h.state().pending.length, 0);

  const c = h.hold(ask(), never());
  h.close();
  assert.equal(await c, null);
  assert.equal(await h.hold(perm(), never()), null); // closed hub holds nothing
});

test('a hold is released after maxHoldMs (default 540 s)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { h } = hub();
  h.setAway(true);
  let result: unknown = 'pending';
  void h.hold(perm(), never()).then((r) => { result = r; });
  assert.equal(h.state().pending[0]!.expiresAt - h.state().pending[0]!.createdAt, 540_000);
  t.mock.timers.tick(539_999);
  await flush();
  assert.equal(result, 'pending');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(result, null);
  assert.equal(h.state().pending.length, 0);
  h.close();
});

test('away expiry turns away off and releases holds; expiresAt never passes the away end', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { h, changes } = hub();
  h.setAway(true, 1);
  t.mock.timers.tick(3_600_000 - 60_000);
  let result: unknown = 'pending';
  void h.hold(perm(), never()).then((r) => { result = r; });
  const v = h.state().pending[0]!;
  assert.equal(v.expiresAt, h.state().away.until);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(result, null);
  assert.deepEqual(h.state(), { away: { on: false, until: null }, pending: [] });
  assert.deepEqual(changes.at(-1), { away: { on: false, until: null }, pending: [] });
  assert.equal(await h.hold(perm(), never()), null);
  h.close();
});

test('state() reports away off once the injected clock passes the end', async () => {
  let now = 0;
  const { h } = hub({ now: () => now });
  h.setAway(true, 1);
  const p = h.hold(perm(), never());
  now = 3_600_000;
  assert.deepEqual(h.state(), { away: { on: false, until: null }, pending: [] });
  assert.equal(await p, null);
  h.close();
});

test('pending views are copies: mutating them does not change the hub', () => {
  const { h } = hub();
  h.setAway(true);
  void h.hold(ask(), never());
  const s = h.state();
  s.pending[0]!.questions![0]!.question = 'tampered';
  s.pending.pop();
  assert.equal(h.state().pending[0]!.questions![0]!.question, 'Which DB?');
  h.close();
});

test('the number of simultaneous holds is capped', async () => {
  const { h } = hub();
  h.setAway(true);
  for (let i = 0; i < 32; i++) void h.hold(perm(), never());
  assert.equal(h.state().pending.length, 32);
  assert.equal(await h.hold(perm(), never()), null);
  h.close();
});

test('only interactive sessions are held; unknown or automated sessions get no decision at once', async () => {
  const asked: string[] = [];
  const { h, created } = hub({ isInteractive: (id) => { asked.push(id); return id === 'sess-1'; } });
  h.setAway(true);
  for (const p of [perm({ session_id: 'auto' }), ask({ session_id: 'unknown' }), stop({ session_id: 'auto' })]) {
    assert.equal(await h.hold(p, never()), null);
  }
  assert.equal(h.state().pending.length, 0);
  assert.equal(created.length, 0);
  void h.hold(perm(), never());
  assert.equal(h.state().pending.length, 1);
  assert.deepEqual(asked, ['auto', 'unknown', 'auto', 'sess-1']);
  h.close();
});

test('without isInteractive, or when it throws, nothing is held (fail-safe)', async () => {
  for (const isInteractive of [undefined, () => { throw new Error('x'); }]) {
    const h = new ControlHub({ isInteractive });
    h.setAway(true);
    assert.equal(await h.hold(perm(), never()), null);
    assert.equal(h.state().pending.length, 0);
    h.close();
  }
});

test('a tool input over 32 KB is not pushed: toolInput null, inputTruncated true', async () => {
  const { h, created } = hub();
  h.setAway(true);
  const big = 'x'.repeat(33 * 1024);
  void h.hold(perm({ tool_name: 'Write', tool_input: { file_path: 'C:\a.txt', content: big } }), never());
  const [v] = h.state().pending;
  assert.ok(v);
  assert.equal(v.toolInput, null);
  assert.equal(v.inputTruncated, true);
  assert.equal(created[0]!.toolInput, null);
  assert.equal(created[0]!.inputTruncated, true);
  // Multi-byte text counts in bytes; just under the limit passes untouched.
  void h.hold(perm({ tool_input: { command: 'é'.repeat(16 * 1024 + 10) } }), never());
  void h.hold(perm({ tool_input: { command: 'y'.repeat(32 * 1024 - 20) } }), never());
  const [, v2, v3] = h.state().pending;
  assert.equal(v2!.inputTruncated, true);
  assert.equal(v3!.inputTruncated, false);
  assert.equal((v3!.toolInput as { command: string }).command.length, 32 * 1024 - 20);
  h.close();
});
