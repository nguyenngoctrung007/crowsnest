import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOpener, isOpenTarget, RateLimiter, resolveLaunch, usableDir } from '../../src/server/open.ts';

const ENV = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files', SystemRoot: 'D:\\Win' };
const CODE_USER = 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
const CODE_MACHINE = 'C:\\Program Files\\Microsoft VS Code\\Code.exe';
const WT = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
const PWSH = 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const only = (...files: string[]) => (p: string) => files.includes(p);

test('isOpenTarget accepts exactly the three targets', () => {
  for (const t of ['vscode', 'terminal', 'explorer']) assert.equal(isOpenTarget(t), true);
  for (const t of ['VSCODE', 'cmd', '', null, undefined, 1, {}, ['vscode']]) assert.equal(isOpenTarget(t), false);
});

test('resolveLaunch: VS Code prefers the user install, then the machine install, else null', () => {
  assert.deepEqual(resolveLaunch('vscode', ENV, only(CODE_USER, CODE_MACHINE)), { file: CODE_USER, args: ['.'] });
  assert.deepEqual(resolveLaunch('vscode', ENV, only(CODE_MACHINE)), { file: CODE_MACHINE, args: ['.'] });
  assert.equal(resolveLaunch('vscode', ENV, only()), null);
});

test('resolveLaunch: terminal uses Windows Terminal, falling back to PowerShell', () => {
  assert.deepEqual(resolveLaunch('terminal', ENV, only(WT, PWSH)), { file: WT, args: ['-d', '.'] });
  assert.deepEqual(resolveLaunch('terminal', ENV, only(PWSH)), { file: PWSH, args: ['-NoExit'] });
  assert.equal(resolveLaunch('terminal', ENV, only()), null);
});

test('resolveLaunch: explorer lives in SystemRoot', () => {
  assert.deepEqual(resolveLaunch('explorer', ENV, only('D:\\Win\\explorer.exe')), { file: 'D:\\Win\\explorer.exe', args: ['.'] });
});

test('resolveLaunch ignores environment values that are not drive-absolute paths', () => {
  const bad = { LOCALAPPDATA: '\\\\evil\\share', ProgramFiles: 'relative\\dir', SystemRoot: '.\\x' };
  const seen: string[] = [];
  const exists = (p: string) => { seen.push(p); return true; };
  assert.deepEqual(resolveLaunch('explorer', bad, exists), { file: 'C:\\Windows\\explorer.exe', args: ['.'] });
  assert.equal(resolveLaunch('vscode', bad, exists), null);
  assert.deepEqual(resolveLaunch('terminal', bad, exists),
    { file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoExit'] });
  assert.ok(seen.every((p) => /^C:\\Windows\\/.test(p)), seen.join(' | '));
  assert.equal(resolveLaunch('explorer', {}, exists)?.file, 'C:\\Windows\\explorer.exe');
});

test('usableDir accepts only an existing, absolute, local directory', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'crowsnest-open-'));
  try {
    const dir = path.join(base, "a;b,c&d 'e' ở đây");
    mkdirSync(dir);
    writeFileSync(path.join(base, 'file.txt'), 'x');
    assert.equal(usableDir(dir), true);
    assert.equal(usableDir(null), false);
    assert.equal(usableDir(''), false);
    assert.equal(usableDir('relative\\dir'), false);
    assert.equal(usableDir('\\\\srv\\share'), false);
    assert.equal(usableDir('//srv/share'), false);
    assert.equal(usableDir('\\\\?\\C:\\Windows'), false);
    assert.equal(usableDir(path.join(base, 'missing')), false);
    assert.equal(usableDir(path.join(base, 'file.txt')), false);
    assert.equal(usableDir(`${dir}\0x`), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('usableDir never stats a UNC path (no SMB lookup)', () => {
  const seen: string[] = [];
  const stat = (p: string) => { seen.push(p); return { isDirectory: () => true }; };
  assert.equal(usableDir('\\\\srv\\share\\x', stat), false);
  assert.equal(usableDir('//srv/share/x', stat), false);
  assert.deepEqual(seen, []);
});

interface Call { file: string; args: string[]; options: Record<string, unknown> }
function fakeSpawn(calls: Call[], o: { throws?: boolean } = {}) {
  return ((file: string, args: string[], options: Record<string, unknown>) => {
    if (o.throws) throw new Error('spawn EINVAL');
    calls.push({ file, args, options });
    const child = new EventEmitter() as EventEmitter & { unref(): void; unrefed?: boolean };
    child.unref = () => { child.unrefed = true; };
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
}

test('open() starts the program with the folder as cwd, never in argv', () => {
  const calls: Call[] = [];
  const dir = 'C:\\Dự án\\a;b,c&d "e" f';
  const opener = createOpener({ platform: 'win32', env: ENV, exists: only(CODE_USER, WT, 'D:\\Win\\explorer.exe'), spawnFn: fakeSpawn(calls) });
  assert.equal(opener.open('vscode', dir), 'ok');
  assert.equal(opener.open('terminal', dir), 'ok');
  assert.equal(opener.open('explorer', dir), 'ok');
  assert.deepEqual(calls.map((c) => [c.file, c.args]), [[CODE_USER, ['.']], [WT, ['-d', '.']], ['D:\\Win\\explorer.exe', ['.']]]);
  for (const c of calls) {
    assert.equal(c.options.cwd, dir);
    assert.equal(c.options.shell, undefined);
    assert.equal(c.options.detached, true);
    assert.equal(c.options.stdio, 'ignore');
    assert.ok(!c.args.some((a) => a.includes('Dự án')));
  }
});

test('open() reports a missing program, other platforms and spawn failures without throwing', () => {
  const calls: Call[] = [];
  assert.equal(createOpener({ platform: 'win32', env: ENV, exists: only(), spawnFn: fakeSpawn(calls) }).open('vscode', 'C:\\x'), 'app_not_found');
  assert.equal(createOpener({ platform: 'linux', env: ENV, exists: () => true, spawnFn: fakeSpawn(calls) }).open('explorer', '/x'), 'not_supported');
  assert.equal(calls.length, 0);
  assert.equal(createOpener({ platform: 'win32', env: ENV, exists: () => true, spawnFn: fakeSpawn(calls, { throws: true }) })
    .open('explorer', 'C:\\x'), 'app_not_found');
});

test('open() swallows async spawn errors and unrefs the child', () => {
  let child: (EventEmitter & { unrefed?: boolean }) | undefined;
  const spawnFn = ((...a: Parameters<ReturnType<typeof fakeSpawn>>) => {
    child = fakeSpawn([])(...a) as unknown as EventEmitter & { unrefed?: boolean };
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  const opener = createOpener({ platform: 'win32', env: ENV, exists: () => true, spawnFn });
  assert.equal(opener.open('explorer', 'C:\\x'), 'ok');
  assert.equal(child!.unrefed, true);
  assert.doesNotThrow(() => child!.emit('error', new Error('ENOENT')));
});

test('RateLimiter allows max calls per sliding window', () => {
  let now = 0;
  const rl = new RateLimiter(5, 10_000, () => now);
  for (let i = 0; i < 5; i++) assert.equal(rl.take(), true);
  assert.equal(rl.take(), false);
  now = 9_999;
  assert.equal(rl.take(), false);
  now = 10_000; // the first five have left the window; refused attempts never counted
  for (let i = 0; i < 5; i++) assert.equal(rl.take(), true);
  assert.equal(rl.take(), false);
});

test('realDir resolves links and returns null for a missing folder', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { realDir } = await import('../../src/server/open.ts');
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'crowsnest-realdir-')));
  try {
    const target = path.join(base, 'target');
    mkdirSync(target);
    symlinkSync(target, path.join(base, 'link'), 'junction');
    assert.equal(realDir(path.join(base, 'link')), target);
    assert.equal(realDir(path.join(base, 'missing')), null);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
