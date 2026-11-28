import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readNewLines } from '../../../src/adapters/claude/tail.ts';

async function withTmp(fn: (file: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-'));
  try {
    await fn(path.join(dir, 'a.jsonl'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const init = { offset: 0, size: 0 };

test('reads complete lines and advances offset', async () => {
  await withTmp(async (f) => {
    await fs.writeFile(f, 'one\ntwo\n');
    const r = await readNewLines(f, init);
    assert.deepEqual(r.lines, [{ text: 'one', offset: 0 }, { text: 'two', offset: 4 }]);
    assert.equal(r.state.offset, 8);
    assert.equal(r.state.size, 8);
    assert.equal(r.more, false);
  });
});

test('tail keeps partial trailing line for next read', async () => {
  await withTmp(async (f) => {
    await fs.writeFile(f, '{"a":1}\n{"b":');
    const r1 = await readNewLines(f, init);
    assert.deepEqual(r1.lines, [{ text: '{"a":1}', offset: 0 }]);
    assert.equal(r1.state.offset, 8);
    await fs.appendFile(f, '2}\n');
    const r2 = await readNewLines(f, r1.state);
    assert.deepEqual(r2.lines, [{ text: '{"b":2}', offset: 8 }]);
  });
});

test('handles CRLF', async () => {
  await withTmp(async (f) => {
    await fs.writeFile(f, 'a\r\nb\r\n');
    const r = await readNewLines(f, init);
    assert.deepEqual(r.lines.map((l) => l.text), ['a', 'b']);
    assert.equal(r.state.offset, 6);
  });
});

test('restarts when file shrinks', async () => {
  await withTmp(async (f) => {
    await fs.writeFile(f, 'long line here\n');
    const r1 = await readNewLines(f, init);
    await fs.writeFile(f, 'x\n');
    const r2 = await readNewLines(f, r1.state);
    assert.deepEqual(r2.lines, [{ text: 'x', offset: 0 }]);
  });
});

test('respects maxBytes and reports more', async () => {
  await withTmp(async (f) => {
    await fs.writeFile(f, 'aaaa\nbbbb\ncccc\n');
    const r1 = await readNewLines(f, init, 6);
    assert.equal(r1.more, true);
    assert.ok(r1.lines.length >= 1 && r1.lines.length < 3);
    const all = [...r1.lines];
    let st = r1.state;
    for (let i = 0; i < 10; i++) {
      const r = await readNewLines(f, st, 6);
      all.push(...r.lines);
      st = r.state;
      if (!r.more) break;
    }
    assert.deepEqual(all.map((l) => l.text), ['aaaa', 'bbbb', 'cccc']);
    assert.equal(st.offset, 15);
  });
});

test('multi-byte UTF-8 split across chunk boundary decodes correctly', async () => {
  await withTmp(async (f) => {
    const word = 'Tiếng Việt ';
    const pad = 'a'.repeat(65536 - 1); // multi-byte char straddles the 64 KiB boundary
    const text = pad + word.repeat(5);
    await fs.writeFile(f, text + '\nnext\n');
    const r = await readNewLines(f, init);
    assert.equal(r.lines[0]!.text, text);
    assert.equal(r.lines[1]!.text, 'next');
    assert.equal(r.lines[1]!.offset, Buffer.byteLength(text) + 1);
  });
});
