import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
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
  await new Promise((r) => setTimeout(r, 400));
  p.stop();
  await p.idle();
  const n = got.length;
  assert.ok(n >= 2, `expected >=2 probes, got ${n}`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(got.length, n);
});
