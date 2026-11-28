import type { SessionStatus } from '../../core/model.ts';
import { snippet } from '../../core/redact.ts';

export type StatusInput =
  | { source: 'hook'; event: string; notificationType?: string; message?: string; toolName?: string; at: number }
  // waitingFor: registry reason when status is "waiting"; updatedAt: registry statusUpdatedAt (stale-vs-hook check).
  | { source: 'registry'; status: string | null; alive: boolean; at: number; waitingFor?: string | null; updatedAt?: number | null }
  // activityAt: timestamp of the newest user/assistant line just read (R16a: activity after waiting began clears it).
  | { source: 'transcript'; pendingToolUseIds: number; lastActivityAt: number; at: number; activityAt?: number };
// waitingSince: input `at` of the transition into waiting_for_user; waitingOrigin: who put it there.
// Both are present only while waiting (waitingSince only when known).
export interface StatusState { status: SessionStatus; source: 'hook' | 'inferred'; waitingReason: string | null; lastHookAt: number | null;
  waitingSince?: number; waitingOrigin?: 'hook' | 'registry' }

const HOOK_WINS_MS = 5 * 60 * 1000;
// Registry waitingFor value that means a UI dialog (settings, menus), not the agent waiting on the user.
const DIALOG_OPEN = 'dialog open';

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
  const { waitingSince: _s, waitingOrigin: _o, ...rest } = next;
  if (next.status !== 'waiting_for_user') return rest;
  const origin = next.waitingOrigin ?? (input.source === 'hook' ? 'hook' : 'registry');
  const since = prev.status === 'waiting_for_user' ? prev.waitingSince : input.at;
  return since === undefined ? { ...rest, waitingOrigin: origin } : { ...rest, waitingSince: since, waitingOrigin: origin };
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
      return { status: h.status, source: 'hook', waitingReason: h.reason, lastHookAt: input.at,
        ...(h.status === 'waiting_for_user' ? { waitingOrigin: 'hook' as const } : {}) };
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
      if (!fromRegistry) {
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
