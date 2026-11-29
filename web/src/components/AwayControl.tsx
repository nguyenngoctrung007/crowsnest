import { useEffect, useRef, useState } from 'preact/hooks';
import { setAway } from '../api.ts';
import { clockLabel, controlErrorText } from '../control.ts';
import { setControl, useControl } from '../live.ts';
import { Segmented } from './Segmented.tsx';
import './pending.css';

const HOURS = [1, 4, 8, 24];

export function AwayControl() {
  const { away } = useControl();
  const [open, setOpen] = useState(false);
  const [hours, setHours] = useState(8);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const toggler = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') { setOpen(false); toggler.current?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const apply = async (on: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const r = await setAway(on, hours);
    setBusy(false);
    if (!r.ok) { setError(controlErrorText(r.error)); return; }
    if (r.data) setControl(r.data);
    setOpen(false);
  };

  const label = away.on && away.until !== null ? `Vắng mặt đến ${clockLabel(away.until)}` : 'Vắng mặt';
  return (
    <div class="away" ref={box}>
      <button type="button" ref={toggler} class={away.on ? 'away-btn on' : 'away-btn'} aria-expanded={open} aria-controls="away-pop"
        onClick={() => setOpen(!open)}>
        <span class="away-dot" aria-hidden="true" />{label}
      </button>
      {open && (
        <div class="away-pop" id="away-pop" role="group" aria-label="Chế độ vắng mặt">
          <p class="away-lead">Khi bật, yêu cầu cấp quyền, câu hỏi và lúc Claude xong lượt sẽ hiện trên dashboard này (kèm thông báo Windows), để bạn xử lý ngay mà không phải mở lại cửa sổ Claude Code. Chỉ dùng được trên máy này.</p>
          <Segmented label="Số giờ vắng mặt" value={String(hours)} onChange={(v) => setHours(Number(v))}
            options={HOURS.map((h) => ({ value: String(h), label: `${h} giờ` }))} />
          <div class="away-actions">
            <button type="button" class="btn-primary" disabled={busy} onClick={() => void apply(true)}>{away.on ? 'Đổi thời hạn' : 'Bật'}</button>
            {away.on && <button type="button" class="btn-ghost" disabled={busy} onClick={() => void apply(false)}>Tắt</button>}
          </div>
          {error && <p class="away-error" role="alert">{error}</p>}
          <p class="away-hint">Cần cài hook một lần: <code>crowsnest hooks install --control</code></p>
        </div>
      )}
    </div>
  );
}
