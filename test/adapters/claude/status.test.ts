import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextStatus, type StatusState, type StatusInput } from '../../../src/adapters/claude/status.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../../fixtures/hooks/${n}.json`, import.meta.url), 'utf8'));
const hook = (n: string, at = 1000): StatusInput => {
  const p = fx(n);
  return { source: 'hook', event: p.hook_event_name, notificationType: p.notification_type, message: p.message, toolName: p.tool_name, at };
};
const base = (o: Partial<StatusState> = {}): StatusState => ({ status: 'idle', source: 'inferred', waitingReason: null, lastHookAt: null, ...o });
const MIN = 60_000;

test('permission notification -> waiting', () => {
  const s = nextStatus(base(), hook('notification-permission'));
  assert.equal(s.status, 'waiting_for_user');
  assert.match(s.waitingReason!, /permission/);
  assert.equal(s.source, 'hook');
  assert.equal(s.lastHookAt, 1000);
});
test('elicitation notification -> waiting', () => {
  assert.equal(nextStatus(base(), hook('notification-elicitation')).status, 'waiting_for_user');
});
test('idle notification stays idle', () => {
  assert.equal(nextStatus(base(), hook('notification-idle')).status, 'idle');
  const s = nextStatus(base({ status: 'waiting_for_user', waitingReason: 'x' }), hook('notification-idle'));
  assert.equal(s.status, 'idle');
  assert.equal(s.waitingReason, null);
});
test('other notification types do not change state', () => {
  const p = base({ status: 'working' });
  assert.equal(nextStatus(p, hook('notification-auth')), p);
});
test('message fallback only when notification_type absent', () => {
  const at = 5;
  assert.equal(nextStatus(base(), { source: 'hook', event: 'Notification', message: 'needs permission', at }).status, 'waiting_for_user');
  assert.equal(nextStatus(base({ status: 'working' }), { source: 'hook', event: 'Notification', message: 'Claude is waiting for your input', at }).status, 'idle');
  const p = base({ status: 'working' });
  assert.equal(nextStatus(p, { source: 'hook', event: 'Notification', notificationType: 'auth_success', message: 'permission', at }), p);
});
test('AskUserQuestion -> waiting', () => {
  const s = nextStatus(base({ status: 'working' }), hook('pretooluse-ask'));
  assert.equal(s.status, 'waiting_for_user');
  assert.equal(s.waitingReason, 'question');
});
test('PreToolUse -> working', () => {
  assert.equal(nextStatus(base(), hook('pretooluse-bash')).status, 'working');
});
test('Stop -> idle, SessionEnd -> ended, SessionStart -> idle', () => {
  const w = base({ status: 'working' });
  assert.equal(nextStatus(w, hook('stop')).status, 'idle');
  assert.equal(nextStatus(w, { source: 'hook', event: 'SessionEnd', at: 1 }).status, 'ended');
  assert.equal(nextStatus(w, { source: 'hook', event: 'SessionStart', at: 1 }).status, 'idle');
  assert.equal(nextStatus(w, { source: 'hook', event: 'UserPromptSubmit', at: 1 }).status, 'working');
});
test('hook wins over registry within 5 min, loses after', () => {
  const h = nextStatus(base(), hook('stop', 1000));
  const within = nextStatus(h, { source: 'registry', status: 'busy', alive: true, at: 1000 + 4 * MIN });
  assert.equal(within.status, 'idle');
  const after = nextStatus(h, { source: 'registry', status: 'busy', alive: true, at: 1000 + 5 * MIN });
  assert.equal(after.status, 'working');
  assert.equal(after.source, 'inferred');
});
test('registry dead pid beats hook', () => {
  const h = nextStatus(base(), hook('pretooluse-bash', 1000));
  assert.equal(nextStatus(h, { source: 'registry', status: 'busy', alive: false, at: 1001 }).status, 'ended');
});
test('registry unknown status keeps previous', () => {
  const p = base({ status: 'working' });
  assert.equal(nextStatus(p, { source: 'registry', status: 'mystery', alive: true, at: 1 }), p);
  assert.equal(nextStatus(p, { source: 'registry', status: null, alive: true, at: 1 }), p);
});
test('registry idle sets idle (inferred)', () => {
  const s = nextStatus(base({ status: 'working' }), { source: 'registry', status: 'idle', alive: true, at: 1 });
  assert.deepEqual([s.status, s.source], ['idle', 'inferred']);
});
test('R18d: a long pending tool use is never inferred as waiting (stall heuristic removed)', () => {
  const p = base({ status: 'working' });
  assert.equal(nextStatus(p, { source: 'transcript', pendingToolUseIds: 1, lastActivityAt: 1000, at: 9001 }), p);
  assert.equal(nextStatus(p, { source: 'transcript', pendingToolUseIds: 3, lastActivityAt: 1000, at: 10 * MIN }), p);
  assert.equal(nextStatus(p, { source: 'transcript', pendingToolUseIds: 0, lastActivityAt: 1000, at: 99999 }), p);
});

test('ended is terminal for registry and transcript inputs', () => {
  const ended = nextStatus(base({ status: 'working' }), { source: 'hook', event: 'SessionEnd', at: 1000 });
  assert.equal(ended.status, 'ended');
  assert.equal(nextStatus(ended, { source: 'registry', status: 'busy', alive: true, at: 1000 + 10 * MIN }), ended);
  assert.equal(nextStatus(ended, { source: 'transcript', pendingToolUseIds: 0, lastActivityAt: 0, at: 1000 + 10 * MIN }), ended);
  const dead = nextStatus(base({ status: 'working' }), { source: 'registry', status: 'busy', alive: false, at: 1 });
  assert.equal(dead.status, 'ended');
  assert.equal(nextStatus(dead, { source: 'registry', status: 'busy', alive: true, at: 2 }), dead);
});
test('only SessionStart/UserPromptSubmit hooks revive ended', () => {
  const ended = base({ status: 'ended', lastHookAt: 1000 });
  assert.equal(nextStatus(ended, { source: 'hook', event: 'SessionStart', at: 2000 }).status, 'idle');
  assert.equal(nextStatus(ended, { source: 'hook', event: 'UserPromptSubmit', at: 2000 }).status, 'working');
  assert.equal(nextStatus(ended, { source: 'hook', event: 'PostToolUse', at: 2000 }), ended);
});
test('registry busy does not override waiting (no flapping)', () => {
  const hw = nextStatus(base(), hook('notification-permission', 1000));
  assert.equal(nextStatus(hw, { source: 'registry', status: 'busy', alive: true, at: 1000 + 6 * MIN }), hw);
  const iw = base({ status: 'waiting_for_user', waitingReason: 'possibly awaiting permission' });
  assert.equal(nextStatus(iw, { source: 'registry', status: 'busy', alive: true, at: 5 }), iw);
});
test('waiting clears via registry idle, dead pid, transcript pending 0, or hooks', () => {
  const iw = base({ status: 'waiting_for_user', waitingReason: 'x' });
  const idle = nextStatus(iw, { source: 'registry', status: 'idle', alive: true, at: 5 });
  assert.deepEqual([idle.status, idle.waitingReason], ['idle', null]);
  assert.equal(nextStatus(iw, { source: 'registry', status: 'busy', alive: false, at: 5 }).status, 'ended');
  const t = nextStatus(iw, { source: 'transcript', pendingToolUseIds: 0, lastActivityAt: 1, at: 2 });
  assert.deepEqual([t.status, t.source, t.waitingReason], ['working', 'inferred', null]);
  assert.equal(nextStatus(iw, hook('pretooluse-bash')).status, 'working');
  assert.equal(nextStatus(iw, hook('stop')).status, 'idle');
});

test('entering waiting records waitingSince; leaving clears it', () => {
  const w = nextStatus(base({ status: 'working' }), hook('notification-permission', 5000));
  assert.equal(w.waitingSince, 5000);
  const still = nextStatus(w, hook('notification-elicitation', 6000));
  assert.equal(still.waitingSince, 5000);
  const inferred = nextStatus(base({ status: 'working' }), { source: 'registry', status: 'waiting', alive: true, at: 9001, waitingFor: 'input needed' });
  assert.equal(inferred.waitingSince, 9001);
  assert.equal('waitingSince' in nextStatus(w, hook('stop', 7000)), false);
});
test('R16a: new activity after waiting started clears waiting, even when a hook is recent', () => {
  const w = nextStatus(base({ status: 'working' }), hook('notification-permission', 5000));
  const t = (activityAt?: number): StatusInput => ({ source: 'transcript', pendingToolUseIds: 1, lastActivityAt: 4000, at: 6000, activityAt });
  assert.equal(nextStatus(w, t(4999)), w);
  assert.equal(nextStatus(w, t(5000)), w);
  assert.equal(nextStatus(w, t()), w);
  const cleared = nextStatus(w, t(5001));
  assert.deepEqual([cleared.status, cleared.source, cleared.waitingReason], ['working', 'inferred', null]);
  assert.equal('waitingSince' in cleared, false);
  // waiting without a known start (e.g. restored state) is not cleared by activity alone
  const unknownStart = base({ status: 'waiting_for_user', waitingReason: 'x', lastHookAt: 5000 });
  assert.equal(nextStatus(unknownStart, t(99999)), unknownStart);
  const ended = base({ status: 'ended' });
  assert.equal(nextStatus(ended, t(99999)), ended);
});

const reg = (status: string | null, at: number, o: { waitingFor?: string | null; updatedAt?: number | null; alive?: boolean } = {}): StatusInput =>
  ({ source: 'registry', status, alive: o.alive ?? true, at, waitingFor: o.waitingFor ?? null, updatedAt: o.updatedAt ?? null });

test('R18b: registry waiting -> waiting_for_user with waitingFor as reason (origin registry)', () => {
  const s = nextStatus(base({ status: 'working' }), reg('waiting', 1000, { waitingFor: 'permission prompt' }));
  assert.deepEqual([s.status, s.source, s.waitingReason, s.waitingOrigin, s.waitingSince],
    ['waiting_for_user', 'inferred', 'permission prompt', 'registry', 1000]);
  const noReason = nextStatus(base({ status: 'working' }), reg('waiting', 1000));
  assert.deepEqual([noReason.status, noReason.waitingReason], ['waiting_for_user', 'waiting']);
  const changed = nextStatus(s, reg('waiting', 2000, { waitingFor: 'input needed' }));
  assert.deepEqual([changed.waitingReason, changed.waitingSince], ['input needed', 1000]);
  assert.equal(nextStatus(changed, reg('waiting', 3000, { waitingFor: 'input needed' })), changed);
});
test('R18b: registry "dialog open" is not waiting', () => {
  const w = base({ status: 'working' });
  assert.equal(nextStatus(w, reg('waiting', 1000, { waitingFor: 'dialog open' })), w);
  const rw = nextStatus(w, reg('waiting', 1000, { waitingFor: 'permission prompt' }));
  const d = nextStatus(rw, reg('waiting', 2000, { waitingFor: 'dialog open' }));
  assert.deepEqual([d.status, d.waitingReason, 'waitingOrigin' in d], ['idle', null, false]);
});
test('R18c: registry busy/idle clears registry-sourced waiting but not hook-sourced waiting within the window', () => {
  const rw = nextStatus(base({ status: 'working' }), reg('waiting', 1000, { waitingFor: 'permission prompt' }));
  assert.equal(nextStatus(rw, reg('busy', 2000)).status, 'working');
  assert.equal(nextStatus(rw, reg('idle', 2000)).status, 'idle');
  // registry-sourced waiting is cleared even if an unrelated hook was recent
  const rwHook = { ...rw, lastHookAt: 1500 };
  assert.equal(nextStatus(rwHook, reg('busy', 2000)).status, 'working');
  const hw = nextStatus(base(), hook('notification-permission', 1000));
  assert.equal(hw.waitingOrigin, 'hook');
  assert.equal(nextStatus(hw, reg('busy', 2000)), hw);
  assert.equal(nextStatus(hw, reg('idle', 2000)), hw);
  assert.equal(nextStatus(hw, reg('idle', 1000 + 6 * MIN)).status, 'idle', 'outside the hook window idle clears');
});
test('R18: registry waiting older than the latest hook is stale and ignored', () => {
  const h = nextStatus(base(), hook('stop', 5000));
  assert.equal(nextStatus(h, reg('waiting', 6000, { waitingFor: 'permission prompt', updatedAt: 4000 })), h);
  assert.equal(nextStatus(h, reg('waiting', 6000, { waitingFor: 'permission prompt', updatedAt: 5500 })).status, 'waiting_for_user');
  assert.equal(nextStatus(h, reg('waiting', 6000, { waitingFor: 'permission prompt' })).status, 'waiting_for_user');
});
test('waiting cleared by transcript activity drops waitingOrigin', () => {
  const rw = nextStatus(base({ status: 'working' }), hook('notification-permission', 1000));
  const t = nextStatus(rw, { source: 'transcript', pendingToolUseIds: 0, lastActivityAt: 1, at: 1000 + 6 * MIN });
  assert.deepEqual([t.status, 'waitingOrigin' in t, 'waitingSince' in t], ['working', false, false]);
});

test('registry-sourced waiting is not cleared by transcript inputs', () => {
  const w = nextStatus(base(), { source: 'registry', status: 'waiting', alive: true, at: 5000, waitingFor: 'approve', updatedAt: 4000 });
  assert.equal(w.waitingOrigin, 'registry');
  const a = nextStatus(w, { source: 'transcript', pendingToolUseIds: 0, lastActivityAt: 9000, at: 9000 });
  assert.equal(a.status, 'waiting_for_user');
  const b = nextStatus(w, { source: 'transcript', pendingToolUseIds: 1, lastActivityAt: 9000, at: 9000, activityAt: 9000 });
  assert.equal(b.status, 'waiting_for_user');
  const again = nextStatus(b, { source: 'registry', status: 'waiting', alive: true, at: 9500, waitingFor: 'approve', updatedAt: 4000 });
  assert.equal(again.waitingSince, 5000);
  // registry non-waiting still clears it
  assert.equal(nextStatus(w, { source: 'registry', status: 'busy', alive: true, at: 9000 }).status, 'working');
});
test('registry waiting re-read with same updatedAt keeps waitingSince', () => {
  const w = nextStatus(base(), { source: 'registry', status: 'waiting', alive: true, at: 5000, waitingFor: 'approve', updatedAt: 4000 });
  const r = nextStatus(w, { source: 'registry', status: 'waiting', alive: true, at: 8000, waitingFor: 'approve', updatedAt: 4000 });
  assert.equal(r.waitingSince, 5000);
  const r2 = nextStatus(w, { source: 'registry', status: 'waiting', alive: true, at: 8000, waitingFor: 'other', updatedAt: 4000 });
  assert.equal(r2.waitingSince, 5000);
});

test('registry busy newer than the permission hook (user approved, long tool running) -> working', () => {
  const hw = nextStatus(base(), hook('notification-permission', 1000));
  const s = nextStatus(hw, reg('busy', 1500, { updatedAt: 1200 }));
  assert.deepEqual([s.status, s.source, s.waitingReason, 'waitingOrigin' in s], ['working', 'inferred', null, false]);
});
test('registry busy older than the permission hook keeps hook waiting', () => {
  const hw = nextStatus(base(), hook('notification-permission', 1000));
  assert.equal(nextStatus(hw, reg('busy', 1500, { updatedAt: 900 })), hw);
  assert.equal(nextStatus(hw, reg('busy', 1500, { updatedAt: 1000 })), hw);
  assert.equal(nextStatus(hw, reg('busy', 1000 + 6 * MIN, { updatedAt: 900 })), hw);
});
test('registry idle newer than a working hook (Esc interrupt, no Stop hook) -> idle at once', () => {
  const w = nextStatus(base(), hook('pretooluse-bash', 1000));
  assert.equal(w.status, 'working');
  const s = nextStatus(w, reg('idle', 1500, { updatedAt: 1200 }));
  assert.deepEqual([s.status, s.source], ['idle', 'inferred']);
  // an older registry idle is still ignored within the hook window
  assert.equal(nextStatus(w, reg('idle', 1500, { updatedAt: 999 })), w);
});

const toolHook = (event: string, at: number, o: { toolName?: string; toolUseId?: string; notificationType?: string; message?: string } = {}): StatusInput =>
  ({ source: 'hook', event, at, ...o });

test('PostToolUse of a parallel sibling tool does not clear a pending permission wait (by tool_use_id)', () => {
  let s = nextStatus(base(), toolHook('PreToolUse', 1000, { toolName: 'Bash', toolUseId: 'toolu_A' }));
  s = nextStatus(s, toolHook('PreToolUse', 1001, { toolName: 'Read', toolUseId: 'toolu_B' }));
  s = nextStatus(s, toolHook('Notification', 1002, { notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash', toolUseId: 'toolu_A' }));
  assert.equal(s.status, 'waiting_for_user');
  const sib = nextStatus(s, toolHook('PostToolUse', 1003, { toolName: 'Read', toolUseId: 'toolu_B' }));
  assert.equal(sib.status, 'waiting_for_user');
  const done = nextStatus(sib, toolHook('PostToolUse', 1004, { toolName: 'Bash', toolUseId: 'toolu_A' }));
  assert.deepEqual([done.status, 'waitingTool' in done], ['working', false]);
});
test('waiting tool from payload tool_name gates PostToolUse by name; message-only waits are not gated', () => {
  const s = nextStatus(base(), hook('notification-permission', 1000)); // "...permission to use Bash", no tool fields
  // R28: a tool parsed from the message text is not trusted for gating (display names differ): any PostToolUse clears
  assert.equal(nextStatus(s, toolHook('PostToolUse', 1001, { toolName: 'Read', toolUseId: 'toolu_B' })).status, 'working');
  const n = nextStatus(base(), toolHook('Notification', 1000, { notificationType: 'permission_prompt', message: 'x', toolName: 'Bash' }));
  assert.equal(nextStatus(n, toolHook('PostToolUse', 1001, { toolName: 'Read' })).status, 'waiting_for_user');
  assert.equal(nextStatus(n, toolHook('PostToolUse', 1001, { toolName: 'Bash' })).status, 'working');
  // AskUserQuestion waits on that tool
  const q = nextStatus(base(), toolHook('PreToolUse', 1000, { toolName: 'AskUserQuestion', toolUseId: 'toolu_Q' }));
  assert.equal(nextStatus(q, toolHook('PostToolUse', 1001, { toolName: 'Bash', toolUseId: 'toolu_X' })).status, 'waiting_for_user');
  assert.equal(nextStatus(q, toolHook('PostToolUse', 1002, { toolName: 'AskUserQuestion', toolUseId: 'toolu_Q' })).status, 'working');
  // unknown waiting tool: any PostToolUse clears (previous behaviour)
  const u = nextStatus(base(), toolHook('Notification', 1000, { notificationType: 'elicitation_dialog', message: 'Pick one' }));
  assert.equal(nextStatus(u, toolHook('PostToolUse', 1001, { toolName: 'Read' })).status, 'working');
  // UserPromptSubmit / Stop still clear regardless of tool
  assert.equal(nextStatus(s, toolHook('UserPromptSubmit', 1001)).status, 'working');
  assert.equal(nextStatus(s, toolHook('Stop', 1001)).status, 'idle');
});

test('R28a: an ignored sibling PostToolUse leaves lastHookAt alone, so an earlier registry busy still clears the wait', () => {
  const w = nextStatus(base(), toolHook('Notification', 1000, { notificationType: 'permission_prompt', message: 'm', toolUseId: 'toolu_X' }));
  const kept = nextStatus(w, toolHook('PostToolUse', 1300, { toolName: 'Read', toolUseId: 'toolu_Y' }));
  assert.equal(kept.status, 'waiting_for_user');
  const s = nextStatus(kept, reg('busy', 1400, { updatedAt: 1100 }));
  assert.equal(s.status, 'working');
});
test('R28b: wait parsed from message text ("permission to use Update"), PostToolUse tool_name Edit clears it', () => {
  const w = nextStatus(base(), toolHook('Notification', 1000, { notificationType: 'permission_prompt', message: 'Claude needs your permission to use Update' }));
  assert.equal(w.status, 'waiting_for_user');
  assert.equal(nextStatus(w, toolHook('PostToolUse', 1001, { toolName: 'Edit', toolUseId: 'toolu_E' })).status, 'working');
});
test('R28c: payload tool_use_id wait, PostToolUse of another id keeps the wait and returns the state unchanged', () => {
  const w = nextStatus(base(), toolHook('Notification', 1000, { notificationType: 'permission_prompt', message: 'm', toolUseId: 'toolu_X' }));
  const kept = nextStatus(w, toolHook('PostToolUse', 1300, { toolName: 'Bash', toolUseId: 'toolu_Y' }));
  assert.equal(kept, w);
  assert.equal(kept.lastHookAt, 1000);
});
