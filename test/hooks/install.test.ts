import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HOOK_EVENTS, installHooks, uninstallHooks } from '../../src/hooks/install.ts';

const CMD = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Dự án\\crowsnest\\dist\\hooks\\hook-client.js"';
const fixedNow = () => new Date(2026, 10, 28, 9, 5, 7);

function setup(content?: string): { dir: string; file: string; done: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowsnest-install-'));
  const file = path.join(dir, 'settings.json');
  if (content !== undefined) writeFileSync(file, content);
  return { dir, file, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

test('HOOK_EVENTS lists the eight events', () => {
  assert.deepEqual([...HOOK_EVENTS], [
    'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SubagentStop',
  ]);
});

test('install is idempotent', () => {
  const t = setup('{}');
  try {
    const first = installHooks(t.file, CMD, fixedNow);
    assert.equal(first.added, 8);
    const afterFirst = readFileSync(t.file, 'utf8');
    const second = installHooks(t.file, CMD, fixedNow);
    assert.equal(second.added, 0);
    assert.equal(readFileSync(t.file, 'utf8'), afterFirst);
    const s = read(t.file);
    for (const ev of HOOK_EVENTS) {
      assert.deepEqual(s.hooks[ev], [{ matcher: '', hooks: [{ type: 'command', command: CMD, timeout: 2 }] }]);
    }
    assert.ok(afterFirst.endsWith('\n'));
  } finally {
    t.done();
  }
});

test('install preserves existing user hooks and other keys', () => {
  const user = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] };
  const t = setup(JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [user], Custom: [user] } }));
  try {
    installHooks(t.file, CMD, fixedNow);
    const s = read(t.file);
    assert.equal(s.model, 'opus');
    assert.deepEqual(s.permissions, { allow: ['Bash(ls)'] });
    assert.deepEqual(s.hooks.Custom, [user]);
    assert.equal(s.hooks.PreToolUse.length, 2);
    assert.deepEqual(s.hooks.PreToolUse[0], user);
  } finally {
    t.done();
  }
});

test('install refuses invalid json and writes nothing', () => {
  const t = setup('{ not json');
  try {
    assert.throws(() => installHooks(t.file, CMD, fixedNow));
    assert.equal(readFileSync(t.file, 'utf8'), '{ not json');
    assert.deepEqual(readdirSync(t.dir), ['settings.json']);
  } finally {
    t.done();
  }
});

test('install refuses non-object json and malformed hooks shape', () => {
  for (const bad of ['[]', '{"hooks":[]}', '{"hooks":{"Stop":"x"}}']) {
    const t = setup(bad);
    try {
      assert.throws(() => installHooks(t.file, CMD, fixedNow));
      assert.equal(readFileSync(t.file, 'utf8'), bad);
      assert.deepEqual(readdirSync(t.dir), ['settings.json']);
    } finally {
      t.done();
    }
  }
});

test('backup file is created', () => {
  const original = '{"model":"opus"}';
  const t = setup(original);
  try {
    const r = installHooks(t.file, CMD, fixedNow);
    assert.equal(r.backupFile, `${t.file}.crowsnest-backup-20261128090507`);
    assert.equal(readFileSync(r.backupFile!, 'utf8'), original);
    assert.deepEqual(readdirSync(t.dir).sort(), ['settings.json', 'settings.json.crowsnest-backup-20261128090507']);
  } finally {
    t.done();
  }
});

test('install creates settings file when missing, without backup', () => {
  const t = setup();
  try {
    const r = installHooks(t.file, CMD, fixedNow);
    assert.equal(r.backupFile, null);
    assert.equal(r.added, 8);
    assert.deepEqual(Object.keys(read(t.file)), ['hooks']);
    assert.deepEqual(readdirSync(t.dir), ['settings.json']);
  } finally {
    t.done();
  }
});

test('marker matches posix and windows paths, not unrelated commands', () => {
  const posix = '"/usr/bin/node" "/home/u/crowsnest/dist/hooks/hook-client.js"';
  const t = setup(JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'node other/hooks/hook-client.js' }] }] } }));
  try {
    installHooks(t.file, posix, fixedNow);
    // an unrelated hook-client without "crowsnest" is not ours: Stop now has 2 entries
    assert.equal(read(t.file).hooks.Stop.length, 2);
    assert.equal(installHooks(t.file, CMD, fixedNow).added, 0); // windows form recognized as existing
  } finally {
    t.done();
  }
});

test('uninstall removes only crowsnest entries', () => {
  const user = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] };
  const t = setup(JSON.stringify({ keep: 1, hooks: { PreToolUse: [user], Other: [user] } }));
  try {
    installHooks(t.file, CMD, fixedNow);
    const r = uninstallHooks(t.file);
    assert.equal(r.removed, 8);
    const s = read(t.file);
    assert.equal(s.keep, 1);
    assert.deepEqual(s.hooks, { PreToolUse: [user], Other: [user] });
    assert.equal(uninstallHooks(t.file).removed, 0);
  } finally {
    t.done();
  }
});

test('uninstall drops empty hooks key and tolerates missing file', () => {
  const t = setup('{"a":1}');
  try {
    installHooks(t.file, CMD, fixedNow);
    uninstallHooks(t.file);
    assert.deepEqual(read(t.file), { a: 1 });
    rmSync(t.file);
    assert.deepEqual(uninstallHooks(t.file), { removed: 0 });
    assert.equal(existsSync(t.file), false);
  } finally {
    t.done();
  }
});

test('uninstall refuses invalid json and writes nothing', () => {
  const t = setup('oops');
  try {
    assert.throws(() => uninstallHooks(t.file));
    assert.equal(readFileSync(t.file, 'utf8'), 'oops');
    assert.deepEqual(readdirSync(t.dir), ['settings.json']);
  } finally {
    t.done();
  }
});
