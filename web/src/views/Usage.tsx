import './usage.css';
import { useEffect, useState } from 'preact/hooks';
import {
  errorMessage, fetchOverview, fetchUsage, fetchUsageDays, fetchWorkspaces, type UsageDay, type UsageResp,
} from '../api.ts';
import { BarChart, type Bar } from '../components/BarChart.tsx';
import { Card } from '../components/Card.tsx';
import { Kpi } from '../components/Kpi.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { Segmented } from '../components/Segmented.tsx';
import { SessionStamp, sessionTitle } from '../components/SessionRow.tsx';
import { formatCost, formatTokens, modelLabel, uniqueLabels } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { store, useConnection, useLive } from '../live.ts';

const DAYS = 14;
const DAY_MS = 86_400_000;
const MAX_SERIES = 6; // the rest is folded into "Khác"
type Split = 'repo' | 'model';

const UNKNOWN_KEYS = new Set(['(none)', '(unknown)']);

// Display labels for series keys. Repo keys are normalized repo-root paths (workspaceIdFor); the original-case path
// comes from the store: the workspace with that id, else any workspace whose repoRoot normalizes to the key.
const normKey = (p: string): string => p.replace(/[/\\]+/g, '\\').toLowerCase();
function pathForKey(k: string): string {
  const direct = store.workspaces.get(k)?.path;
  if (direct) return direct;
  for (const w of store.workspaces.values()) if (w.repoRoot && normKey(w.repoRoot) === normKey(k)) return w.repoRoot;
  return k;
}
function labelsFor(split: Split, keys: string[]): string[] {
  if (split === 'model') return keys.map((k) => (UNKNOWN_KEYS.has(k) ? '(không rõ)' : modelLabel(k) || k));
  const known = keys.filter((k) => !UNKNOWN_KEYS.has(k));
  const unique = uniqueLabels(known.map(pathForKey));
  return keys.map((k) => (UNKNOWN_KEYS.has(k) ? '(không rõ)' : unique[known.indexOf(k)]!));
}

function TopSessions({ rows }: { rows: UsageResp['groups'] }) {
  const live = useLive();
  if (rows.length === 0) return <p class="muted">Chưa có dữ liệu.</p>;
  return (
    <div class="table-wrap flush">
      <table class="table">
        <thead><tr><th scope="col">Session</th><th scope="col">Model</th><th scope="col" class="num">Token</th><th scope="col" class="num col-cache">Cache đọc</th><th scope="col" class="num">Chi phí</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const s = live.sessions.get(r.key);
            return (
              <tr key={r.key}>
                <td><a href={sessionHref(r.key)} title={r.key.slice(0, 8)}>{s ? sessionTitle(s) : r.key.slice(0, 8)}</a>{s && <>{' '}<SessionStamp session={s} /></>}</td>
                <td>{s?.model ? <ModelBadge model={s.model} /> : '—'}</td>
                <td class="num">{formatTokens(r.totals.headline)}</td>
                <td class="num col-cache">{formatTokens(r.totals.cacheRead)}</td>
                <td class="num">{r.totals.costUsd === null ? '—' : formatCost(r.totals.costUsd)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Usage() {
  useLive(); // re-render when workspace/session names arrive
  const { resyncs } = useConnection();
  const [split, setSplit] = useState<Split>('repo');
  const [days, setDays] = useState<UsageDay[] | null>(null);
  const [top, setTop] = useState<UsageResp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [namesError, setNamesError] = useState<string | null>(null);

  // Chart data: a single request; day buckets come from the server's time zone.
  useEffect(() => {
    const ac = new AbortController();
    setDays(null);
    setError(null);
    const to = Date.now();
    fetchUsageDays({ from: to - DAYS * DAY_MS, to, split }, ac.signal).then(
      (r) => { if (!ac.signal.aborted) setDays(r.days); },
      (e: unknown) => { if (!ac.signal.aborted) setError(errorMessage(e)); },
    );
    return () => ac.abort();
  }, [split, resyncs]);

  // Top sessions plus the names/paths needed to label them.
  useEffect(() => {
    const ac = new AbortController();
    const to = Date.now();
    fetchUsage({ from: to - 30 * DAY_MS, to, groupBy: 'session' }, ac.signal).then(
      (t) => { if (!ac.signal.aborted) setTop(t); },
      (e: unknown) => { if (!ac.signal.aborted) setError(errorMessage(e)); },
    );
    Promise.all([fetchOverview(ac.signal), fetchWorkspaces(ac.signal)]).then(
      ([o, w]) => {
        store.seedSessions([...Object.values(w.sessionsByWorkspace).flat(), ...o.sessions]);
        store.seedWorkspaces(w.workspaces);
        setNamesError(null);
      },
      (e: unknown) => { if (!ac.signal.aborted) setNamesError(errorMessage(e)); },
    );
    return () => ac.abort();
  }, [resyncs]);

  // Series = biggest keys overall (stable colours), the rest folded into "Khác".
  const overall = new Map<string, number>();
  for (const d of days ?? []) for (const g of d.series) overall.set(g.key, (overall.get(g.key) ?? 0) + g.totals.headline);
  const ranked = [...overall].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const named = ranked.slice(0, MAX_SERIES).map(([k]) => k);
  const legend = [...labelsFor(split, named), ...(ranked.length > MAX_SERIES ? ['Khác'] : [])];

  const rowsByDay = (days ?? []).map((d) => {
    const values: number[] = legend.map(() => 0);
    for (const g of d.series) {
      const i = named.indexOf(g.key);
      values[i === -1 ? named.length : i]! += g.totals.headline;
    }
    return { day: d.day, values };
  });
  const bars: Bar[] = rowsByDay.map((d) => ({
    label: d.day,
    segments: d.values.map((value, series) => ({ value, series, title: `${d.day} · ${legend[series]}: ${formatTokens(value)} token` })),
  }));
  const maxDay = Math.max(0, ...rowsByDay.map((d) => d.values.reduce((a, b) => a + b, 0)));
  const grand = top?.totals;

  return (
    <div class="stack">
      <div class="page-head"><h1>Usage</h1></div>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      {namesError && <p class="muted" role="status">Không tải được tên session và workspace: {namesError}</p>}
      <div class="kpi-row">
        <Kpi label="Tổng token (30 ngày)" value={grand ? formatTokens(grand.headline) : '—'} sub="input + output + cache ghi" />
        <Kpi label="Cache đọc" value={grand ? formatTokens(grand.cacheRead) : '—'} sub="tính riêng" />
        <Kpi label="Chi phí ước tính" value={grand ? formatCost(grand.costUsd) : '—'} sub="30 ngày" />
      </div>
      <Card
        title={`Token theo ngày (${DAYS} ngày)`}
        actions={<Segmented label="Chia theo" value={split} onChange={setSplit} options={[{ value: 'repo', label: 'Theo repo' }, { value: 'model', label: 'Theo model' }]} />}
      >
        {days === null ? (error ? <p class="muted">Không có dữ liệu để vẽ biểu đồ.</p> : <p class="muted">Đang tải…</p>) : days.length === 0 ? (
          <p class="muted">Chưa có dữ liệu.</p>
        ) : (
          <>
            <BarChart bars={bars} formatValue={formatTokens} ariaLabel={`Token mỗi ngày, chia theo ${split === 'model' ? 'model' : 'repo'}. Cao nhất ${formatTokens(maxDay)} token một ngày. Xem bảng dữ liệu bên dưới.`} />
            <p class="muted chart-note">Cao nhất: {formatTokens(maxDay)} token/ngày. Token = input + output + cache ghi; cache đọc tính riêng.</p>
            <ul class="legend">
              {legend.map((l, i) => <li key={i} class="chip clip" title={l}><span class={`swatch bg-series-${i % 8}`} aria-hidden="true" />{' '}{l}</li>)}
            </ul>
            <div class="sr-only"><table>
              <caption>Token theo ngày</caption>
              <thead><tr><th scope="col">Ngày</th>{legend.map((l, i) => <th key={i} scope="col">{l}</th>)}</tr></thead>
              <tbody>
                {rowsByDay.map((d) => (
                  <tr key={d.day}><th scope="row">{d.day}</th>{d.values.map((v, i) => <td key={i}>{formatTokens(v)}</td>)}</tr>
                ))}
              </tbody>
            </table></div>
          </>
        )}
      </Card>
      <Card title="Top session (30 ngày)">
        {top ? <TopSessions rows={top.groups.slice(0, 10)} /> : <p class="muted">Đang tải…</p>}
      </Card>
    </div>
  );
}
