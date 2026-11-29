import { useState } from 'preact/hooks';
import { refreshControl, useControl } from '../live.ts';
import { resolvePending, type PendingView, type QuestionView, type Resolution } from '../api.ts';
import { allAnswered, composeAnswer, controlErrorText, formatCountdown, previewToolInput, type Answer } from '../control.ts';
import { sessionHref, useNow } from '../hooks.ts';
import './pending.css';

const KIND_LABEL: Record<PendingView['kind'], string> = {
  permission: 'Xin quyền', question: 'Câu hỏi', turn_end: 'Claude đã xong lượt',
};

type Run = (r: Resolution) => Promise<void>;

// Runs one resolution; tracks busy + error. A 404 means someone else (or the clock) got there first: refresh the list.
function useResolve(p: PendingView) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run: Run = async (r) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await resolvePending(p.id, r);
    if (res.ok) { void refreshControl(); return; } // the card disappears with the state update
    setBusy(false);
    setError(controlErrorText(res.error));
    if (res.error === 'not found') void refreshControl();
  };
  return { busy, error, run };
}

function Countdown({ expiresAt }: { expiresAt: number }) {
  const now = useNow(1000);
  const left = formatCountdown(expiresAt, now);
  return (
    <span class={left === null ? 'pending-timer gone' : 'pending-timer'} title="Thời gian còn lại để trả lời">
      {left === null ? 'Hết hạn' : `còn ${left}`}
    </span>
  );
}

const lineCount = (s: string): number => (s === '' ? 0 : s.split('\n').length);

function PermissionBody({ p, busy, run }: { p: PendingView; busy: boolean; run: Run }) {
  const [msg, setMsg] = useState('');
  const [full, setFull] = useState(false);
  const truncated = p.inputTruncated === true;
  const v = previewToolInput(p.toolName, p.toolInput);
  return (
    <>
      <div class="pending-tool">
        <code class="pending-tool-name">{p.toolName ?? 'Tool'}</code>
        {!truncated && v.label && <span class="muted">{v.label}</span>}
      </div>
      {truncated ? (
        <p class="pending-warn" role="alert">Nội dung quá dài — hãy xử lý ở terminal</p>
      ) : (
        <>
          {v.hidden && (
            <p class="pending-warn" role="alert">Có ký tự ẩn — nội dung có thể khác với những gì bạn thấy. Hãy xem kỹ ở terminal.</p>
          )}
          <pre class={full ? 'pending-input expanded' : 'pending-input'} tabIndex={0}>{full && v.full ? v.full : v.text}</pre>
          {v.long && (
            <button type="button" class="btn-link" aria-expanded={full} onClick={() => setFull(!full)}>{full ? 'Thu gọn' : 'Xem đầy đủ'}</button>
          )}
          {v.blocks.map((b, i) => (
            <details key={i} class="pending-block" open>
              <summary>{b.label} <span class="muted">({lineCount(b.text)} dòng)</span></summary>
              <pre class="pending-input" tabIndex={0}>{b.text === '' ? '(trống)' : b.text}</pre>
            </details>
          ))}
        </>
      )}
      <label class="pending-field">
        <span class="muted">Lời nhắn khi từ chối (tuỳ chọn)</span>
        <input type="text" maxLength={500} value={msg} disabled={busy} onInput={(e) => setMsg((e.target as HTMLInputElement).value)} />
      </label>
      <div class="pending-actions">
        <button type="button" class="btn-primary" disabled={busy || truncated} onClick={() => void run({ action: 'allow' })}>Cho phép</button>
        <button type="button" class="btn-danger" disabled={busy}
          onClick={() => void run(msg.trim() ? { action: 'deny', text: msg.trim() } : { action: 'deny' })}>Từ chối</button>
        <button type="button" class="btn-ghost" disabled={busy} onClick={() => void run({ action: 'terminal' })}>Để terminal</button>
      </div>
    </>
  );
}

function QuestionBlock({ q, a, set, disabled, name }: {
  q: QuestionView; a: Answer; set: (a: Answer) => void; disabled: boolean; name: string;
}) {
  const toggle = (label: string): void => {
    if (q.multiSelect) set({ ...a, picked: a.picked.includes(label) ? a.picked.filter((x) => x !== label) : [...a.picked, label] });
    else set({ ...a, picked: [label] });
  };
  return (
    <fieldset class="pending-q" disabled={disabled}>
      <legend>{q.header && <span class="chip">{q.header}</span>} <span class="pending-q-text">{q.question}</span></legend>
      {q.options.map((o, j) => (
        <label key={j} class="pending-opt">
          <input type={q.multiSelect ? 'checkbox' : 'radio'} name={name} checked={a.picked.includes(o.label)} onChange={() => toggle(o.label)} />
          <span>
            <span class="pending-opt-label">{o.label}</span>
            {o.description && <span class="muted pending-opt-desc">{o.description}</span>}
          </span>
        </label>
      ))}
      <label class="pending-field">
        <span class="muted">Khác</span>
        <input type="text" maxLength={500} value={a.other} onInput={(e) => set({ ...a, other: (e.target as HTMLInputElement).value })} />
      </label>
    </fieldset>
  );
}

function QuestionBody({ p, busy, run }: { p: PendingView; busy: boolean; run: Run }) {
  const qs = p.questions ?? [];
  const [answers, setAnswers] = useState<Answer[]>(() => qs.map(() => ({ picked: [], other: '' })));
  const text = composeAnswer(qs, answers);
  const ready = allAnswered(qs, answers) && text.length <= 4000;
  return (
    <>
      {qs.map((q, i) => (
        <QuestionBlock key={i} q={q} name={`${p.id}-q${i}`} a={answers[i]!} disabled={busy}
          set={(a) => setAnswers(answers.map((x, k) => (k === i ? a : x)))} />
      ))}
      <div class="pending-actions">
        <button type="button" class="btn-primary" disabled={busy || !ready} onClick={() => void run({ action: 'answer', text })}>Gửi trả lời</button>
        <button type="button" class="btn-ghost" disabled={busy} onClick={() => void run({ action: 'terminal' })}>Để terminal</button>
      </div>
    </>
  );
}

function TurnEndBody({ p, busy, run }: { p: PendingView; busy: boolean; run: Run }) {
  const [text, setText] = useState('');
  const t = text.trim();
  const send = (): void => { if (t && !busy) void run({ action: 'reply', text: t }); };
  return (
    <>
      {p.lastMessage && <blockquote class="pending-last">{p.lastMessage}</blockquote>}
      <label class="pending-field">
        <span class="muted">Giao việc tiếp (Ctrl+Enter để gửi)</span>
        <textarea rows={3} maxLength={4000} value={text} disabled={busy}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } }} />
      </label>
      <div class="pending-actions">
        <button type="button" class="btn-primary" disabled={busy || !t} onClick={send}>Gửi</button>
        <button type="button" class="btn-ghost" disabled={busy} onClick={() => void run({ action: 'done' })}>Xong</button>
      </div>
    </>
  );
}

function PendingCard({ p, title, showSession }: { p: PendingView; title: string; showSession: boolean }) {
  const { busy, error, run } = useResolve(p);
  return (
    <article class="pending-card" aria-label={`${KIND_LABEL[p.kind]}: ${title}`}>
      <header class="pending-head">
        <span class="pending-kind">{KIND_LABEL[p.kind]}</span>
        {showSession && <a class="pending-session ellipsis" href={sessionHref(p.sessionId)} title={title}>{title}</a>}
        <Countdown expiresAt={p.expiresAt} />
      </header>
      {p.kind === 'permission' && <PermissionBody p={p} busy={busy} run={run} />}
      {p.kind === 'question' && <QuestionBody p={p} busy={busy} run={run} />}
      {p.kind === 'turn_end' && <TurnEndBody p={p} busy={busy} run={run} />}
      {error && <p class="pending-error" role="alert">{error}</p>}
    </article>
  );
}

// "Cần bạn xử lý": renders nothing when there is nothing to do. `sessionId` limits it to one session (session page).
export function PendingList({ sessionId, titles }: { sessionId?: string; titles: (id: string) => string }) {
  const { pending } = useControl();
  const list = (sessionId ? pending.filter((p) => p.sessionId === sessionId) : pending.slice()).sort((a, b) => a.createdAt - b.createdAt);
  if (list.length === 0) return null;
  const hid = `pending-h-${sessionId ?? 'all'}`;
  return (
    <section class="pending" aria-labelledby={hid}>
      <h2 class="pending-title" id={hid}>Cần bạn xử lý <span class="pending-count">{list.length}</span></h2>
      <p class="sr-only" role="status" aria-live="polite">{`Có ${list.length} yêu cầu cần bạn xử lý`}</p>
      <div class="pending-cards">
        {list.map((p) => <PendingCard key={p.id} p={p} title={titles(p.sessionId)} showSession={!sessionId} />)}
      </div>
    </section>
  );
}
