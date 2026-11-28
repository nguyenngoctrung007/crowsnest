import { useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage } from './api.ts';

// Hash routes: #/ , #/session/<id> , #/workspaces , #/usage
export type Route =
  | { name: 'overview' } | { name: 'session'; id: string } | { name: 'workspaces' } | { name: 'usage' } | { name: 'notfound' };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  const parts = path.split('/').filter((p) => p !== '');
  if (parts.length === 0) return { name: 'overview' };
  if (parts.length === 1 && parts[0] === 'workspaces') return { name: 'workspaces' };
  if (parts.length === 1 && parts[0] === 'usage') return { name: 'usage' };
  if (parts.length === 2 && parts[0] === 'session') {
    try { return { name: 'session', id: decodeURIComponent(parts[1]!) }; } catch { return { name: 'notfound' }; }
  }
  return { name: 'notfound' };
}

export const sessionHref = (id: string): string => `#/session/${encodeURIComponent(id)}`;

export function useRoute(): Route {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = (): void => setHash(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return parseRoute(hash);
}

// Current time, refreshed so relative labels ("2 phút") stay correct.
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

// Runs `run` once immediately and again (throttled, trailing) whenever `triggers` change.
// With pauseWhenHidden a run due while the tab is hidden waits until it becomes visible.
// In-flight runs are aborted by newer ones and on unmount. Returns the last error message.
export function useRefetch(run: (signal: AbortSignal) => Promise<void>, triggers: unknown[], throttleMs = 2000, pauseWhenHidden = false): string | null {
  const runRef = useRef(run);
  runRef.current = run;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const last = useRef(0);
  const ctl = useRef<AbortController | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState(!pauseWhenHidden || document.visibilityState !== 'hidden');

  useEffect(() => {
    if (!pauseWhenHidden) return;
    const on = (): void => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, [pauseWhenHidden]);

  useEffect(() => {
    if (!visible || timer.current !== undefined) return; // hidden, or a run is already scheduled and will use the latest state
    const wait = Math.max(0, last.current + throttleMs - Date.now());
    timer.current = setTimeout(() => {
      timer.current = undefined;
      last.current = Date.now();
      ctl.current?.abort();
      const c = new AbortController();
      ctl.current = c;
      runRef.current(c.signal).then(
        () => { if (!c.signal.aborted) setError(null); },
        (e: unknown) => { if (!c.signal.aborted) setError(errorMessage(e)); },
      );
    }, wait);
  }, [...triggers, visible]);

  useEffect(() => () => { clearTimeout(timer.current); ctl.current?.abort(); }, []);
  return error;
}
