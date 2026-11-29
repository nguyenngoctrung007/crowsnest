import { randomBytes } from 'node:crypto';
import { snippet } from '../core/redact.ts';

// Away mode: while it is on, the control hook's requests are held here until the user decides from the dashboard.
// Everything lives in memory only. The full tool input is kept so the user sees exactly what they approve; it is
// never logged or stored; a tool input over MAX_INPUT_BYTES is not kept or pushed at all (the card then sends the
// user to the terminal). Only interactive sessions are held: a headless/SDK run has nobody to wait for. Any doubt
// (away off, unknown or automated session, bad payload, timeout, disconnect, shutdown) resolves to null, which the
// hook turns into "no output", so Claude Code carries on as if Crow's Nest were not there.

export type PendingKind = 'permission' | 'question' | 'turn_end';
export interface QuestionView { question: string; header: string | null; multiSelect: boolean;
  options: Array<{ label: string; description: string | null }> }
export interface PendingView {
  id: string;
  sessionId: string; kind: PendingKind; createdAt: number; expiresAt: number;
  toolName: string | null;
  toolInput: unknown | null;
  inputTruncated: boolean; // the tool input was too large to show; toolInput is null and it cannot be approved here
  questions: QuestionView[] | null;
  lastMessage: string | null;
}
export interface ControlState { away: { on: boolean; until: number | null }; pending: PendingView[] }
export type Resolution =
  | { action: 'allow' } | { action: 'deny'; text?: string } | { action: 'terminal' }
  | { action: 'answer'; text: string } | { action: 'reply'; text: string } | { action: 'done' };

const HOUR_MS = 3_600_000;
const DEFAULT_HOURS = 8;
const DEFAULT_MAX_HOLD_MS = 540_000;
const MAX_PENDING = 32;
const MAX_TEXT = 4000;
const MAX_ID = 128;
const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 20;
const MAX_LABEL = 4000;
const LAST_MESSAGE_CHARS = 300;
const MAX_INPUT_BYTES = 32 * 1024; // JSON of one tool input pushed to the dashboard
const ID_RE = /^[0-9a-f]{16}$/;
export const DEFAULT_DENY_MESSAGE = "The user denied this in Crow's Nest.";
const ANSWER_PREFIX = "The user answered in Crow's Nest instead of the terminal. Their answer: ";

const ACTIONS: Record<PendingKind, readonly string[]> = {
  permission: ['allow', 'deny', 'terminal'],
  question: ['answer', 'terminal'],
  turn_end: ['reply', 'done'],
};

interface Entry { view: PendingView; finish: (out: unknown | null) => void }

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
const optStr = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);

// AskUserQuestion's tool_input.questions, or null when anything is off (the terminal then asks as usual).
function parseQuestions(input: unknown): QuestionView[] | null {
  if (!isRec(input) || !Array.isArray(input.questions)) return null;
  const qs = input.questions;
  if (qs.length === 0 || qs.length > MAX_QUESTIONS) return null;
  const out: QuestionView[] = [];
  for (const q of qs) {
    if (!isRec(q)) return null;
    const question = str(q.question, MAX_LABEL);
    if (question === null || !Array.isArray(q.options) || q.options.length > MAX_OPTIONS) return null;
    const options: QuestionView['options'] = [];
    for (const o of q.options) {
      if (!isRec(o)) return null;
      const label = str(o.label, MAX_LABEL);
      if (label === null) return null;
      options.push({ label, description: optStr(o.description, MAX_LABEL) || null });
    }
    out.push({ question, header: optStr(q.header, MAX_LABEL) || null, multiSelect: q.multiSelect === true, options });
  }
  return out;
}

type Parsed = Pick<PendingView, 'sessionId' | 'kind' | 'toolName' | 'toolInput' | 'inputTruncated' | 'questions' | 'lastMessage'>;

const inputTooLarge = (input: unknown): boolean => {
  try { return Buffer.byteLength(JSON.stringify(input) ?? '', 'utf8') > MAX_INPUT_BYTES; } catch { return true; }
};

function parsePayload(payload: unknown): Parsed | null {
  if (!isRec(payload)) return null;
  const sessionId = str(payload.session_id, MAX_ID);
  if (sessionId === null) return null;
  const base = { sessionId, toolName: null, toolInput: null, inputTruncated: false, questions: null, lastMessage: null };
  switch (payload.hook_event_name) {
    case 'PermissionRequest': {
      const toolName = str(payload.tool_name, MAX_ID);
      if (toolName === null) return null;
      const input = payload.tool_input ?? null;
      return inputTooLarge(input)
        ? { ...base, kind: 'permission', toolName, inputTruncated: true }
        : { ...base, kind: 'permission', toolName, toolInput: input };
    }
    case 'PreToolUse': {
      if (payload.tool_name !== 'AskUserQuestion') return null;
      const questions = parseQuestions(payload.tool_input);
      return questions === null ? null : { ...base, kind: 'question', toolName: 'AskUserQuestion', questions };
    }
    case 'Stop': {
      const m = payload.last_assistant_message;
      return { ...base, kind: 'turn_end', lastMessage: typeof m === 'string' ? snippet(m, LAST_MESSAGE_CHARS) : null };
    }
    default:
      return null;
  }
}

// Trimmed text of 1..MAX_TEXT chars, or null.
function cleanText(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= MAX_TEXT ? t : null;
}

// The JSON Claude Code expects on stdout, null for "no decision", or 'bad' when the resolution is invalid.
function outputFor(kind: PendingKind, r: unknown): unknown | null | 'bad' {
  if (!isRec(r) || typeof r.action !== 'string' || !ACTIONS[kind].includes(r.action)) return 'bad';
  switch (r.action) {
    case 'allow':
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
    case 'deny': {
      let message = DEFAULT_DENY_MESSAGE;
      if (r.text !== undefined) {
        if (typeof r.text !== 'string') return 'bad';
        const t = r.text.trim();
        if (t.length > MAX_TEXT) return 'bad';
        if (t.length > 0) message = t;
      }
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } };
    }
    case 'answer': {
      const t = cleanText(r.text);
      if (t === null) return 'bad';
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: ANSWER_PREFIX + t } };
    }
    case 'reply': {
      const t = cleanText(r.text);
      return t === null ? 'bad' : { decision: 'block', reason: t };
    }
    default: // terminal, done
      return null;
  }
}

const copyView = (v: PendingView): PendingView => structuredClone(v);

export class ControlHub {
  readonly #now: () => number;
  readonly #maxHoldMs: number;
  readonly #listeners = new Set<(s: ControlState) => void>();
  readonly #onPending: ((p: PendingView) => void) | undefined;
  readonly #isInteractive: (sessionId: string) => boolean;
  readonly #pending = new Map<string, Entry>();
  #awayUntil: number | null = null;
  #awayTimer: NodeJS.Timeout | null = null;
  #closed = false;
  #muted = false;

  constructor(o: { now?: () => number; maxHoldMs?: number; onChange?: (s: ControlState) => void;
    onPending?: (p: PendingView) => void;
    // Whether a session is an interactive one (someone at a terminal). Unknown -> false: not held. Default: none are.
    isInteractive?: (sessionId: string) => boolean } = {}) {
    this.#now = o.now ?? (() => Date.now());
    this.#maxHoldMs = o.maxHoldMs ?? DEFAULT_MAX_HOLD_MS;
    if (o.onChange) this.#listeners.add(o.onChange);
    this.#onPending = o.onPending;
    this.#isInteractive = o.isInteractive ?? (() => false);
  }

  // Extra change listener (the server uses it to push SSE). Returns the unsubscribe function.
  subscribe(fn: (s: ControlState) => void): () => void {
    this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  }

  state(): ControlState {
    this.#checkExpiry();
    return this.#snapshot();
  }

  setAway(on: boolean, hours: number = DEFAULT_HOURS): ControlState {
    if (on) {
      if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new RangeError('hours must be an integer 1..24');
      if (this.#closed) return this.#snapshot();
      this.#clearAwayTimer();
      const until = this.#now() + hours * HOUR_MS;
      this.#awayUntil = until;
      this.#awayTimer = setTimeout(() => { this.#awayTimer = null; this.#checkExpiry(true); }, until - this.#now());
      this.#awayTimer.unref?.();
      this.#emit();
    } else {
      this.#awayOff();
    }
    return this.#snapshot();
  }

  hold(payload: unknown, signal: AbortSignal): Promise<unknown | null> {
    this.#checkExpiry();
    if (this.#closed || this.#awayUntil === null || signal.aborted || this.#pending.size >= MAX_PENDING) {
      return Promise.resolve(null);
    }
    const parsed = parsePayload(payload);
    if (parsed === null || !this.#interactive(parsed.sessionId)) return Promise.resolve(null);
    const id = this.#newId();
    const createdAt = this.#now();
    const view: PendingView = { id, ...parsed, createdAt, expiresAt: Math.min(createdAt + this.#maxHoldMs, this.#awayUntil) };
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(null), this.#maxHoldMs);
      timer.unref?.();
      const onAbort = (): void => finish(null);
      const finish = (out: unknown | null): void => {
        if (this.#pending.get(id) !== entry) return;
        this.#pending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(out);
        this.#emit();
      };
      const entry: Entry = { view, finish };
      this.#pending.set(id, entry);
      signal.addEventListener('abort', onAbort, { once: true });
      this.#emit();
      if (this.#onPending) {
        try { this.#onPending(copyView(view)); } catch { /* a listener's failure never affects the hold */ }
      }
    });
  }

  resolve(id: string, r: Resolution): 'ok' | 'not_found' | 'bad_action' {
    this.#checkExpiry();
    const entry = typeof id === 'string' && ID_RE.test(id) ? this.#pending.get(id) : undefined;
    if (!entry) return 'not_found';
    const out = outputFor(entry.view.kind, r);
    if (out === 'bad') return 'bad_action';
    entry.finish(out);
    return 'ok';
  }

  close(): void {
    this.#closed = true;
    this.#awayOff();
    this.#listeners.clear();
  }

  #interactive(sessionId: string): boolean {
    try { return this.#isInteractive(sessionId) === true; } catch { return false; }
  }

  #newId(): string {
    for (;;) {
      const id = randomBytes(8).toString('hex');
      if (!this.#pending.has(id)) return id;
    }
  }

  // Away ends on its own once the clock passes `until` (timer, or lazily on any call with an injected clock).
  #checkExpiry(force = false): void {
    if (this.#awayUntil !== null && (force || this.#now() >= this.#awayUntil)) this.#awayOff();
  }

  #awayOff(): void {
    const changed = this.#awayUntil !== null || this.#pending.size > 0;
    this.#clearAwayTimer();
    this.#awayUntil = null;
    // One change event for the whole release; collect first so the map is not mutated while iterating.
    this.#muted = true;
    try { for (const e of [...this.#pending.values()]) e.finish(null); } finally { this.#muted = false; }
    if (changed) this.#emit();
  }

  #clearAwayTimer(): void {
    if (this.#awayTimer !== null) { clearTimeout(this.#awayTimer); this.#awayTimer = null; }
  }

  #snapshot(): ControlState {
    return {
      away: { on: this.#awayUntil !== null, until: this.#awayUntil },
      pending: [...this.#pending.values()].map((e) => copyView(e.view)),
    };
  }

  #emit(): void {
    if (this.#muted || this.#listeners.size === 0) return;
    const s = this.#snapshot();
    for (const fn of this.#listeners) {
      try { fn(s); } catch { /* listeners never break the hub */ }
    }
  }
}
