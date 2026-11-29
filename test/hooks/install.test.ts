import { test, mock } from 'node:test';
import fs, { chmodSync, statSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
    // windows form is recognized as ours and replaces the stale posix command
    assert.equal(installHooks(t.file, CMD, fixedNow).added, 8);
    const stop = read(t.file).hooks.Stop;
    assert.equal(stop.length, 2);
    assert.equal(stop[1].hooks[0].command, CMD);
  } finally {
    t.done();
  }
});

test('install replaces stale crowsnest entries and keeps user hooks', () => {
  const user = { matcher: '', hooks: [{ type: 'command', command: 'echo hi' }] };
  const old = '"node" "/old/crowsnest/dist/hooks/hook-client.js"';
  const t = setup(JSON.stringify({ hooks: { Stop: [user, { matcher: '', hooks: [{ type: 'command', command: old, timeout: 2 }] }] } }));
  try {
    installHooks(t.file, CMD, fixedNow);
    const s = read(t.file);
    assert.equal(s.hooks.Stop.length, 2);
    assert.deepEqual(s.hooks.Stop[0], user);
    assert.equal(s.hooks.Stop[1].hooks[0].command, CMD);
    assert.equal(installHooks(t.file, CMD, fixedNow).added, 0);
  } finally {
    t.done();
  }
});

test('install accepts a leading BOM but refuses comments', () => {
  const t = setup('﻿{"a":1}');
  try {
    assert.equal(installHooks(t.file, CMD, fixedNow).added, 8);
    assert.equal(read(t.file).a, 1);
  } finally {
    t.done();
  }
  const c = setup('// hi\n{"a":1}');
  try {
    assert.throws(() => installHooks(c.file, CMD, fixedNow));
    assert.equal(readFileSync(c.file, 'utf8'), '// hi\n{"a":1}');
    assert.deepEqual(readdirSync(c.dir), ['settings.json']);
  } finally {
    c.done();
  }
});

test('backup name gets a -N suffix on collision and never overwrites', () => {
  const t = setup('{"a":1}');
  try {
    const first = installHooks(t.file, CMD, fixedNow);
    writeFileSync(t.file, '{"a":2}');
    const second = installHooks(t.file, CMD, fixedNow);
    assert.notEqual(second.backupFile, first.backupFile);
    assert.match(second.backupFile!, /-20261128090507-1$/);
    assert.equal(readFileSync(first.backupFile!, 'utf8'), '{"a":1}');
    assert.equal(readFileSync(second.backupFile!, 'utf8'), '{"a":2}');
  } finally {
    t.done();
  }
});

test('uninstall creates a backup when it removes something', () => {
  const t = setup('{"a":1}');
  try {
    installHooks(t.file, CMD, fixedNow);
    const installed = readFileSync(t.file, 'utf8');
    const r = uninstallHooks(t.file, fixedNow);
    assert.equal(r.removed, 8);
    const backups = () => readdirSync(t.dir).filter((n) => n.includes('crowsnest-backup'));
    assert.equal(backups().length, 2);
    assert.ok(backups().some((n) => readFileSync(path.join(t.dir, n), 'utf8') === installed));
    uninstallHooks(t.file, fixedNow); // nothing removed: no new backup
    assert.equal(backups().length, 2);
  } finally {
    t.done();
  }
});

test('failed write removes the temp file and leaves settings untouched', () => {
  const t = setup('{"a":1}');
  const m = mock.method(fs, 'renameSync', () => {
    throw new Error('boom');
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => installHooks(t.file, CMD, fixedNow), /boom/);
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
  try {
    assert.equal(readFileSync(t.file, 'utf8'), '{"a":1}');
    assert.deepEqual(readdirSync(t.dir).filter((n) => n.includes('.tmp-')), []);
  } finally {
    t.done();
  }
});

test('install follows a symlinked settings.json and keeps the link', (t) => {
  const s = setup();
  try {
    const real = path.join(s.dir, 'real-settings.json');
    writeFileSync(real, '{"a":1}');
    try {
      symlinkSync(real, s.file, 'file');
    } catch {
      t.skip('cannot create symlink here');
      return;
    }
    installHooks(s.file, CMD, fixedNow);
    assert.ok(fs.lstatSync(s.file).isSymbolicLink());
    assert.equal(JSON.parse(readFileSync(real, 'utf8')).hooks.Stop.length, 1);
    uninstallHooks(s.file, fixedNow);
    assert.ok(fs.lstatSync(s.file).isSymbolicLink());
    assert.equal(JSON.parse(readFileSync(real, 'utf8')).hooks, undefined);
  } finally {
    s.done();
  }
});

test('install and uninstall preserve file mode', { skip: process.platform === 'win32' }, () => {
  const t = setup('{"a":1}');
  try {
    chmodSync(t.file, 0o600);
    installHooks(t.file, CMD, fixedNow);
    assert.equal(statSync(t.file).mode & 0o777, 0o600);
    uninstallHooks(t.file, fixedNow);
    assert.equal(statSync(t.file).mode & 0o777, 0o600);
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

test('missing settings + failed write leaves no placeholder or temp file', () => {
  const t = setup();
  const m = mock.method(fs, 'renameSync', () => {
    throw new Error('boom');
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => installHooks(t.file, CMD, fixedNow), /boom/);
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
  try {
    assert.deepEqual(readdirSync(t.dir), []);
  } finally {
    t.done();
  }
});

test('marker is case-insensitive (CrowsNest checkout folder)', () => {
  const cmd = '"C:\\Dev\\CrowsNest\\dist\\hooks\\Hook-Client.js"';
  const t = setup(JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: cmd }] }] } }));
  try {
    assert.deepEqual(uninstallHooks(t.file, fixedNow), { removed: 1 });
  } finally {
    t.done();
  }
});

const CTL = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Dự án\\crowsnest\\dist\\hooks\\control-client.js"';

test('install with controlCommand adds the three control entries, idempotently', () => {
  const t = setup('{}');
  try {
    const first = installHooks(t.file, CMD, fixedNow, { controlCommand: CTL });
    assert.equal(first.added, 11);
    const afterFirst = readFileSync(t.file, 'utf8');
    const s = read(t.file);
    const ctl = (m: string) => ({ matcher: m, hooks: [{ type: 'command', command: CTL, timeout: 600 }] });
    assert.deepEqual(s.hooks.PermissionRequest, [ctl('')]);
    assert.ok(s.hooks.PreToolUse.some((e: unknown) => JSON.stringify(e) === JSON.stringify(ctl('AskUserQuestion'))));
    assert.ok(s.hooks.Stop.some((e: unknown) => JSON.stringify(e) === JSON.stringify(ctl(''))));
    assert.equal(s.hooks.PreToolUse.length, 2);
    assert.equal(s.hooks.Stop.length, 2);
    const second = installHooks(t.file, CMD, fixedNow, { controlCommand: CTL });
    assert.equal(second.added, 0);
    assert.equal(readFileSync(t.file, 'utf8'), afterFirst);
  } finally {
    t.done();
  }
});

test('control install on top of observation-only install adds only 3; plain reinstall keeps control entries', () => {
  const t = setup('{}');
  try {
    installHooks(t.file, CMD, fixedNow);
    assert.equal(installHooks(t.file, CMD, fixedNow, { controlCommand: CTL }).added, 3);
    assert.equal(installHooks(t.file, CMD, fixedNow).added, 0);
    assert.equal(read(t.file).hooks.PermissionRequest.length, 1);
  } finally {
    t.done();
  }
});

test('control reinstall with a moved path replaces the stale entry; user hooks untouched; uninstall removes both', () => {
  const user = { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'echo mine' }] };
  const t = setup(JSON.stringify({ hooks: { PermissionRequest: [user], Stop: [user] } }));
  try {
    const old = CTL.replace('Dự án', 'old');
    installHooks(t.file, CMD, fixedNow, { controlCommand: old });
    installHooks(t.file, CMD, fixedNow, { controlCommand: CTL });
    const s = read(t.file);
    const flat = JSON.stringify(s);
    assert.ok(!flat.includes('old'));
    assert.equal(s.hooks.PermissionRequest.length, 2);
    assert.deepEqual(s.hooks.PermissionRequest[0], user);
    const res = uninstallHooks(t.file, fixedNow);
    assert.equal(res.removed, 11);
    const after = read(t.file);
    assert.deepEqual(after.hooks, { PermissionRequest: [user], Stop: [user] });
  } finally {
    t.done();
  }
});

test('an unrelated command containing control-client is not treated as ours', () => {
  const user = { matcher: '', hooks: [{ type: 'command', command: 'node /other/hooks/control-client.js' }] };
  const t = setup(JSON.stringify({ hooks: { Stop: [user] } }));
  try {
    installHooks(t.file, CMD, fixedNow, { controlCommand: CTL });
    assert.ok(read(t.file).hooks.Stop.some((e: unknown) => JSON.stringify(e) === JSON.stringify(user)));
    uninstallHooks(t.file, fixedNow);
    assert.deepEqual(read(t.file).hooks, { Stop: [user] });
  } finally {
    t.done();
  }
});
