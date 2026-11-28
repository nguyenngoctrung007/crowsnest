import { useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage, fetchEventDetail, fetchJobOutput } from '../api.ts';

type State = { text: string; truncated: boolean } | { error: string } | null;

// Loads plain text on demand and shows it in a <pre> (never as HTML).
function TextViewer({ load, openLabel, label, auto = false }: {
  load: (signal: AbortSignal) => Promise<{ text: string; truncated: boolean }>;
  openLabel: string; label: string; auto?: boolean;
}) {
  const [state, setState] = useState<State>(null);
  const [busy, setBusy] = useState(false);
  const ctl = useRef<AbortController | undefined>(undefined);

  const run = (): void => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setBusy(true);
    load(c.signal).then(
      (r) => { if (!c.signal.aborted) { setState(r); setBusy(false); } },
      (e: unknown) => { if (!c.signal.aborted) { setState({ error: errorMessage(e) }); setBusy(false); } },
    );
  };
  useEffect(() => { if (auto) run(); return () => ctl.current?.abort(); }, []);

  return (
    <div class="viewer">
      {!auto && <button type="button" onClick={run} disabled={busy}>{state ? 'Tải lại' : openLabel}</button>}
      {busy && <span class="muted"> Đang tải…</span>}
      {state && 'error' in state && <p class="error" role="alert">{state.error}</p>}
      {state && 'text' in state && (
        <>
          <pre class="output" tabIndex={0} aria-label={label}>{state.text || '(trống)'}</pre>
          {state.truncated && <p class="muted">Đã cắt bớt, chỉ hiện phần cuối.</p>}
        </>
      )}
    </div>
  );
}

export function JobOutput({ jobId }: { jobId: string }) {
  return <TextViewer load={(s) => fetchJobOutput(jobId, s)} openLabel="Xem output" label="Output của job" />;
}

export function EventDetail({ eventId }: { eventId: string }) {
  return <TextViewer auto openLabel="" label="Chi tiết sự kiện"
    load={async (s) => ({ text: (await fetchEventDetail(eventId, s)).text, truncated: false })} />;
}
