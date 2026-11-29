import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSessionProcess } from '../../src/server/session-process.ts';
import type { Session } from '../../src/core/model.ts';

const ID = '123e4567-e89b-12d3-a456-426614174000';
const ENV = { SystemRoot: 'D:\\Win', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
const WT = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
const CMD = 'D:\\Win\\System32\\cmd.exe';
const TASKKILL = 'D:\\Win\\System32\\taskkill.exe';
const DIR = 'sessions';

const sess = (o: Partial<Session> = {}): Session => ({ id: ID, agentKind: 'claude', agentVersion: null, mode: 'interactive',
  cwd: null, workspaceId: null, name: null, entrypoint: null, pid: 4242, status: 'working', statusSource: 'hook',
  waitingReason: null, startedAt: null, lastActivityAt: null, endedAt: null, model: null, ...o } as Session);

interface StopOpts { file?: string | null; alive?: boolean; exit?: Error | null; platform?: NodeJS.Platform }
function stopHarness(o: StopOpts = {}) {
  const calls: { file: string; args: readonly string[]; opts: unknown }[] = [];
  const reads: string[] = [];
  const file = o.file === undefined ? JSON.stringify({ pid: 4242, sessionId: ID }) : o.file;
  const sp = createSessionProcess({
    sessionsDir: DIR, platform: o.platform ?? 'win32', env: ENV,
    readFile: (p) => { reads.push(p); return file; },
    isAlive: () => o.alive ?? true,
    execFileFn: ((f: string, a: readonly string[], opts: unknown, cb: (e: Error | null) => void) => {
      calls.push({ file: f, args: a, opts }); cb(o.exit ?? null);
    }) as never,
  });
  return { sp, calls, reads };
}

test('stop kills the verified process tree with taskkill', async () => {
  const h = stopHarness();
  assert.equal(await h.sp.stop(sess()), 'ok');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.file, TASKKILL);
  assert.deepEqual(h.calls[0]!.args, ['/PID', '4242', '/T', '/F']);
  assert.deepEqual(h.calls[0]!.opts, { windowsHide: true, timeout: 5000 });
  assert.deepEqual(h.reads, [path.join(DIR, '4242.json')]);
});

test('stop reports failed when taskkill errors', async () => {
  assert.equal(await stopHarness({ exit: new Error('x') }).sp.stop(sess()), 'failed');
});

test('stop is not_supported off Windows', async () => {
  const h = stopHarness({ platform: 'linux' });
  assert.equal(await h.sp.stop(sess()), 'not_supported');
  assert.equal(h.calls.length, 0);
});

test('stop refuses ended, pid-less, bad pid, dead, unreadable, malformed and reused-pid sessions', async () => {
  const cases: [Session, StopOpts][] = [
    [sess({ status: 'ended' }), {}],
    [sess({ pid: null }), {}],
    [sess({ pid: 0 }), {}],
    [sess({ pid: -5 }), {}],
    [sess({ pid: 1.5 }), {}],
    [sess(), { alive: false }],
    [sess(), { file: null }],
    [sess(), { file: '{nope' }],
    [sess(), { file: JSON.stringify({ pid: 4242, sessionId: 'another-session' }) }],
    [sess(), { file: JSON.stringify({ pid: 4242 }) }],
  ];
  for (const [s, o] of cases) {
    const h = stopHarness(o);
    assert.equal(await h.sp.stop(s), 'not_running', JSON.stringify([s.status, s.pid, o]));
    assert.equal(h.calls.length, 0);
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

test('resume opens wt with dir only as cwd', () => {
  const h = resumeHarness();
  assert.equal(h.sp.resume(sess(), 'C:\\proj dir;x'), 'ok');
  assert.equal(h.calls[0]!.file, WT);
  assert.deepEqual(h.calls[0]!.args, ['-d', '.', 'cmd.exe', '/k', 'claude', '--resume', ID]);
  assert.equal(h.calls[0]!.opts.cwd, 'C:\\proj dir;x');
  assert.equal(h.calls[0]!.opts.detached, true);
  assert.equal(h.calls[0]!.opts.stdio, 'ignore');
  assert.ok(!h.calls[0]!.args.some((a) => a.includes('proj')));
  assert.equal(h.state.unref, 1);
  assert.equal(h.state.onError, true);
});

test('resume falls back to cmd.exe without wt', () => {
  const h = resumeHarness({ exists: (p) => p === CMD });
  assert.equal(h.sp.resume(sess(), 'C:\\p'), 'ok');
  assert.equal(h.calls[0]!.file, CMD);
  assert.deepEqual(h.calls[0]!.args, ['/k', 'claude', '--resume', ID]);
});

test('resume: app_not_found, not_supported, bad_id, spawn throw', () => {
  assert.equal(resumeHarness({ exists: () => false }).sp.resume(sess(), 'C:\\p'), 'app_not_found');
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
