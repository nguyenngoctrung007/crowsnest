import type { SessionStatus } from '../../core/model.ts';
import { snippet } from '../../core/redact.ts';

export type StatusInput =
  | { source: 'hook'; event: string; notificationType?: string; message?: string; toolName?: string; toolUseId?: string; at: number }
  // waitingFor: registry reason when status is "waiting"; updatedAt: registry statusUpdatedAt (stale-vs-hook check).
  | { source: 'registry'; status: string | null; alive: boolean; at: number; waitingFor?: string | null; updatedAt?: number | null }
  // activityAt: timestamp of the newest user/assistant line just read (R16a: activity after waiting began clears it).
  | { source: 'transcript'; pendingToolUseIds: number; lastActivityAt: number; at: number; activityAt?: number };
// waitingSince: input `at` of the transition into waiting_for_user; waitingOrigin: who put it there.
// waitingTool: the tool a hook-sourced wait is about, when known. When it came from the payload (tool_use_id/tool_name),
// only its PostToolUse ends the wait, not a sibling's; when it was parsed from the notification text ('message': display
// names differ from tool names, e.g. Edit shown as "Update"), any PostToolUse ends it.
// All three are present only while waiting (waitingSince and waitingTool only when known).
export interface WaitingTool { id?: string; name?: string; from: 'payload' | 'message' }
export interface StatusState { status: SessionStatus; source: 'hook' | 'inferred'; waitingReason: string | null; lastHookAt: number | null;
  waitingSince?: number; waitingOrigin?: 'hook' | 'registry'; waitingTool?: WaitingTool }

const HOOK_WINS_MS = 5 * 60 * 1000;
const TOOL_REF_MAX = 200; // longer tool ids/names from a payload are not kept (state is persisted)
// Registry waitingFor value that means a UI dialog (settings, menus), not the agent waiting on the user.
const DIALOG_OPEN = 'dialog open';

// The tool named by a hook payload: tool_use_id / tool_name, else "... permission to use <Tool>" in a notification.
function hookTool(i: Extract<StatusInput, { source: 'hook' }>): WaitingTool | undefined {
  const id = i.toolUseId !== undefined && i.toolUseId.length <= TOOL_REF_MAX ? i.toolUseId : undefined;
  const n = i.toolName !== undefined && i.toolName.length <= TOOL_REF_MAX ? i.toolName : undefined;
  if (id !== undefined || n !== undefined) {
    return { ...(id !== undefined ? { id } : {}), ...(n !== undefined ? { name: n } : {}), from: 'payload' };
  }
  const shown = i.event === 'Notification' ? /permission to use ([\w.:-]+)/i.exec(i.message ?? '')?.[1] : undefined;
  return shown !== undefined && shown.length <= TOOL_REF_MAX ? { name: shown, from: 'message' } : undefined;
}

// Whether a PostToolUse for `done` ends a wait on `waiting`. Unknown on either side: yes (cannot tell siblings apart).
function sameTool(waiting: WaitingTool | undefined, done: WaitingTool | undefined): boolean {
  if (!waiting || !done || waiting.from !== 'payload') return true;
  if (waiting.id !== undefined && done.id !== undefined) return waiting.id === done.id;
  if (waiting.name !== undefined && done.name !== undefined) return waiting.name === done.name;
  return true;
}

function hookStatus(i: Extract<StatusInput, { source: 'hook' }>): { status: SessionStatus; reason: string | null } | null {
  switch (i.event) {
    case 'Notification': {
      const t = i.notificationType;
      if (t === 'permission_prompt' || t === 'elicitation_dialog') return { status: 'waiting_for_user', reason: snippet(i.message) };
      if (t === 'idle_prompt') return { status: 'idle', reason: null };
      if (t) return null;
      if (i.message && /permission/i.test(i.message)) return { status: 'waiting_for_user', reason: snippet(i.message) };
      if (i.message && /waiting for your input/i.test(i.message)) return { status: 'idle', reason: null };
      return null;
    }
    case 'PreToolUse':
      if (i.toolName === 'AskUserQuestion') return { status: 'waiting_for_user', reason: 'question' };
      return { status: 'working', reason: null };
    case 'PostToolUse':
    case 'UserPromptSubmit':
      return { status: 'working', reason: null };
    case 'Stop':
    case 'SessionStart':
      return { status: 'idle', reason: null };
    case 'SessionEnd':
      return { status: 'ended', reason: null };
    default:
      return null;
  }
}

export function nextStatus(prev: StatusState, input: StatusInput): StatusState {
  const next = transition(prev, input);
  if (next === prev) return prev;
  const { waitingSince: _s, waitingOrigin: _o, waitingTool: tool, ...rest } = next;
  if (next.status !== 'waiting_for_user') return rest;
  const origin = next.waitingOrigin ?? (input.source === 'hook' ? 'hook' : 'registry');
  const since = prev.status === 'waiting_for_user' ? prev.waitingSince : input.at;
  return { ...rest, ...(since !== undefined ? { waitingSince: since } : {}), waitingOrigin: origin,
    ...(origin === 'hook' && tool !== undefined ? { waitingTool: tool } : {}) };
}

function transition(prev: StatusState, input: StatusInput): StatusState {
  const hookRecent = (at: number) => prev.lastHookAt !== null && at - prev.lastHookAt < HOOK_WINS_MS;
  const waiting = prev.status === 'waiting_for_user';
  switch (input.source) {
    case 'hook': {
      const h = hookStatus(input);
      if (!h) return prev;
      // ended is terminal except for a new turn or session start.
      if (prev.status === 'ended' && input.event !== 'SessionStart' && input.event !== 'UserPromptSubmit') return prev;
      // A sibling tool finishing (parallel tool calls) does not end a wait on another tool's permission prompt. The state
      // stays exactly as it was (lastHookAt too), so a registry busy written before this hook can still clear the wait.
      if (input.event === 'PostToolUse' && waiting && prev.waitingOrigin === 'hook' && !sameTool(prev.waitingTool, hookTool(input))) {
        return prev;
      }
      const tool = h.status === 'waiting_for_user' ? hookTool(input) : undefined;
      return { status: h.status, source: 'hook', waitingReason: h.reason, lastHookAt: input.at,
        ...(h.status === 'waiting_for_user' ? { waitingOrigin: 'hook' as const } : {}),
        ...(tool !== undefined ? { waitingTool: tool } : {}) };
    }
    case 'registry': {
      if (prev.status === 'ended') return prev;
      if (!input.alive) return { ...prev, status: 'ended', source: 'inferred', waitingReason: null };
      const fromRegistry = waiting && prev.waitingOrigin === 'registry';
      if (input.status === 'waiting') {
        if (input.waitingFor === DIALOG_OPEN) {
          return fromRegistry ? { ...prev, status: 'idle', source: 'inferred', waitingReason: null } : prev;
        }
        // A registry write older than the latest hook is stale.
        if (prev.lastHookAt !== null && input.updatedAt != null && input.updatedAt <= prev.lastHookAt) return prev;
        if (waiting && prev.waitingOrigin === 'hook' && hookRecent(input.at)) return prev;
        const reason = snippet(input.waitingFor) ?? 'waiting';
        if (fromRegistry && prev.waitingReason === reason) return prev;
        return { ...prev, status: 'waiting_for_user', source: 'inferred', waitingReason: reason, waitingOrigin: 'registry' };
      }
      if (input.status !== 'busy' && input.status !== 'idle') return prev;
      // R18c: registry busy/idle always clears registry-sourced waiting.
      // A busy/idle write newer than the latest hook is fresher than the hook state and wins (permission approved and a
      // long tool now runs; Esc interrupt, which fires no Stop hook). Same staleness test as registry waiting.
      const newerThanHook = prev.lastHookAt !== null && input.updatedAt != null && input.updatedAt > prev.lastHookAt;
      if (!fromRegistry && !newerThanHook) {
        if (hookRecent(input.at)) return prev;
        // busy is consistent with hook-sourced waiting mid-turn: never flap it back to working.
        if (input.status === 'busy' && waiting) return prev;
      }
      if (input.status === 'busy') return { ...prev, status: 'working', source: 'inferred', waitingReason: null };
      return { ...prev, status: 'idle', source: 'inferred', waitingReason: null };
    }
    case 'transcript': {
      if (prev.status === 'ended' || !waiting) return prev;
      // Registry-sourced waiting is only cleared by registry or hook inputs; otherwise the next registry read re-asserts it.
      if (prev.waitingOrigin === 'registry') return prev;
      // R16a: user/assistant activity newer than the start of waiting means the wait is over.
      if (input.activityAt !== undefined && prev.waitingSince !== undefined && input.activityAt > prev.waitingSince) {
        return { ...prev, status: 'working', source: 'inferred', waitingReason: null };
      }
      if (hookRecent(input.at)) return prev;
      if (input.pendingToolUseIds === 0) return { ...prev, status: 'working', source: 'inferred', waitingReason: null };
      return prev;
    }
  }
}
