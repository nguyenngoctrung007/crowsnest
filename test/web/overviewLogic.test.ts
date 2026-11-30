import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activityLine, bannerSessions, dayCompare, dayCompareText, formatHm, jobStats, mergeLastEvent, repoName, splitCalm, statusCounts,
  type LastEvent,
} from '../../web/src/overviewLogic.ts';

const H = 3_600_000;

test('statusCounts: waiting / working / idle (unknown counts as idle), ended ignored', () => {
  const c = statusCounts([{ status: 'waiting_for_user' }, { status: 'working' }, { status: 'working' }, { status: 'idle' }, { status: 'unknown' }, { status: 'ended' }]);
  assert.deepEqual(c, { waiting: 1, working: 2, idle: 2 });
  assert.deepEqual(statusCounts([]), { waiting: 0, working: 0, idle: 0 });
});

test('dayCompare + text', () => {
  assert.equal(dayCompareText(dayCompare(150, 100)), '▲ 50% so với hôm qua');
  assert.equal(dayCompareText(dayCompare(50, 100)), '▼ 50% so với hôm qua');
  assert.equal(dayCompareText(dayCompare(100, 100)), '— như hôm qua');
  assert.equal(dayCompareText(dayCompare(100, 0)), 'chưa có hôm qua');
  assert.equal(dayCompareText(dayCompare(100, null)), 'chưa có hôm qua');
});

test('activityLine: tool, message, none; whitespace squeezed; mono for command/path tools', () => {
  const tool = activityLine({ type: 'tool_call', toolName: 'Bash', snippet: 'npm   test\n--watch', timestamp: 1 });
  assert.deepEqual([tool.kind, tool.label, tool.snippet, tool.mono], ['tool', '▸ Bash', 'npm test --watch', true]);
  assert.equal(tool.title, '▸ Bash npm test --watch');
  assert.equal(activityLine({ type: 'tool_call', toolName: 'Task', snippet: 'x', timestamp: 1 }).mono, false);
  assert.equal(activityLine({ type: 'tool_call', toolName: null, snippet: null, timestamp: 1 }).label, '▸ Tool');
  const msg = activityLine({ type: 'assistant_message', toolName: null, snippet: 'Đã xong', timestamp: 1 });
  assert.deepEqual([msg.kind, msg.label, msg.snippet, msg.mono, msg.title], ['text', 'Claude:', 'Đã xong', false, 'Claude: Đã xong']);
  assert.equal(activityLine(undefined).label, 'Chưa có hoạt động');
  assert.equal(activityLine(null).kind, 'none');
});

test('splitCalm: idle/unknown vs ended within 24 h, newest first', () => {
  const now = 100 * H;
  const s = (id: string, status: string, last: number, ended: number | null = null) => ({ id, status, lastActivityAt: last, endedAt: ended });
  const r = splitCalm([
    s('i1', 'idle', now - 5 * H), s('i2', 'unknown', now - H), s('w', 'working', now),
    s('e1', 'ended', now - 3 * H, now - 3 * H), s('e2', 'ended', now - 30 * H, now - 30 * H), s('e3', 'ended', now - 2 * H, now - 2 * H),
  ], now);
  assert.deepEqual(r.idle.map((x) => x.id), ['i2', 'i1']);
  assert.deepEqual(r.stopped.map((x) => x.id), ['e3', 'e1']);
});

test('bannerSessions: hides sessions that already have a pending request', () => {
  const w = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(bannerSessions(w, ['b']).map((x) => x.id), ['a', 'c']);
  assert.deepEqual(bannerSessions(w, []).map((x) => x.id), ['a', 'b', 'c']);
  assert.deepEqual(bannerSessions(w, ['a', 'b', 'c', 'a']), []);
});

test('mergeLastEvent: newer wins, other types ignored', () => {
  const m = new Map<string, LastEvent>();
  assert.equal(mergeLastEvent(m, 's', { type: 'tool_call', toolName: 'Read', snippet: 'a', timestamp: 10 }), true);
  assert.equal(mergeLastEvent(m, 's', { type: 'tool_result', toolName: 'Read', snippet: 'b', timestamp: 20 }), false);
  assert.equal(mergeLastEvent(m, 's', { type: 'assistant_message', toolName: null, snippet: 'old', timestamp: 5 }), false);
  assert.equal(mergeLastEvent(m, 's', { type: 'assistant_message', toolName: null, snippet: 'new', timestamp: 30 }), true);
  assert.equal(m.get('s')?.snippet, 'new');
});

test('repoName / jobStats / formatHm', () => {
  const ws = new Map([['w1', { path: 'C:/x/app/wt', repoRoot: 'C:/x/app' }], ['w2', { path: 'C:/y/solo', repoRoot: null }]]);
  const base = (p: string | null) => (p ?? '').split('/').filter(Boolean).at(-1) ?? '';
  assert.equal(repoName({ workspaceId: 'w1', cwd: 'C:/x/app/wt' }, ws, base), 'app');
  assert.equal(repoName({ workspaceId: 'w2', cwd: null }, ws, base), 'solo');
  assert.equal(repoName({ workspaceId: null, cwd: 'C:/z/proj' }, ws, base), 'proj');
  const now = 10 * H;
  assert.deepEqual(jobStats([
    { status: 'running', startedAt: 1, endedAt: null }, { status: 'failed', startedAt: 1, endedAt: now - 10 },
    { status: 'failed', startedAt: 1, endedAt: now - 2 * H }, { status: 'succeeded', startedAt: 1, endedAt: now },
  ], now), { running: 1, failed: 1 });
  assert.equal(formatHm(new Date(2026, 10, 30, 9, 5).getTime()), '09:05');
});

test('toolGist shows the command, path or pattern instead of raw JSON, also when the JSON was cut', async () => {
  const { toolGist } = await import('../../web/src/overviewLogic.ts');
  assert.equal(toolGist('{"command":"npm test -- --coverage","description":"Run tests"}'), 'npm test -- --coverage');
  assert.equal(toolGist('{"file_path":"db/migrations/0042_index.sql","old_string":"x"}'), 'db/migrations/0042_index.sql');
  assert.equal(toolGist('{"file_path":"db/migrations/0042_ind…'), 'db/migrations/0042_ind…');
  assert.equal(toolGist('{"pattern":"sso/callback","path":"src"}'), 'sso/callback');
  assert.equal(toolGist('{"command":"echo \\"hi\\""}'), 'echo "hi"');
  assert.equal(toolGist('{"foo":1}'), '{"foo":1}');
  assert.equal(toolGist('plain text'), 'plain text');
});
