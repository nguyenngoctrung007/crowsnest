import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { openIn, type OpenTarget } from '../api.ts';
import './open-buttons.css';

const TARGETS: { target: OpenTarget; label: string; title: string; icon: JSX.Element }[] = [
  { target: 'vscode', label: 'VS Code', title: 'Mở thư mục trong VS Code', icon: <path d="M6 4 2 8l4 4M10 4l4 4-4 4" /> },
  { target: 'terminal', label: 'Terminal', title: 'Mở terminal tại thư mục', icon: <path d="m3 4.5 3.5 3.5L3 11.5M8 12h5" /> },
  {
    target: 'explorer', label: 'Thư mục', title: 'Mở thư mục trong Explorer',
    icon: <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.5 1.8h4.7A1.5 1.5 0 0 1 14 6.3v5.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />,
  },
];

export function openErrorText(error: string, target: OpenTarget): string {
  switch (error) {
    case 'app not found': return target === 'vscode' ? 'Không tìm thấy VS Code' : 'Không tìm thấy chương trình';
    case 'folder missing': return 'Thư mục không còn tồn tại';
    case 'too many requests': return 'Thao tác quá nhanh, thử lại sau';
    case 'not supported': return 'Chưa hỗ trợ trên hệ điều hành này';
    default: return 'Không mở được';
  }
}

export function OpenButtons({ kind, id, disabled, compact = false }: { kind: 'session' | 'workspace'; id: string; disabled?: boolean; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; ok: boolean } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const click = async (target: OpenTarget): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    const r = await openIn(kind, id, target);
    setBusy(false);
    setStatus(r.ok ? { text: 'Đã mở', ok: true } : { text: openErrorText(r.error, target), ok: false });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(null), 2000);
  };

  return (
    <div class={compact ? 'open-buttons compact' : 'open-buttons'}>
      <div class="open-group" role="group" aria-label="Mở thư mục">
        {TARGETS.map((t) => (
          <button key={t.target} type="button" title={t.title} aria-label={compact ? t.title : undefined} disabled={disabled || busy} onClick={() => void click(t.target)}>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5"
              stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{t.icon}</svg>
            {compact ? <span class="open-lbl">{t.label}</span> : t.label}
          </button>
        ))}
      </div>
      <span class={status ? (status.ok ? 'open-status ok' : 'open-status fail') : 'open-status'} role="status" aria-live="polite">{status?.text ?? ''}</span>
    </div>
  );
}
