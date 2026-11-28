import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { probeWorkspace, GitProbe, stripCredentials } from '../../src/collector/git-probe.ts';
import type { CollectorRecord } from '../../src/core/ports.ts';

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'crow-git-')));
after(() => rmSync(base, { recursive: true, force: true }));
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' });
const same = (a: string | null, b: string) => assert.equal(a?.toLowerCase(), b.toLowerCase());

function mkRepo(name: string): string {
  const d = path.join(base, name);
  mkdirSync(d, { recursive: true });
  git(d, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(d, 'f.txt'), 'x');
  git(d, 'add', '.');
  git(d, 'commit', '-q', '-m', 'init');
  return d;
}

test('main repo facts', async () => {
  const d = mkRepo('main-repo');
  git(d, 'remote', 'add', 'origin', 'https://user:tok3n@example.com/o/r.git');
  const w = await probeWorkspace(d);
  assert.ok(w);
  same(w.path, d); same(w.repoRoot, d);
  assert.equal(w.isWorktree, false);
  assert.equal(w.branch, 'main');
  assert.equal(w.dirty, false);
  assert.equal(w.remoteUrl, 'https://example.com/o/r.git');
  assert.ok(!JSON.stringify(w).includes('tok3n'));
});

test('stripCredentials', () => {
  assert.equal(stripCredentials('https://u:p@h.com/a.git'), 'https://h.com/a.git');
  assert.equal(stripCredentials('git@github.com:o/r.git'), 'git@github.com:o/r.git');
  assert.equal(stripCredentials('ssh://git@h.com/o/r.git'), 'ssh://h.com/o/r.git');
});

test('worktree shares repoRoot with main', async () => {
  const d = mkRepo('wt-main');
  const wtDir = path.join(base, 'wt-other');
  git(d, 'worktree', 'add', '-q', '-b', 'feat', wtDir);
  const m = await probeWorkspace(d);
  const w = await probeWorkspace(wtDir);
  assert.ok(m && w);
  same(w.repoRoot, m.repoRoot!);
  same(w.path, wtDir);
  assert.equal(w.isWorktree, true);
  assert.equal(m.isWorktree, false);
  assert.equal(w.branch, 'feat');
});

test('dirty and branch detection', async () => {
  const d = mkRepo('dirty');
  git(d, 'checkout', '-q', '-b', 'topic');
  writeFileSync(path.join(d, 'new.txt'), 'y');
  const w = await probeWorkspace(d);
  assert.equal(w?.branch, 'topic');
  assert.equal(w?.dirty, true);
  git(d, 'checkout', '-q', '--detach');
  assert.equal((await probeWorkspace(d))?.branch, null);
});

test('probe of missing dir returns null without throwing', async () => {
  assert.equal(await probeWorkspace(path.join(base, 'nope-nope')), null);
});

test('non-repo dir returns null', async () => {
  const d = path.join(base, 'plain');
  mkdirSync(d);
  assert.equal(await probeWorkspace(d), null);
});

test('path with spaces and unicode', async () => {
  const d = mkRepo('thư mục thử nghiệm');
  const w = await probeWorkspace(d);
  assert.ok(w);
  same(w.path, d);
  assert.equal(w.branch, 'main');
});

test('cwd containing shell metacharacters is safe', async () => {
  const d = mkRepo('a&b;c');
  const w = await probeWorkspace(d);
  assert.ok(w);
  same(w.path, d);
});

test('GitProbe throttles per workspace and emits records', async () => {
  const d = mkRepo('throttle');
  const got: CollectorRecord[] = [];
  const p = new GitProbe({ minIntervalMs: 60_000, periodicMs: 60_000 });
  p.start({ push: (r) => got.push(...r) });
  p.observe(d, true); p.observe(d, true); p.observe(d, true);
  await p.idle();
  p.stop();
  assert.equal(got.length, 1);
  assert.equal(got[0]!.kind, 'workspace');
});

test('GitProbe emits cwd-only workspace for non-repo dir', async () => {
  const d = path.join(base, 'plain2');
  mkdirSync(d);
  const got: CollectorRecord[] = [];
  const p = new GitProbe({});
  p.start({ push: (r) => got.push(...r) });
  p.observe(d, true);
  await p.idle();
  p.stop();
  const w = got[0]!.value as { path: string; repoRoot: string | null; branch: string | null };
  assert.equal(w.path, d);
  assert.equal(w.repoRoot, null);
  assert.equal(w.branch, null);
});

test('GitProbe periodic re-probe of active workspaces; stop clears timers', async () => {
  const d = mkRepo('periodic');
  const got: CollectorRecord[] = [];
  const p = new GitProbe({ minIntervalMs: 1, periodicMs: 30 });
  p.start({ push: (r) => got.push(...r) });
  p.observe(d, true);
  const deadline = Date.now() + 10_000;
  while (got.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  p.stop();
  await p.idle();
  const n = got.length;
  assert.ok(n >= 2, `expected >=2 probes, got ${n}`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(got.length, n);
});

test('stripCredentials handles @ in password and token-only userinfo', () => {
  assert.equal(stripCredentials('https://u:p@ss@h.com/a.git'), 'https://h.com/a.git');
  assert.equal(stripCredentials('https://ghp_token@h.com/a.git'), 'https://h.com/a.git');
  assert.equal(stripCredentials('https://h.com/a@b.git'), 'https://h.com/a@b.git');
  assert.equal(stripCredentials('https://h.com/a.git'), 'https://h.com/a.git');
});

test('core.fsmonitor command in repo config is not executed', async () => {
  const d = mkRepo('fsmon');
  const marker = path.join(base, 'fsmon-marker');
  const hook = path.join(base, 'fsmon-hook.sh');
  const fwd = (p: string) => p.split(path.sep).join('/');
  writeFileSync(hook, `#!/bin/sh\ntouch "${fwd(marker)}"\n`);
  git(d, 'config', 'core.fsmonitor', `sh "${fwd(hook)}"`);
  const w = await probeWorkspace(d);
  assert.ok(w);
  assert.equal(existsSync(marker), false);
});

test('probe does not create index.lock', async () => {
  const d = mkRepo('nolock');
  const seen: string[][] = [];
  const w = await probeWorkspace(d, { run: async (args) => { seen.push(args); return null; } });
  assert.equal(w, null);
  assert.equal(seen.length, 1);
});

test('submodule: not a worktree, repoRoot is its own toplevel', async () => {
  const sub = mkRepo('sub-src');
  const sup = mkRepo('sup');
  git(sup, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod');
  const w = await probeWorkspace(path.join(sup, 'mod'));
  assert.ok(w);
  same(w.path, path.join(sup, 'mod'));
  same(w.repoRoot, path.join(sup, 'mod'));
  assert.equal(w.isWorktree, false);
});

test('separated gitdir: repoRoot is the toplevel', async () => {
  const d = path.join(base, 'sepgit-work');
  mkdirSync(d);
  git(d, 'init', '-q', '-b', 'main', '--separate-git-dir', path.join(base, 'sepgit-dir'));
  const w = await probeWorkspace(d);
  assert.ok(w);
  same(w.repoRoot, d);
});

test('cwd starting with a dash is treated as a path', async () => {
  mkRepo('-dash-repo');
  const prev = process.cwd();
  process.chdir(base);
  try {
    const w = await probeWorkspace('-dash-repo');
    assert.ok(w);
    assert.equal(w.branch, 'main');
  } finally { process.chdir(prev); }
});

test('probe timeout returns null', async () => {
  const d = mkRepo('timeout');
  assert.equal(await probeWorkspace(d, { timeoutMs: 1 }), null);
});

test('GitProbe never runs more than 3 probes concurrently and queues FIFO', async () => {
  let cur = 0, max = 0;
  const order: string[] = [];
  const p = new GitProbe({
    minIntervalMs: 60_000, periodicMs: 60_000,
    probe: async (cwd) => { order.push(cwd); cur++; max = Math.max(max, cur); await new Promise((r) => setTimeout(r, 20)); cur--; return null; },
  });
  const got: CollectorRecord[] = [];
  p.start({ push: (r) => got.push(...r) });
  const dirs = ['/a1', '/a2', '/a3', '/a4', '/a5', '/a6'].map((x) => path.join(base, x));
  for (const x of dirs) p.observe(x, true);
  await p.idle();
  p.stop();
  assert.equal(max, 3);
  assert.equal(got.length, 6);
  assert.deepEqual(order, dirs);
});
