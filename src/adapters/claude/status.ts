import type { SessionStatus } from '../../core/model.ts';
import { snippet } from '../../core/redact.ts';

export type StatusInput =
  | { source: 'hook'; event: string; notificationType?: string; message?: string; toolName?: string; at: number }
  | { source: 'registry'; status: string | null; alive: boolean; at: number }
  // activityAt: timestamp of the newest user/assistant line just read (R16a: activity after waiting began clears it).
  | { source: 'transcript'; pendingToolUseIds: number; lastActivityAt: number; at: number; activityAt?: number };
// waitingSince: input `at` of the transition into waiting_for_user; present only while waiting (and known).
export interface StatusState { status: SessionStatus; source: 'hook' | 'inferred'; waitingReason: string | null; lastHookAt: number | null;
  waitingSince?: number }

const HOOK_WINS_MS = 5 * 60 * 1000;
const PERMISSION_STALL_MS = 8000;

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
  if (next.status !== 'waiting_for_user') {
    if ('waitingSince' in next) { const { waitingSince: _, ...rest } = next; return rest; }
    return next;
  }
  const since = prev.status === 'waiting_for_user' ? prev.waitingSince : input.at;
  if (since === undefined) { const { waitingSince: _, ...rest } = next; return rest; }
  return { ...next, waitingSince: since };
}

function transition(prev: StatusState, input: StatusInput): StatusState {
  const hookRecent = (at: number) => prev.lastHookAt !== null && at - prev.lastHookAt < HOOK_WINS_MS;
  switch (input.source) {
    case 'hook': {
      const h = hookStatus(input);
      if (!h) return prev;
      // ended is terminal except for a new turn or session start.
      if (prev.status === 'ended' && input.event !== 'SessionStart' && input.event !== 'UserPromptSubmit') return prev;
      return { status: h.status, source: 'hook', waitingReason: h.reason, lastHookAt: input.at };
    }
    case 'registry': {
      if (prev.status === 'ended') return prev;
      if (!input.alive) return { ...prev, status: 'ended', source: 'inferred', waitingReason: null };
      if (hookRecent(input.at)) return prev;
      // busy is consistent with waiting mid-turn: never flap waiting back to working.
      if (input.status === 'busy' && prev.status === 'waiting_for_user') return prev;
      if (input.status === 'busy') return { ...prev, status: 'working', source: 'inferred', waitingReason: null };
      if (input.status === 'idle') return { ...prev, status: 'idle', source: 'inferred', waitingReason: null };
      return prev;
    }
    case 'transcript': {
      if (prev.status === 'ended') return prev;
      if (prev.status === 'waiting_for_user' && input.activityAt !== undefined && prev.waitingSince !== undefined
        && input.activityAt > prev.waitingSince) {
        return { ...prev, status: 'working', source: 'inferred', waitingReason: null };
      }
      if (hookRecent(input.at)) return prev;
      if (prev.status === 'waiting_for_user' && input.pendingToolUseIds === 0) {
        return { ...prev, status: 'working', source: 'inferred', waitingReason: null };
      }
      if (prev.status === 'working' && input.pendingToolUseIds > 0 && input.at - input.lastActivityAt > PERMISSION_STALL_MS) {
        return { ...prev, status: 'waiting_for_user', source: 'inferred', waitingReason: 'possibly awaiting permission' };
      }
      return prev;
    }
  }
}
