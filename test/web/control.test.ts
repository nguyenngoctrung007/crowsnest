import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePending, setAway, stopSession, resumeSession, isControlState, type QuestionView } from '../../web/src/api.ts';
import { allAnswered, composeAnswer, controlErrorText, formatCountdown, previewToolInput } from '../../web/src/control.ts';

const q = (question: string, header: string | null, multiSelect = false): QuestionView => ({
  question, header, multiSelect, options: [{ label: 'A', description: null }, { label: 'B', description: 'bee' }],
});

test('composeAnswer: header or question, multi-select and "Khác"', () => {
  const qs = [q('Chọn DB?', 'DB'), q('Tính năng nào?', null, true), q('Bỏ qua?', 'X')];
  const text = composeAnswer(qs, [
    { picked: ['A'], other: '' },
    { picked: ['A', 'B'], other: ' thêm ' },
    { picked: [], other: '' },
  ]);
  assert.equal(text, 'DB: A\nTính năng nào?: A, B, thêm');
  assert.equal(composeAnswer(qs, [{ picked: [], other: 'tự do' }]), 'DB: tự do');
});

test('allAnswered needs every question answered', () => {
  const qs = [q('1', null), q('2', null)];
  assert.equal(allAnswered(qs, [{ picked: ['A'], other: '' }, { picked: [], other: '  ' }]), false);
  assert.equal(allAnswered(qs, [{ picked: ['A'], other: '' }, { picked: [], other: 'x' }]), true);
  assert.equal(allAnswered([], []), false);
});

test('previewToolInput by tool', () => {
  assert.deepEqual(previewToolInput('Bash', { command: 'ls -la' }), { text: 'ls -la', mono: true, label: 'Lệnh', full: null });
  assert.equal(previewToolInput('Edit', { file_path: 'C:\a\b.ts', old_string: 'x' }).text, 'C:\a\b.ts');
  assert.equal(previewToolInput('Write', { file_path: '/x' }).label, 'Tệp');
  const small = previewToolInput('WebFetch', { url: 'u' });
  assert.equal(small.text, '{"url":"u"}');
  assert.equal(small.full, null);
  const big = previewToolInput('Other', { blob: 'z'.repeat(1000) });
  assert.ok(big.text.length <= 301 && big.text.endsWith('…'));
  assert.ok(big.full && big.full.length > big.text.length);
  assert.equal(previewToolInput('Bash', null).text, '{}'); // malformed input does not throw
});

test('formatCountdown', () => {
  assert.equal(formatCountdown(65_000, 0), '1:05');
  assert.equal(formatCountdown(500, 0), '0:01');
  assert.equal(formatCountdown(1000, 1000), null);
  assert.equal(formatCountdown(0, 5), null);
});

test('controlErrorText covers contract errors and falls back', () => {
  assert.match(controlErrorText('not found'), /hết hạn/);
  assert.equal(controlErrorText('???'), 'Có lỗi xảy ra');
});

test('isControlState validates shape', () => {
  assert.equal(isControlState({ away: { on: false, until: null }, pending: [] }), true);
  assert.equal(isControlState({ away: { on: true }, pending: [] }), false);
  assert.equal(isControlState({ away: { on: false, until: null }, pending: [{}] }), false);
  assert.equal(isControlState(null), false);
});

test('control POST helpers send the contract request and map responses', async () => {
  const real = globalThis.fetch;
  try {
    const seen: { url: string; init: RequestInit }[] = [];
    const stub = (f: () => Response | Promise<Response>) => {
      globalThis.fetch = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return f(); }) as unknown as typeof fetch;
    };
    const state = { away: { on: true, until: 123 }, pending: [] };
    stub(() => new Response(JSON.stringify(state), { status: 200 }));
    assert.deepEqual(await setAway(true, 4), { ok: true, data: state });
    assert.equal(seen[0]!.url, '/api/control/away');
    assert.equal(seen[0]!.init.method, 'POST');
    assert.deepEqual(seen[0]!.init.headers, { 'Content-Type': 'application/json', 'X-Crowsnest-Action': 'control' });
    assert.equal(seen[0]!.init.body, '{"on":true,"hours":4}');
    await setAway(false, 4);
    assert.equal(seen[1]!.init.body, '{"on":false}');

    stub(() => new Response(null, { status: 204 }));
    assert.deepEqual(await resolvePending('a/b', { action: 'reply', text: 'hi' }), { ok: true });
    assert.equal(seen[2]!.url, '/api/control/pending/a%2Fb');
    assert.equal(seen[2]!.init.body, '{"action":"reply","text":"hi"}');
    assert.deepEqual(await stopSession('s'), { ok: true });
    assert.equal(seen[3]!.url, '/api/sessions/s/stop');
    assert.deepEqual(await resumeSession('s'), { ok: true });
    assert.equal(seen[4]!.url, '/api/sessions/s/resume');

    stub(() => new Response('{"error":"not found"}', { status: 404 }));
    assert.deepEqual(await resolvePending('x', { action: 'allow' }), { ok: false, error: 'not found' });
    stub(() => new Response('oops', { status: 500 }));
    assert.deepEqual(await stopSession('s'), { ok: false, error: 'error' });
    stub(() => { throw new TypeError('x'); });
    assert.deepEqual(await resumeSession('s'), { ok: false, error: 'network' });
  } finally { globalThis.fetch = real; }
});
