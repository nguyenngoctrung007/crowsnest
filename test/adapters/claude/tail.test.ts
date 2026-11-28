import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readNewLines } from '../../../src/adapters/claude/tail.ts';

async function withTmp(fn: (file: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thư mục thử '));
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
    assert.deepEqual(r1.lines, [{ text: 'aaaa', offset: 0 }]);
    assert.equal(r1.more, true);
    const r2 = await readNewLines(f, r1.state, 6);
    assert.deepEqual(r2.lines, [{ text: 'bbbb', offset: 5 }]);
    assert.equal(r2.more, true);
    const r3 = await readNewLines(f, r2.state, 6);
    assert.deepEqual(r3.lines, [{ text: 'cccc', offset: 10 }]);
    assert.equal(r3.more, false);
    assert.equal(r3.state.offset, 15);
  });
});

test('multi-byte UTF-8 split across chunk boundary decodes correctly', async () => {
  await withTmp(async (f) => {
    const text = 'a'.repeat(65535) + 'ế' + ' Việt Nam';
    const charStart = 65535;
    const charEnd = charStart + Buffer.byteLength('ế');
    assert.ok(charStart < 65536 && charEnd > 65536, 'char must straddle the 64 KiB boundary');
    await fs.writeFile(f, text + '\nnext\n');
    const r = await readNewLines(f, init);
    assert.equal(r.lines[0]!.text, text);
    assert.equal(r.lines[1]!.text, 'next');
    assert.equal(r.lines[1]!.offset, Buffer.byteLength(text) + 1);
  });
});

test('restarts when inode changes', async (t) => {
  await withTmp(async (f) => {
    await fs.writeFile(f, 'old1\n');
    const r1 = await readNewLines(f, init);
    if (r1.state.ino === undefined) return t.skip('ino not observable');
    const tmp = f + '.new';
    await fs.writeFile(tmp, 'new1\nnew2\n');
    await fs.rename(tmp, f);
    const r2 = await readNewLines(f, r1.state);
    if (r2.state.ino === r1.state.ino) return t.skip('ino reused by FS');
    assert.deepEqual(r2.lines.map((l) => l.text), ['new1', 'new2']);
  });
});

test('drops over-long line and keeps bounded memory', async () => {
  await withTmp(async (f) => {
    await fs.writeFile(f, 'x'.repeat(30) + '\nok\n');
    const r = await readNewLines(f, init, undefined, 10);
    assert.deepEqual(r.lines, [{ text: 'ok', offset: 31 }]);
    // skip state carries across reads when the long line spans reads
    await fs.writeFile(f, 'y'.repeat(30) + '\nok2\n');
    let st = { offset: 0, size: 0 };
    const texts: string[] = [];
    for (let i = 0; i < 20; i++) {
      const rr = await readNewLines(f, st, 8, 10);
      texts.push(...rr.lines.map((l) => l.text));
      st = rr.state;
      if (!rr.more) break;
    }
    assert.deepEqual(texts, ['ok2']);
  });
});

test('skip state carries across calls that end mid-long-line after returning lines', async () => {
  await withTmp(async (f) => {
    const nl = String.fromCharCode(10);
    await fs.writeFile(f, 'a' + nl + 'b' + nl + 'x'.repeat(50) + nl + 'ok' + nl);
    const r1 = await readNewLines(f, init, 10, 5);
    assert.deepEqual(r1.lines.map((l) => l.text), ['a', 'b']);
    assert.equal(r1.state.skip, true, 'call ended inside the over-long line');
    assert.equal(r1.more, true);
    const texts: string[] = [];
    let st = r1.state;
    for (let i = 0; i < 20; i++) {
      const rr = await readNewLines(f, st, 10, 5);
      texts.push(...rr.lines.map((l) => l.text));
      st = rr.state;
      if (!rr.more) break;
    }
    assert.deepEqual(texts, ['ok']);
  });
});

test('skipping an over-long line honors the maxBytes budget', async () => {
  await withTmp(async (f) => {
    const nl = String.fromCharCode(10);
    await fs.writeFile(f, 'z'.repeat(100) + nl + 'ok' + nl);
    const r = await readNewLines(f, init, 20, 10);
    assert.deepEqual(r.lines, []);
    assert.equal(r.more, true);
    assert.deepEqual([r.state.skip, r.state.offset], [true, 20]);
    const texts: string[] = [];
    let st = r.state;
    for (let i = 0; i < 20; i++) {
      const rr = await readNewLines(f, st, 20, 10);
      texts.push(...rr.lines.map((l) => l.text));
      st = rr.state;
      if (!rr.more) break;
    }
    assert.deepEqual(texts, ['ok']);
  });
});
