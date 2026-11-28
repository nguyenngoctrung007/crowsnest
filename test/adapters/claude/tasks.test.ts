import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTaskFiles, parseExitTrailer, jobStatusFrom, readOutputTail } from '../../../src/adapters/claude/tasks.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'claude-temp');

async function withTmp(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crowsnest tác vụ nền '));
  try { await fn(root); } finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('lists tasks keyed by sessionId regardless of hash dir', async () => {
  const tasks = await listTaskFiles(FIXTURES);
  assert.deepEqual(tasks.map(t => t.taskId).sort(), ['fail', 'ok', 'running']);
  for (const t of tasks) {
    assert.equal(t.sessionId, 'sess-0001');
    assert.ok(t.mtimeMs > 0);
  }
});

test('listTaskFiles tolerates missing root and skips stray entries', async () => {
  assert.deepEqual(await listTaskFiles(path.join(FIXTURES, 'nope')), []);
  await withTmp(async root => {
    await fs.writeFile(path.join(root, 'stray.txt'), 'x');
    await fs.mkdir(path.join(root, 'h', 's', 'tasks'), { recursive: true });
    await fs.writeFile(path.join(root, 'h', 's', 'tasks', 'a.output'), 'x');
    await fs.writeFile(path.join(root, 'h', 's', 'tasks', 'a.txt'), 'x');
    await fs.mkdir(path.join(root, 'h', 's', 'tasks', 'dir.output'));
    const tasks = await listTaskFiles(root);
    assert.deepEqual(tasks.map(t => t.taskId), ['a']);
  });
});

test('trailer parsing', () => {
  assert.equal(parseExitTrailer('out\n\n[exited with code 0]\n'), 0);
  assert.equal(parseExitTrailer('out\n\n[exited with code 127]'), 127);
  assert.equal(parseExitTrailer('out\n[exited with code 3]\n\n'), 3);
  assert.equal(parseExitTrailer('just output\nmore\n'), null);
  assert.equal(parseExitTrailer(''), null);
  assert.equal(parseExitTrailer('[exited with code 1]\nlater output\n'), null);
});

test('status mapping', () => {
  assert.equal(jobStatusFrom(0, true), 'succeeded');
  assert.equal(jobStatusFrom(0, false), 'succeeded');
  assert.equal(jobStatusFrom(1, true), 'failed');
  assert.equal(jobStatusFrom(127, false), 'failed');
  assert.equal(jobStatusFrom(null, true), 'running');
  assert.equal(jobStatusFrom(null, false), 'unknown');
});

test('readOutputTail reads fixtures inside tempRoot', async () => {
  const all = await listTaskFiles(FIXTURES);
  const code = async (id: string) => {
    const r = await readOutputTail(FIXTURES, all.find(t => t.taskId === id)!.file, 10_000);
    assert.ok(r);
    assert.equal(r.truncated, false);
    return parseExitTrailer(r.text);
  };
  assert.equal(await code('ok'), 0);
  assert.equal(await code('fail'), 2);
  assert.equal(await code('running'), null);
});

test('readOutputTail rejects path outside tempRoot', async (t) => {
  await withTmp(async root => {
    const tempRoot = path.join(root, 'temp');
    await fs.mkdir(tempRoot);
    const outside = path.join(root, 'outside.txt');
    await fs.writeFile(outside, 'secret');
    assert.equal(await readOutputTail(tempRoot, path.join(tempRoot, '..', 'outside.txt'), 100), null);
    assert.equal(await readOutputTail(tempRoot, '../../etc/hosts', 100), null);
    assert.equal(await readOutputTail(tempRoot, outside, 100), null);
    assert.equal(await readOutputTail(tempRoot, path.join(tempRoot, 'missing.output'), 100), null);

    const link = path.join(tempRoot, 'link.output');
    try {
      await fs.symlink(outside, link);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM') { t.skip('symlink creation not permitted'); return; }
      throw e;
    }
    assert.equal(await readOutputTail(tempRoot, link, 100), null);
  });
});

test('readOutputTail returns last maxBytes and truncated=true', async () => {
  await withTmp(async root => {
    const f = path.join(root, 'big.output');
    await fs.writeFile(f, 'A'.repeat(1000) + 'TAILEND');
    assert.deepEqual(await readOutputTail(root, f, 7), { text: 'TAILEND', truncated: true });
    const full = await readOutputTail(root, f, 5000);
    assert.equal(full?.truncated, false);
    assert.equal(full?.text.length, 1007);
  });
});

test('output is ANSI-stripped and redacted', async () => {
  await withTmp(async root => {
    const f = path.join(root, 'x.output');
    const key = 'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
    await fs.writeFile(f, `\u001b[31mred\u001b[0m \u001b]0;title\u0007ok\nANTHROPIC_API_KEY=${key}\n`);
    const r = await readOutputTail(root, f, 10_000);
    assert.ok(r);
    assert.ok(!r.text.includes('\u001b'));
    assert.ok(r.text.startsWith('red ok'));
    assert.ok(!r.text.includes(key));
  });
});

test('strips escape fragments and control bytes', async () => {
  await withTmp(async root => {
    const f = path.join(root, 'e.output');
    const E = String.fromCharCode(27);
    const ST = E + String.fromCharCode(92);
    const nul = String.fromCharCode(0), bel = String.fromCharCode(7), del = String.fromCharCode(127);
    const input = 'a' + E + '(B' + 'b' + E + '7' + 'c' + E + '8' + 'd' + E + '=' + 'e' + E + '>' + 'f' + E + '[?25l' + 'g' + E + '[2K' + 'h'
      + E + ']8;;http://x' + ST + 'link' + E + ']8;;' + ST + 'i' + nul + 'j' + bel + 'k' + del + 'l\tm\r\nn\n';
    await fs.writeFile(f, input);
    const r = await readOutputTail(root, f, 10_000);
    assert.ok(r);
    assert.equal(r.text, 'abcdefghlinkijkl\tm\r\nn\n');
  });
});

test('junction/symlink dir escape and prefix sibling are rejected', async () => {
  await withTmp(async root => {
    const tempRoot = path.join(root, 'temp');
    const evil = path.join(root, 'temp-evil');
    const target = path.join(root, 'target');
    await fs.mkdir(tempRoot); await fs.mkdir(evil); await fs.mkdir(target);
    await fs.writeFile(path.join(target, 's.output'), 'secret');
    await fs.writeFile(path.join(evil, 'a.output'), 'secret');
    await fs.symlink(target, path.join(tempRoot, 'jn'), 'junction');
    assert.equal(await readOutputTail(tempRoot, path.join(tempRoot, 'jn', 's.output'), 100), null);
    assert.equal(await readOutputTail(tempRoot, path.join(evil, 'a.output'), 100), null);
    assert.equal(await readOutputTail(tempRoot, '../temp-evil/a.output', 100), null);
  });
});

test('truncation does not start mid UTF-8 character', async () => {
  await withTmp(async root => {
    const f = path.join(root, 'u.output');
    await fs.writeFile(f, 'é'.repeat(50));
    const r = await readOutputTail(root, f, 7);
    assert.ok(r);
    assert.ok(!r.text.includes('\uFFFD'));
    assert.equal(r.text, 'ééé');
    await fs.writeFile(f, '€'.repeat(10) + 'x');
    const r2 = await readOutputTail(root, f, 5);
    assert.ok(r2 && !r2.text.includes('\uFFFD'));
    assert.equal(r2.text, '€x');
  });
});

test('in-root name starting with .. is allowed', async () => {
  await withTmp(async root => {
    await fs.writeFile(path.join(root, '..foo.output'), 'hi');
    assert.deepEqual(await readOutputTail(root, path.join(root, '..foo.output'), 100), { text: 'hi', truncated: false });
  });
});

test('strips DCS/SOS/PM/APC string bodies and unterminated OSC/DCS up to end of text', async () => {
  await withTmp(async root => {
    const f = path.join(root, 's.output');
    const E = String.fromCharCode(27);
    const ST = E + String.fromCharCode(92);
    const bel = String.fromCharCode(7);
    const nl = String.fromCharCode(10);
    const input = 'a' + E + 'Pq#1;2;0;0;0' + ST + 'b' + E + 'Xsos body' + ST + 'c' + E + '^pm body' + bel + 'd' + E + '_apc body' + ST
      + 'e' + E + ']0;title' + bel + 'f' + nl + 'visible' + nl + E + ']8;;never terminated' + nl + 'secret-tail';
    await fs.writeFile(f, input);
    const r = await readOutputTail(root, f, 10_000);
    assert.ok(r);
    assert.equal(r.text, 'abcdef' + nl + 'visible' + nl);
    await fs.writeFile(f, 'x' + E + 'Pdcs unterminated' + nl + 'more');
    assert.equal((await readOutputTail(root, f, 10_000))?.text, 'x');
  });
});
