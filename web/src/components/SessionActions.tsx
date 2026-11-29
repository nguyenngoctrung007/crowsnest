import { useEffect, useRef, useState } from 'preact/hooks';
import { resumeSession, stopSession } from '../api.ts';
import { controlErrorText } from '../control.ts';
import './pending.css';

// Stop (two-step confirm) for a live session, resume-in-terminal for an ended one. Result text is a polite status.
export function SessionActions({ id, ended, canResume }: { id: string; ended: boolean; canResume: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; ok: boolean } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const flash = (s: { text: string; ok: boolean }): void => {
    setStatus(s);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(null), 4000);
  };
  const stop = async (): Promise<void> => {
    if (busy) return;
    if (!confirm) {
      setConfirm(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setConfirm(false), 4000);
      return;
    }
    window.clearTimeout(timer.current);
    setConfirm(false);
    setBusy(true);
    const r = await stopSession(id);
    setBusy(false);
    flash(r.ok ? { text: 'Đã dừng session', ok: true } : { text: controlErrorText(r.error), ok: false });
  };
  const resume = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    const r = await resumeSession(id);
    setBusy(false);
    flash(r.ok ? { text: 'Đã mở terminal để tiếp tục', ok: true } : { text: controlErrorText(r.error), ok: false });
  };

  return (
    <div class="session-actions">
      {!ended && (
        <button type="button" class={confirm ? 'btn-danger solid' : 'btn-danger'} disabled={busy}
          onClick={() => void stop()} onBlur={() => setConfirm(false)}>
          {confirm ? 'Bấm lần nữa để dừng' : 'Dừng session'}
        </button>
      )}
      {ended && canResume && <button type="button" disabled={busy} onClick={() => void resume()}>Tiếp tục trong terminal</button>}
      <span class={status ? (status.ok ? 'open-status ok' : 'open-status fail') : 'open-status'} role="status" aria-live="polite">{status?.text ?? ''}</span>
    </div>
  );
}
