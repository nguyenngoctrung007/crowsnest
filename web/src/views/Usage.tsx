import { useEffect, useState } from 'preact/hooks';
import { errorMessage, fetchOverview, fetchUsage, type UsageGroupBy, type UsageResp, type UsageTotals } from '../api.ts';
import { BarChart, type Bar } from '../components/BarChart.tsx';
import { sessionTitle } from '../components/SessionRow.tsx';
import { baseName, formatCost, formatTokens } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { store, useConnection, useLive } from '../live.ts';

const DAYS = 14;
const MAX_SERIES = 6; // the rest is folded into "Khác"
type Split = 'workspace' | 'model';

interface DayData { label: string; groups: UsageResp['groups'] }

const keyLabel = (split: Split, key: string): string =>
  key === '(none)' || key === '(unknown)' ? '(không rõ)' : split === 'workspace' ? baseName(key) || key : key;

// Local midnight boundaries for the last DAYS days, oldest first.
function dayRanges(now: number): { label: string; from: number; to: number }[] {
  const out = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const next = new Date(d);
    next.setDate(next.getDate() + 1);
    const label = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    out.push({ label, from: d.getTime(), to: Math.min(next.getTime() - 1, now) });
  }
  return out;
}

function TopSessions({ rows }: { rows: UsageResp['groups'] }) {
  const store = useLive();
  if (rows.length === 0) return <p class="muted">Chưa có dữ liệu.</p>;
  return (
    <table>
      <thead><tr><th scope="col">Session</th><th scope="col" class="num">Token</th><th scope="col" class="num">Cache đọc</th><th scope="col" class="num">Chi phí</th></tr></thead>
      <tbody>
        {rows.map((r) => {
          const s = store.sessions.get(r.key);
          return (
            <tr key={r.key}>
              <td><a href={sessionHref(r.key)}>{s ? sessionTitle(s) : r.key.slice(0, 8)}</a></td>
              <td class="num">{formatTokens(r.totals.headline)}</td>
              <td class="num">{formatTokens(r.totals.cacheRead)}</td>
              <td class="num">{r.totals.costUsd === null ? '—' : formatCost(r.totals.costUsd)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function Usage() {
  const { resyncs } = useConnection();
  const [split, setSplit] = useState<Split>('workspace');
  const [days, setDays] = useState<DayData[] | null>(null);
  const [top, setTop] = useState<UsageResp | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    const now = Date.now();
    // best effort: session names for the top table
    fetchOverview(ac.signal).then((o) => store.seedSessions(o.sessions), () => {});
    const ranges = dayRanges(now);
    // The API groups by one dimension, so each day is one request grouped by workspace or model.
    Promise.all([
      Promise.all(ranges.map((r) => fetchUsage({ from: r.from, to: r.to, groupBy: split as UsageGroupBy }, ac.signal)
        .then((u): DayData => ({ label: r.label, groups: u.groups })))),
      fetchUsage({ from: now - 30 * 86_400_000, to: now, groupBy: 'session' }, ac.signal),
    ]).then(([d, t]) => { setDays(d); setTop(t); setError(null); },
      (e: unknown) => { if (!ac.signal.aborted) setError(errorMessage(e)); });
    return () => ac.abort();
  }, [split, resyncs]);

  // Series = biggest keys overall (stable colours), the rest folded into "Khác".
  const overall = new Map<string, number>();
  for (const d of days ?? []) for (const g of d.groups) overall.set(g.key, (overall.get(g.key) ?? 0) + g.totals.headline);
  const ranked = [...overall].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const named = ranked.slice(0, MAX_SERIES).map(([k]) => k);
  const hasOther = ranked.length > MAX_SERIES;
  const legend = [...named.map((k) => keyLabel(split, k)), ...(hasOther ? ['Khác'] : [])];

  const bars: Bar[] = (days ?? []).map((d) => {
    const totals: number[] = legend.map(() => 0);
    for (const g of d.groups) {
      const i = named.indexOf(g.key);
      totals[i === -1 ? named.length : i]! += g.totals.headline;
    }
    return {
      label: d.label,
      segments: totals.map((value, series) => ({ value, series, title: `${d.label} · ${legend[series]}: ${formatTokens(value)} token` })),
    };
  });
  const grand: UsageTotals | undefined = top?.totals;

  return (
    <div>
      <h1>Usage</h1>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      <div class="filters" role="group" aria-label="Chia theo">
        <button type="button" class="chip-btn" aria-pressed={split === 'workspace'} onClick={() => setSplit('workspace')}>Theo repo</button>
        <button type="button" class="chip-btn" aria-pressed={split === 'model'} onClick={() => setSplit('model')}>Theo model</button>
      </div>
      <section>
        <h2>Token theo ngày ({DAYS} ngày)</h2>
        {days === null ? <p class="muted">Đang tải…</p> : (
          <>
            <BarChart bars={bars} ariaLabel={`Token mỗi ngày, chia theo ${split === 'model' ? 'model' : 'repo'}`} />
            <ul class="legend">
              {legend.map((l, i) => <li key={l}><span class={`swatch seg-${i % 8}`} aria-hidden="true" /> {l}</li>)}
            </ul>
            <p class="muted">Token = input + output + cache ghi. Cache đọc tính riêng.</p>
          </>
        )}
      </section>
      <section>
        <h2>Top session (30 ngày)</h2>
        {grand && (
          <p>
            Tổng: <strong>{formatTokens(grand.headline)} token</strong> · cache đọc {formatTokens(grand.cacheRead)} ·{' '}
            {grand.costUsd === null ? '—' : `${formatCost(grand.costUsd)} ước tính`}
          </p>
        )}
        {top ? <TopSessions rows={top.groups.slice(0, 10)} /> : <p class="muted">Đang tải…</p>}
      </section>
    </div>
  );
}
