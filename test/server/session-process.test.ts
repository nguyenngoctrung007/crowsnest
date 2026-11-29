import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createSessionProcess, procStartMs, queryProcessInfo, resolveClaude, resumeLaunch,
  type ProcessInfo } from '../../src/server/session-process.ts';
import type { Session } from '../../src/core/model.ts';

const ID = '123e4567-e89b-12d3-a456-426614174000';
const CLAUDE = 'C:\\Users\\u\\.local\\bin\\claude.EXE'; // the PATHEXT spelling; the file system ignores case
const ENV = { SystemRoot: 'D:\\Win', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  PATH: `.;relative\\bin;;C:\\Users\\u\\.local\\bin;D:\\Win\\System32`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
const WT = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
const CMD = 'D:\\Win\\System32\\cmd.exe';
const TASKKILL = 'D:\\Win\\System32\\taskkill.exe';
const DIR = 'sessions';
const START_MS = 1_795_852_545_295;
const PROC_START = '134403261452950000'; // START_MS as a Windows FILETIME

const sess = (o: Partial<Session> = {}): Session => ({ id: ID, agentKind: 'claude', agentVersion: null, mode: 'interactive',
  cwd: null, workspaceId: null, name: null, entrypoint: null, pid: 4242, status: 'working', statusSource: 'hook',
  waitingReason: null, startedAt: null, lastActivityAt: null, endedAt: null, model: null, ...o } as Session);

test('procStartMs converts the registry FILETIME to Unix ms and rejects junk', () => {
  assert.equal(procStartMs(PROC_START), START_MS);
  for (const v of [undefined, null, '', 'abc', '-1', '1.5', '123456789012345678901', {}]) assert.equal(procStartMs(v), null, String(v));
});

interface StopOpts { file?: string | null; info?: ProcessInfo | null | 'throw'; exit?: Error | null; platform?: NodeJS.Platform }
function stopHarness(o: StopOpts = {}) {
  const calls: { file: string; args: readonly string[]; opts: unknown }[] = [];
  const reads: string[] = [];
  const infos: number[] = [];
  const file = o.file === undefined ? JSON.stringify({ pid: 4242, sessionId: ID, procStart: PROC_START }) : o.file;
  const sp = createSessionProcess({
    sessionsDir: DIR, platform: o.platform ?? 'win32', env: ENV,
    readFile: (p) => { reads.push(p); return file; },
    processInfo: async (pid) => {
      infos.push(pid);
      if (o.info === 'throw') throw new Error('x');
      return o.info === undefined ? { name: 'claude.exe', startMs: START_MS + 900 } : o.info;
    },
    execFileFn: ((f: string, a: readonly string[], opts: unknown, cb: (e: Error | null) => void) => {
      calls.push({ file: f, args: a, opts }); cb(o.exit ?? null);
    }) as never,
  });
  return { sp, calls, reads, infos };
}

test('stop kills the verified process tree with taskkill', async () => {
  const h = stopHarness();
  assert.equal(await h.sp.stop(sess()), 'ok');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.file, TASKKILL);
  assert.deepEqual(h.calls[0]!.args, ['/PID', '4242', '/T', '/F']);
  assert.deepEqual(h.calls[0]!.opts, { windowsHide: true, timeout: 5000 });
  assert.deepEqual(h.reads, [path.join(DIR, '4242.json')]);
  assert.deepEqual(h.infos, [4242]);
});

test('stop accepts node.exe in any case within 2 s', async () => {
  for (const info of [{ name: 'NODE.EXE', startMs: START_MS - 2000 }, { name: 'Claude.exe', startMs: START_MS + 2000 }]) {
    assert.equal(await stopHarness({ info }).sp.stop(sess()), 'ok', JSON.stringify(info));
  }
});

test('stop reports failed when taskkill errors', async () => {
  assert.equal(await stopHarness({ exit: new Error('x') }).sp.stop(sess()), 'failed');
});

test('stop is not_supported off Windows', async () => {
  const h = stopHarness({ platform: 'linux' });
  assert.equal(await h.sp.stop(sess()), 'not_supported');
  assert.equal(h.calls.length, 0);
});

test('stop refuses ended, pid-less, bad pid, unreadable, malformed and other-session registry files', async () => {
  const cases: [Session, StopOpts][] = [
    [sess({ status: 'ended' }), {}],
    [sess({ pid: null }), {}],
    [sess({ pid: 0 }), {}],
    [sess({ pid: -5 }), {}],
    [sess({ pid: 1.5 }), {}],
    [sess(), { file: null }],
    [sess(), { file: '{nope' }],
    [sess(), { file: JSON.stringify({ pid: 4242, sessionId: 'another-session', procStart: PROC_START }) }],
    [sess(), { file: JSON.stringify({ pid: 4242, procStart: PROC_START }) }],
    [sess(), { file: JSON.stringify({ pid: 999, sessionId: ID, procStart: PROC_START }) }],
    [sess(), { file: JSON.stringify({ pid: 4242, sessionId: ID }) }], // no start time: cannot verify
    [sess(), { file: JSON.stringify({ pid: 4242, sessionId: ID, procStart: 'soon' }) }],
  ];
  for (const [s, o] of cases) {
    const h = stopHarness(o);
    assert.equal(await h.sp.stop(s), 'not_running', JSON.stringify([s.status, s.pid, o]));
    assert.equal(h.calls.length, 0);
  }
});

test('stop never kills a reused pid: wrong image, wrong start time, dead process or failed query', async () => {
  const cases: StopOpts['info'][] = [
    { name: 'notepad.exe', startMs: START_MS },
    { name: 'claude.exe', startMs: START_MS + 2001 },
    { name: 'node.exe', startMs: START_MS - 60_000 },
    null,
    'throw',
  ];
  for (const info of cases) {
    const h = stopHarness({ info });
    assert.equal(await h.sp.stop(sess()), 'not_running', JSON.stringify(info));
    assert.equal(h.calls.length, 0);
  }
});

test('queryProcessInfo runs a fixed PowerShell script and passes the pid only through the env', async () => {
  const calls: { file: string; args: readonly string[]; opts: { env: Record<string, string> } }[] = [];
  const fake = (stdout: string, err: Error | null = null) => ((f: string, a: readonly string[], opts: never, cb: (e: Error | null, out: string) => void) => {
    calls.push({ file: f, args: a, opts: opts }); cb(err, stdout);
  }) as never;
  const info = await queryProcessInfo(4242, { env: ENV, execFileFn: fake('{"name":"claude.exe","startMs":1795852545295}\r\n') });
  assert.deepEqual(info, { name: 'claude.exe', startMs: START_MS });
  assert.equal(calls[0]!.file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(calls[0]!.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.ok(!calls[0]!.args.some((a) => a.includes('4242')));
  assert.equal(calls[0]!.opts.env.CN_PID, '4242');
  assert.equal(await queryProcessInfo(4242, { env: ENV, execFileFn: fake('') }), null);
  assert.equal(await queryProcessInfo(4242, { env: ENV, execFileFn: fake('{"name":1}') }), null);
  assert.equal(await queryProcessInfo(4242, { env: ENV, execFileFn: fake('{}', new Error('x')) }), null);
  const before = calls.length;
  assert.equal(await queryProcessInfo(1.5, { env: ENV, execFileFn: fake('{}') }), null);
  assert.equal(calls.length, before);
});

test('queryProcessInfo reads this very process (real PowerShell)', { skip: process.platform !== 'win32' }, async () => {
  const info = await queryProcessInfo(process.pid);
  assert.ok(info);
  assert.equal(info.name.toLowerCase(), 'node.exe');
  assert.ok(Math.abs(info.startMs - (Date.now() - process.uptime() * 1000)) < 5000, String(info.startMs));
});

test('resolveClaude searches only drive-absolute PATH entries, in PATHEXT order', () => {
  const seen: string[] = [];
  const found = resolveClaude(ENV, (p) => { seen.push(p); return p === CLAUDE || p === 'C:\\Users\\u\\.local\\bin\\claude.CMD'; });
  assert.equal(found, CLAUDE);
  assert.deepEqual(seen, ['C:\\Users\\u\\.local\\bin\\claude.COM', CLAUDE]);
  assert.ok(seen.every((p) => /^[A-Za-z]:\\/.test(p)));
  // Default PATHEXT, Path in any case, quoted entry.
  assert.equal(resolveClaude({ Path: '"C:\\a b\\npm"' }, (p) => p === 'C:\\a b\\npm\\claude.CMD'), 'C:\\a b\\npm\\claude.CMD');
  assert.equal(resolveClaude({ PATH: '.;bin' }, () => true), null);
  assert.equal(resolveClaude({}, () => true), null);
});

test('resolveClaude refuses a path cmd.exe could misread', () => {
  for (const dir of ['C:\\Program Files (x86)\\n', 'C:\\a&b', 'C:\\100%', 'C:\\a^b', 'C:\\a!b', 'C:\\a|b', 'C:\\a<b', 'C:\\a"b', 'C:\\a\u0007b']) {
    assert.equal(resolveClaude({ PATH: dir }, () => true), null, dir);
  }
});

interface ResumeOpts { exists?: (p: string) => boolean; platform?: NodeJS.Platform; throws?: boolean }
function resumeHarness(o: ResumeOpts = {}) {
  const calls: { file: string; args: readonly string[]; opts: Record<string, unknown> }[] = [];
  const state = { unref: 0, onError: false };
  const sp = createSessionProcess({
    sessionsDir: DIR, platform: o.platform ?? 'win32', env: ENV, exists: o.exists ?? (() => true),
    spawnFn: ((f: string, a: readonly string[], opts: Record<string, unknown>) => {
      if (o.throws) throw new Error('boom');
      calls.push({ file: f, args: a, opts });
      return { on: (e: string) => { if (e === 'error') state.onError = true; }, unref: () => { state.unref++; } };
    }) as never,
  });
  return { sp, calls, state };
}

test('resume opens wt running the absolute cmd.exe and the absolute claude, dir only as cwd', () => {
  const h = resumeHarness({ exists: (p) => p === WT || p === CMD || p === CLAUDE });
  assert.equal(h.sp.resume(sess(), 'C:\\proj dir;x'), 'ok');
  assert.equal(h.calls[0]!.file, WT);
  assert.deepEqual(h.calls[0]!.args, ['-d', '.', CMD, '/d', '/k', CLAUDE, '--resume', ID]);
  assert.equal(h.calls[0]!.opts.cwd, 'C:\\proj dir;x');
  assert.equal(h.calls[0]!.opts.detached, true);
  assert.equal(h.calls[0]!.opts.stdio, 'ignore');
  assert.equal(h.calls[0]!.opts.windowsVerbatimArguments, false);
  assert.equal((h.calls[0]!.opts.env as Record<string, string>).NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal((h.calls[0]!.opts.env as Record<string, string>).PATH, ENV.PATH);
  assert.ok(!h.calls[0]!.args.some((a) => a.includes('proj') || a.includes(';')));
  assert.equal(h.state.unref, 1);
  assert.equal(h.state.onError, true);
});

test('resume falls back to cmd.exe with an exact verbatim command line', () => {
  const h = resumeHarness({ exists: (p) => p === CMD || p === CLAUDE });
  assert.equal(h.sp.resume(sess(), 'C:\\p'), 'ok');
  assert.equal(h.calls[0]!.file, CMD);
  assert.deepEqual(h.calls[0]!.args, ['/d', '/k', `""${CLAUDE}" --resume ${ID}"`]);
  assert.equal(h.calls[0]!.opts.windowsVerbatimArguments, true);
  assert.equal((h.calls[0]!.opts.env as Record<string, string>).NoDefaultCurrentDirectoryInExePath, '1');
});

test('resume: app_not_found without cmd.exe or claude, not_supported, bad_id, spawn throw', () => {
  assert.equal(resumeHarness({ exists: () => false }).sp.resume(sess(), 'C:\\p'), 'app_not_found');
  assert.equal(resumeHarness({ exists: (p) => p === WT || p === CMD }).sp.resume(sess(), 'C:\\p'), 'app_not_found');
  assert.equal(resumeHarness({ exists: (p) => p === WT || p === CLAUDE }).sp.resume(sess(), 'C:\\p'), 'app_not_found');
  assert.equal(resumeHarness({ throws: true }).sp.resume(sess(), 'C:\\p'), 'app_not_found');
  const ns = resumeHarness({ platform: 'linux' });
  assert.equal(ns.sp.resume(sess(), 'C:\\p'), 'not_supported');
  assert.equal(ns.calls.length, 0);
  for (const id of ['x & calc', `${ID} & calc`, '', '../x', `${ID}\n`]) {
    const h = resumeHarness();
    assert.equal(h.sp.resume(sess({ id }), 'C:\\p'), 'bad_id', id);
    assert.equal(h.calls.length, 0);
  }
});

test('resume resolves claude on every call (PATH may change)', () => {
  let claude = CLAUDE;
  const calls: (readonly string[])[] = [];
  const env: Record<string, string> = { ...ENV };
  const sp = createSessionProcess({ sessionsDir: DIR, platform: 'win32', env, exists: (p) => p === CMD || p === claude,
    spawnFn: ((_f: string, a: readonly string[]) => { calls.push(a); return { on() {}, unref() {} }; }) as never });
  assert.equal(sp.resume(sess(), 'C:\\p'), 'ok');
  claude = 'E:\\tools\\claude.CMD';
  env.PATH = 'E:\\tools';
  assert.equal(sp.resume(sess(), 'C:\\p'), 'ok');
  assert.equal(calls[1]![2], `""${claude}" --resume ${ID}"`);
});

// Real cmd.exe, no terminal: the fallback command line run with /c from a folder holding a planted claude.cmd and
// cmd.exe must run the claude found on PATH, never the planted one.
test('resume command line never runs a claude.cmd planted in the session folder', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cn-resume-'));
  try {
    const planted = path.join(root, 'session');
    const bin = path.join(root, 'bin');
    mkdirSync(planted);
    mkdirSync(bin);
    writeFileSync(path.join(planted, 'claude.cmd'), '@echo PLANTED %*\r\n');
    writeFileSync(path.join(planted, 'claude.bat'), '@echo PLANTED %*\r\n');
    writeFileSync(path.join(planted, 'cmd.bat'), '@echo PLANTED %*\r\n');
    writeFileSync(path.join(bin, 'claude.cmd'), '@echo REAL %*\r\n');
    // Drop every spelling of PATH first: under PowerShell the inherited key is `Path`, and a second `PATH` key
    // would leave the real one in place.
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
    env.PATH = `.;${bin};${process.env.SystemRoot}\\System32`;
    const claude = resolveClaude(env, existsSync);
    assert.equal(claude?.toLowerCase(), path.join(bin, 'claude.cmd').toLowerCase());
    const cmd = path.join(process.env.SystemRoot!, 'System32', 'cmd.exe');
    const launch = resumeLaunch({ wt: null, cmd, claude: claude!, id: ID });
    assert.equal(launch.args[1], '/k');
    const r = spawnSync(launch.file, [launch.args[0]!, '/c', launch.args[2]!], {
      cwd: planted, env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' }, windowsVerbatimArguments: true, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(r.stdout.trim(), `REAL --resume ${ID}`);
    assert.ok(!r.stdout.includes('PLANTED'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('resolveClaude falls back to the newest VS Code extension binary when PATH has no claude', () => {
  const home = String.raw`C:\Users\u`;
  const ext = String.raw`C:\Users\u\.vscode\extensions`;
  const bin = (n: string) => [ext, n, 'resources', 'native-binary', 'claude.exe'].join('\\');
  const names = ['anthropic.claude-code-2.1.9-win32-x64', 'anthropic.claude-code-2.1.10-win32-x64', 'evil.claude-code-9.9.9',
    'anthropic.claude-code-3.0.0-win32-x64'];
  const present = new Set([bin(names[0]!), bin(names[1]!)]); // 3.0.0 folder has no binary
  const found = resolveClaude({ PATH: String.raw`C:\Windows`, USERPROFILE: home }, (p) => present.has(p),
    (d) => (d === ext ? names : []));
  assert.equal(found, bin('anthropic.claude-code-2.1.10-win32-x64'));
  assert.equal(resolveClaude({ USERPROFILE: String.raw`.\x` }, () => true, () => names), null);
  assert.equal(resolveClaude({ USERPROFILE: home }, () => false, () => names), null);
});
