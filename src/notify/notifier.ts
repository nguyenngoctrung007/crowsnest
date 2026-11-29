import type { CollectorRecord } from '../core/ports.ts';
import type { Job, Session } from '../core/model.ts';
import { snippet } from '../core/redact.ts';

export interface Notice { title: string; body: string; sessionId: string | null } // null when several sessions are batched
export interface NotifierOptions {
  send: (n: Notice) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  windowMs?: number;
  maxPerMinute?: number;
}

// A request held by the control hub (away mode), as far as a notice needs it.
export interface ControlNotice {
  id: string; sessionId: string; kind: 'permission' | 'question' | 'turn_end';
  toolName: string | null; toolInput: unknown;
}

interface Pending { kind: 'waiting' | 'job' | 'control'; sessionId: string; job?: Job; control?: ControlNotice }

const MAX_LABELS = 3;
const MINUTE_MS = 60_000;

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const h = setTimeout(fn, ms);
  h.unref();
  return h;
}

export class Notifier {
  private readonly send: (n: Notice) => void;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  private readonly windowMs: number;
  private readonly maxPerMinute: number;

  private armed = false;
  private disposed = false;
  private timer: unknown = null;
  private readonly sessions = new Map<string, Session>();
  private readonly jobStatus = new Map<string, Job['status']>();
  private readonly pending = new Map<string, Pending>();
  private sentAt: number[] = [];

  constructor(o: NotifierOptions) {
    this.send = o.send;
    this.now = o.now ?? Date.now;
    this.setTimer = o.setTimer ?? defaultSetTimer;
    this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.windowMs = o.windowMs ?? 3000;
    this.maxPerMinute = o.maxPerMinute ?? 6;
  }

  observe(changed: CollectorRecord[]): void {
    if (this.disposed) return;
    for (const r of changed) {
      if (r.kind === 'session') {
        const prev = this.sessions.get(r.value.id)?.status;
        this.sessions.set(r.value.id, r.value);
        if (this.armed && r.value.status === 'waiting_for_user' && prev !== 'waiting_for_user') {
          this.enqueue('w:' + r.value.id, { kind: 'waiting', sessionId: r.value.id });
        }
      } else if (r.kind === 'job') {
        const prev = this.jobStatus.get(r.value.id);
        this.jobStatus.set(r.value.id, r.value.status);
        if (this.armed && r.value.status === 'failed' && prev !== 'failed') {
          this.enqueue('j:' + r.value.id, { kind: 'job', sessionId: r.value.sessionId, job: r.value });
        }
      }
    }
  }

  arm(): void { this.armed = true; }

  // Control requests are live by nature (a hook is waiting on them), so they need no arming.
  noteControl(c: ControlNotice): void {
    if (this.disposed) return;
    this.enqueue('c:' + c.id, { kind: 'control', sessionId: c.sessionId, control: c });
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.pending.clear();
  }

  private enqueue(key: string, p: Pending): void {
    this.pending.set(key, p);
    if (this.timer === null) this.timer = this.setTimer(() => this.flush(), this.windowMs);
  }

  private flush(): void {
    this.timer = null;
    // A session that stopped waiting (answered, ended) before the window closed needs no notice.
    // A control request already says what the session waits for, so its plain "waiting" event is redundant.
    const all = [...this.pending.values()];
    const withControl = new Set(all.filter((e) => e.kind === 'control').map((e) => e.sessionId));
    const events = all.filter((e) => e.kind !== 'waiting'
      || (!withControl.has(e.sessionId) && this.sessions.get(e.sessionId)?.status === 'waiting_for_user'));
    this.pending.clear();
    if (events.length === 0) return;

    const cutoff = this.now() - MINUTE_MS;
    this.sentAt = this.sentAt.filter((t) => t > cutoff);
    if (this.sentAt.length >= this.maxPerMinute) return;
    this.sentAt.push(this.now());

    try { this.send(this.compose(events)); } catch { /* a failing sender must not affect later notices */ }
  }

  private label(sessionId: string): string {
    const s = this.sessions.get(sessionId);
    const base = s?.cwd?.split(/[\\/]/).filter(Boolean).pop();
    const raw = s?.name?.trim() || base || sessionId.slice(0, 8);
    return snippet(raw, 120) || sessionId.slice(0, 8);
  }

  private composeControl(c: ControlNotice, label: string): Notice {
    const input = (c.toolInput ?? {}) as Record<string, unknown>;
    const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    if (c.kind === 'permission') {
      const what = str(input.command) ?? str(input.file_path) ?? str(input.url) ?? '';
      const body = snippet(what ? `${c.toolName ?? 'Tool'}: ${what}` : (c.toolName ?? 'Tool'), 120) || 'Tool';
      return { title: `Cần cấp quyền · ${label}`, body, sessionId: c.sessionId };
    }
    if (c.kind === 'question') {
      const first = Array.isArray(input.questions) ? (input.questions[0] as Record<string, unknown> | undefined) : undefined;
      return { title: `Câu hỏi · ${label}`, body: snippet(str(first?.question), 120) || 'Claude đang hỏi bạn', sessionId: c.sessionId };
    }
    return { title: `Hết lượt · ${label}`, body: 'Gửi tin nhắn để Claude làm tiếp', sessionId: c.sessionId };
  }

  private compose(events: Pending[]): Notice {
    if (events.length === 1) {
      const e = events[0];
      const label = this.label(e.sessionId);
      if (e.kind === 'job') {
        return { title: `Job lỗi · ${label}`, body: snippet(e.job?.description, 120) || 'Job nền', sessionId: e.sessionId };
      }
      if (e.kind === 'control' && e.control) return this.composeControl(e.control, label);
      const s = this.sessions.get(e.sessionId);
      const model = s?.model ? ` · ${snippet(s.model, 120)}` : '';
      return {
        title: `Đang chờ bạn · ${label}`,
        body: (snippet(s?.waitingReason, 120) || 'Cần bạn phản hồi') + model,
        sessionId: e.sessionId,
      };
    }
    const n = events.length;
    const allWaiting = events.every((e) => e.kind === 'waiting');
    const allJobs = events.every((e) => e.kind === 'job');
    const allControl = events.every((e) => e.kind === 'control');
    const title = allWaiting ? `${n} session đang chờ bạn` : allJobs ? `${n} job lỗi`
      : allControl ? `${n} yêu cầu cần bạn xử lý` : `${n} việc cần bạn xem`;
    const labels = events.map((e) => this.label(e.sessionId));
    const shown = labels.slice(0, MAX_LABELS).join(', ');
    const body = n > MAX_LABELS ? `${shown}, +${n - MAX_LABELS}` : shown;
    const ids = new Set(events.map((e) => e.sessionId));
    return { title, body, sessionId: ids.size === 1 ? events[0].sessionId : null };
  }
}
