import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dataDir } from '../../src/core/paths.ts';
import type { CollectorRecord, CollectorSink } from '../../src/core/ports.ts';
import type { Job, Session, TimelineEvent, Usage, Workspace } from '../../src/core/model.ts';

test('dataDir honours CROWSNEST_DATA_DIR', () => {
  const override = 'D:\\Dữ liệu\\crow nest';
  assert.equal(dataDir({ CROWSNEST_DATA_DIR: override, LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\Users\\u'), override);
  assert.equal(dataDir({ CROWSNEST_DATA_DIR: '/tmp/cn' }, 'linux', '/home/u'), '/tmp/cn');
});

test('dataDir on win32 uses LOCALAPPDATA\\crowsnest', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\Trung Nguyễn\\AppData\\Local' };
  assert.equal(dataDir(env, 'win32', 'C:\\Users\\Trung Nguyễn'), 'C:\\Users\\Trung Nguyễn\\AppData\\Local\\crowsnest');
});

test('dataDir on linux uses XDG_DATA_HOME then ~/.local/share', () => {
  assert.equal(dataDir({ XDG_DATA_HOME: '/srv/xdg data' }, 'linux', '/home/u'), '/srv/xdg data/crowsnest');
  assert.equal(dataDir({}, 'linux', '/home/u'), '/home/u/.local/share/crowsnest');
});

test('CollectorRecord literals cover every kind (compile-time shape check)', () => {
  const session: Session = {
    id: 'sess-1', agentKind: 'claude-code', agentVersion: null, mode: 'interactive',
    cwd: null, workspaceId: null, name: null, entrypoint: null, pid: null,
    status: 'working', statusSource: 'hook', waitingReason: null,
    startedAt: null, lastActivityAt: null, endedAt: null, model: null,
  };
  const job: Job = {
    id: 'job-1', sessionId: 'sess-1', kind: 'subagent', description: null, status: 'running',
    exitCode: null, startedAt: null, endedAt: null, outputRef: null,
  };
  const workspace: Workspace = {
    id: 'C:\\repo', path: 'C:\\repo', repoRoot: null, remoteUrl: null, isWorktree: false,
    branch: null, dirty: null, ahead: null, behind: null, lastCheckedAt: null,
  };
  const usage: Usage = {
    messageId: 'msg-1', sessionId: 'sess-1', jobId: null, model: null, timestamp: 0,
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0,
  };
  const event: TimelineEvent = {
    id: 'ev-1', sessionId: 'sess-1', jobId: null, timestamp: 0, type: 'tool_call',
    toolName: null, durationMs: null, snippet: null, detailRef: null,
  };
  const records: CollectorRecord[] = [
    { kind: 'session', value: session },
    { kind: 'job', value: job },
    { kind: 'workspace', value: workspace },
    { kind: 'usage', value: usage },
    { kind: 'event', value: event },
  ];
  const received: CollectorRecord[] = [];
  const sink: CollectorSink = { push: (batch) => { received.push(...batch); } };
  sink.push(records);
  assert.deepEqual(received.map((r) => r.kind), ['session', 'job', 'workspace', 'usage', 'event']);
});

test('dataDir treats empty/unset LOCALAPPDATA as unset on win32', () => {
  const want = 'C:\\Users\\u\\AppData\\Local\\crowsnest';
  assert.equal(dataDir({ LOCALAPPDATA: '' }, 'win32', 'C:\\Users\\u'), want);
  assert.equal(dataDir({}, 'win32', 'C:\\Users\\u'), want);
});

test('dataDir ignores a relative or empty XDG_DATA_HOME', () => {
  assert.equal(dataDir({ XDG_DATA_HOME: 'rel/xdg' }, 'linux', '/home/u'), '/home/u/.local/share/crowsnest');
  assert.equal(dataDir({ XDG_DATA_HOME: '' }, 'linux', '/home/u'), '/home/u/.local/share/crowsnest');
});
