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
  assert.deepEqual(previewToolInput('Bash', { command: 'ls -la' }),
    { text: 'ls -la', mono: true, label: 'Lệnh', full: null, long: false, blocks: [], hidden: false });
  assert.equal(previewToolInput('Edit', { file_path: 'C:\\a\\b.ts', old_string: 'x', new_string: 'y' }).text, 'C:\\a\\b.ts');
  assert.equal(previewToolInput('Write', { file_path: '/x', content: '' }).label, 'Tệp');
  const small = previewToolInput('WebFetch', { url: 'u' });
  assert.equal(small.text, '{"url":"u"}');
  assert.equal(small.full, null);
  const big = previewToolInput('Other', { blob: 'z'.repeat(1000) });
  assert.ok(big.text.length <= 301 && big.text.endsWith('…'));
  assert.ok(big.full && big.full.includes('z'.repeat(1000))); // the full view is never cut
  assert.equal(previewToolInput('Bash', null).text, '{}'); // malformed input does not throw
});

test('previewToolInput shows the whole Bash command, flagging long ones for the toggle', () => {
  const cmd = `echo start && ${'x'.repeat(6000)} && rm -rf /tmp/thing`;
  const v = previewToolInput('Bash', { command: cmd });
  assert.equal(v.text, cmd); // no silent cut
  assert.equal(v.long, true);
  assert.equal(previewToolInput('Bash', { command: 'a\nb\nc\nd\ne\nf\ng' }).long, true);
  assert.equal(previewToolInput('Bash', { command: 'a\nb' }).long, false);
});

test('previewToolInput shows what file tools write', () => {
  const w = previewToolInput('Write', { file_path: 'a.ts', content: 'line1\nline2' });
  assert.deepEqual(w.blocks, [{ label: 'Nội dung ghi', text: 'line1\nline2' }]);
  const e = previewToolInput('Edit', { file_path: 'a.ts', old_string: 'foo', new_string: 'bar', replace_all: true });
  assert.deepEqual(e.blocks, [{ label: 'Thay đoạn (mọi chỗ)', text: 'foo' }, { label: 'Bằng', text: 'bar' }]);
  const m = previewToolInput('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] });
  assert.deepEqual(m.blocks.map((b) => b.text), ['a', 'b', 'c', 'd']);
  assert.match(m.blocks[0]!.label, /1\/2/);
  const n = previewToolInput('NotebookEdit', { notebook_path: 'n.ipynb', cell_id: 'c1', new_source: 'print(1)', edit_mode: 'replace' });
  assert.equal(n.text, 'n.ipynb');
  assert.deepEqual(n.blocks, [{ label: 'Nội dung ô', text: 'print(1)' }]);
  // Unexpected shapes still show everything that was sent.
  const odd = previewToolInput('Write', { file_path: 'a.ts', content: 42, extra: 'z' });
  assert.equal(odd.blocks.length, 1);
  assert.match(odd.blocks[0]!.text, /"extra": "z"/);
  const oddEdit = previewToolInput('MultiEdit', { file_path: 'a.ts', edits: 'nope' });
  assert.match(oddEdit.blocks[0]!.text, /nope/);
});

test('previewToolInput flags invisible, bidi and control characters anywhere in the input', () => {
  for (const ch of ['\u200b', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\ufeff', '\u0000', '\u0007', '\u001b', '\r']) {
    assert.equal(previewToolInput('Bash', { command: `ls${ch} -la` }).hidden, true, JSON.stringify(ch));
  }
  assert.equal(previewToolInput('Write', { file_path: 'a', content: `ok\u202Eevil` }).hidden, true);
  assert.equal(previewToolInput('Other', { nested: [{ k: `x\u2067y` }] }).hidden, true);
  assert.equal(previewToolInput('Bash', { command: 'a\n\tb', description: 'tiếng Việt ✓' }).hidden, false);
  assert.equal(previewToolInput('Write', { file_path: 'a', content: 'windows\r\nline' }).hidden, false); // CRLF is normal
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
