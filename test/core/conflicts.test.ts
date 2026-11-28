import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findConflicts, workspaceIdFor } from '../../src/core/conflicts.ts';
import type { Session, Workspace } from '../../src/core/model.ts';

const sess = (id: string, workspaceId: string, over: Partial<Session> = {}): Session => ({
  id, agentKind: 'claude-code', agentVersion: null, mode: 'interactive', cwd: workspaceId, workspaceId, name: null,
  entrypoint: null, pid: null, status: 'working', statusSource: 'hook', waitingReason: null, startedAt: 1,
  lastActivityAt: 1, endedAt: null, model: null, ...over });
const ws = (id: string, p: string, repoRoot: string | null): Workspace => ({ id, path: p, repoRoot, remoteUrl: null,
  isWorktree: false, branch: null, dirty: null, ahead: null, behind: null, lastCheckedAt: 1 });

test('two sessions same worktree → high', () => {
  const w = [ws('w1', '/r', '/r')];
  const c = findConflicts([sess('a', 'w1'), sess('b', 'w1')], w);
  assert.equal(c.length, 1);
  assert.equal(c[0]!.level, 'high');
  assert.deepEqual(c[0]!.sessionIds.sort(), ['a', 'b']);
});

test('two worktrees same repo → info', () => {
  const w = [ws('w1', '/r', '/r'), ws('w2', '/r-wt', '/r')];
  const c = findConflicts([sess('a', 'w1'), sess('b', 'w2')], w);
  assert.equal(c.length, 1);
  assert.equal(c[0]!.level, 'info');
  assert.deepEqual(c[0]!.workspaceIds.sort(), ['w1', 'w2']);
});

test('two cwds in the same worktree path → high', () => {
  const w = [ws('w1', '/r', '/r'), ws('w1sub', '/r', '/r')];
  const c = findConflicts([sess('a', 'w1'), sess('b', 'w1sub')], w);
  assert.equal(c[0]!.level, 'high');
});

test('automated sessions ignored', () => {
  const w = [ws('w1', '/r', '/r')];
  assert.deepEqual(findConflicts([sess('a', 'w1'), sess('b', 'w1', { mode: 'automated' })], w), []);
});

test('ended sessions ignored', () => {
  const w = [ws('w1', '/r', '/r')];
  assert.deepEqual(findConflicts([sess('a', 'w1'), sess('b', 'w1', { status: 'ended' })], w), []);
});

test('workspaceIdFor normalizes per platform', () => {
  assert.equal(workspaceIdFor('C:\\Users\\Thư Mục\\Repo\\', 'win32'), 'c:\\users\\thư mục\\repo');
  assert.equal(workspaceIdFor('c:/Users/X/../Y', 'win32'), 'c:\\users\\y');
  assert.equal(workspaceIdFor('/tmp/a/../b', 'linux'), '/tmp/b');
});
