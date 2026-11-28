import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { copyFileSync, mkdtempSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegistry, isPidAlive, sessionMode } from '../../../src/adapters/claude/sessions.ts';
import { claudePaths } from '../../../src/adapters/claude/paths.ts';
import { nextStatus } from '../../../src/adapters/claude/status.ts';

const fixtures = fileURLToPath(new URL('../../fixtures/claude-home/sessions', import.meta.url));
const tmpName = () => mkdtempSync(path.join(os.tmpdir(), 'crows nest Việt Nam '));

test('registry ignores .key files', async () => {
  const dir = tmpName();
  try {
    for (const f of readdirSync(fixtures)) copyFileSync(path.join(fixtures, f), path.join(dir, f));
    const reads: string[] = [];
    const orig = fs.readFile;
    const spy = mock.method(fs, 'readFile', (...a: Parameters<typeof orig>) => { reads.push(String(a[0])); return orig(...a); });
    let entries;
    try { entries = await readRegistry(dir); } finally { spy.mock.restore(); }
    assert.ok(reads.length >= 2);
    assert.ok(reads.every((p) => p.endsWith('.json')), reads.join(','));
    assert.deepEqual(entries.map((e) => e.pid).sort(), [111, 222]);
    const one = entries.find((e) => e.pid === 111)!;
    assert.equal(one.cwd, 'd:\\Work space\\Dự án');
    assert.equal(one.entrypoint, 'claude-vscode');
    assert.equal(one.status, 'busy');
    assert.equal(entries.find((e) => e.pid === 222)!.name, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('registry tolerates missing dir and malformed files', async () => {
  assert.deepEqual(await readRegistry(path.join(os.tmpdir(), 'no such dir Việt')), []);
  const dir = tmpName();
  try {
    writeFileSync(path.join(dir, '5.json'), '{not json');
    writeFileSync(path.join(dir, '6.json'), 'null');
    assert.deepEqual(await readRegistry(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stale registry file with dead pid is ended', async () => {
  const dead = 999999;
  assert.equal(isPidAlive(dead), false, 'pick another dead pid: 999999 is alive');
  const dir = tmpName();
  try {
    writeFileSync(path.join(dir, `${dead}.json`),
      JSON.stringify({ pid: dead, sessionId: 's-dead', cwd: '/x', kind: 'interactive', status: 'busy' }));
    const [e] = await readRegistry(dir);
    const s = nextStatus({ status: 'working', source: 'hook', waitingReason: null, lastHookAt: Date.now() },
      { source: 'registry', status: e!.status, alive: isPidAlive(e!.pid), at: Date.now() });
    assert.equal(s.status, 'ended');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('isPidAlive', () => {
  assert.equal(isPidAlive(process.pid), true);
  for (const bad of [0, -1, NaN, 1.5]) assert.equal(isPidAlive(bad), false);
});

test('mode rules', () => {
  const rows: [string | null, string | null, string][] = [
    ['interactive', null, 'interactive'], ['interactive', 'sdk-ts', 'interactive'],
    [null, 'cli', 'interactive'], ['sdk', 'claude-vscode', 'interactive'], [null, 'claude-jetbrains', 'interactive'],
    [null, 'claude-desktop', 'interactive'], ['sdk', 'sdk-ts', 'automated'], [null, null, 'automated'], ['headless', 'x', 'automated'],
  ];
  for (const [k, e, want] of rows) assert.equal(sessionMode(k, e), want, `${k}/${e}`);
});

test('claudePaths', () => {
  const d = claudePaths({}, '/home/u', '/tmp');
  assert.equal(d.home, path.join('/home/u', '.claude'));
  assert.equal(d.sessionsDir, path.join('/home/u', '.claude', 'sessions'));
  assert.equal(d.projectsDir, path.join('/home/u', '.claude', 'projects'));
  assert.equal(d.settingsFile, path.join('/home/u', '.claude', 'settings.json'));
  assert.equal(d.tempRoot, path.join('/tmp', 'claude'));
  assert.equal(claudePaths({ CLAUDE_CONFIG_DIR: '/cfg' }, '/home/u', '/tmp').sessionsDir, path.join('/cfg', 'sessions'));
  assert.ok(claudePaths({}).home.endsWith('.claude'));
});

test('readRegistry returns [] only for ENOENT, rethrows other errors', async () => {
  const dir = tmpName();
  try {
    const file = path.join(dir, 'afile');
    writeFileSync(file, 'x');
    await assert.rejects(readRegistry(file), (e: NodeJS.ErrnoException) => e.code === 'ENOTDIR');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('registry exposes waitingFor (R18a)', async () => {
  const entries = await readRegistry(fixtures);
  assert.equal(entries.find((e) => e.pid === 222)!.waitingFor, 'permission prompt');
  assert.equal(entries.find((e) => e.pid === 111)!.waitingFor, null);
});
