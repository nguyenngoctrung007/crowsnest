import './usage.css';
import { useEffect, useState } from 'preact/hooks';
import {
  errorMessage, fetchOverview, fetchUsage, fetchUsageDays, fetchWorkspaces, type UsageResp,
} from '../api.ts';
import { BarChart, paletteClass, type Bar } from '../components/BarChart.tsx';
import { Card } from '../components/Card.tsx';
import { Kpi } from '../components/Kpi.tsx';
import { ModelBadge } from '../components/ModelBadge.tsx';
import { Segmented } from '../components/Segmented.tsx';
import { sessionTitle } from '../components/SessionRow.tsx';
import { baseName, formatCost, formatStamp, formatTokens, modelFamily, modelLabel, uniqueLabels } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { store, useConnection, useLive } from '../live.ts';
import {
  cacheRatio, compare, compareText, DEFAULT_RANGE, foldOther, formatPercent, parseRange, previousRange, rangeFor,
  RANGE_KEY, RANGES, share, startOfDay, tipAria, tooltipFor, type AllocRow, type Compare, type RangeDays,
} from '../usageLogic.ts';

const MAX_SERIES = 6; // the rest is folded into "Khác"

// Colour per series: by model the family colour (same as every model badge), by repo the chart palette.
// Index `keys.length` is the folded "Khác" series.
function colorsFor(split: Split, keys: string[]): (i: number) => string {
  if (split === 'repo') return paletteClass;
  return (i) => `model-${i < keys.length ? modelFamily(keys[i]!) : 'other'}`;
}
const TOP_SESSIONS = 10;
type Split = 'repo' | 'model';

const UNKNOWN_KEYS = new Set(['(none)', '(unknown)']);
const COST_HINT = 'Tính theo giá API công khai của Anthropic (data/pricing.json) — chỉ để tham khảo, không phải hoá đơn; gói thuê bao không tính theo số này.';

function loadRange(): RangeDays {
  try { return parseRange(window.localStorage.getItem(RANGE_KEY)); } catch { return DEFAULT_RANGE; }
}
function saveRange(r: RangeDays): void {
  try { window.localStorage.setItem(RANGE_KEY, String(r)); } catch { /* storage unavailable: choice just isn't remembered */ }
}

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

// Loads on mount and whenever `deps` change; data is null while loading. Stale responses are aborted.
function useRemote<T>(load: (signal: AbortSignal) => Promise<T>, deps: unknown[]): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    const ac = new AbortController();
    setState({ data: null, error: null });
    load(ac.signal).then(
      (data) => { if (!ac.signal.aborted) setState({ data, error: null }); },
      (e: unknown) => { if (!ac.signal.aborted) setState({ data: null, error: errorMessage(e) }); },
    );
    return () => ac.abort();
  }, deps);
  return state;
}

// Horizontal proportion bar drawn with SVG attributes (no inline style); fraction 0..1.
function MiniBar({ frac, color = paletteClass(0) }: { frac: number; color?: string }) {
  return (
    <span class="minibar" aria-hidden="true">
      <svg viewBox="0 0 100 8" preserveAspectRatio="none">
        <rect class="track" width="100" height="8" />
        {frac > 0 && <rect class={`fill-${color}`} width={Math.max(2, frac * 100)} height="8" />}
      </svg>
    </span>
  );
}

const trend = (c: Compare) => <span class={`trend trend-${c.kind}`}>{compareText(c)}</span>;

function Allocation({ title, split, groups, range }: { title: string; split: Split; groups: UsageResp['groups'] | null; range: RangeDays }) {
  const rows: AllocRow[] = groups ? foldOther(groups.map((g) => ({ key: g.key, headline: g.totals.headline, costUsd: g.totals.costUsd })), MAX_SERIES) : [];
  const named = rows.filter((r) => !r.other);
  const names = labelsFor(split, named.map((r) => r.key));
  const colorOf = colorsFor(split, named.map((r) => r.key));
  return (
    <Card title={title} actions={<span class="muted card-range">{range} ngày · % theo token</span>}>
      {groups === null ? <p class="muted">Đang tải…</p> : rows.length === 0 ? <p class="muted">Chưa có dữ liệu.</p> : (
        <ul class="alloc">
          {rows.map((r, i) => {
            const label = r.other ? 'Khác' : names[i]!;
            return (
              <li key={r.key} class="alloc-row">
                <span class="alloc-label" title={label}><span class={`swatch bg-${colorOf(r.other ? named.length : i)}`} aria-hidden="true" /><span class="ellipsis">{label}</span></span>
                <MiniBar frac={r.share} color={colorOf(r.other ? named.length : i)} />
                <span class="alloc-pct">{formatPercent(r.share)}</span>
                <span class="alloc-cost" title={`${formatTokens(r.headline)} token`}>{r.costUsd === null ? `${formatTokens(r.headline)} tk` : formatCost(r.costUsd)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function sessionSub(id: string, repoFallback: string): string {
  const s = store.sessions.get(id);
  if (!s) return '';
  const w = s.workspaceId ? store.workspaces.get(s.workspaceId) : undefined;
  const repo = baseName(w?.repoRoot || w?.path || s.cwd) || repoFallback;
  const parts = [repo !== sessionTitle(s) ? repo : '', s.startedAt === null ? '' : formatStamp(s.startedAt).slice(0, 5)];
  return parts.filter(Boolean).join(' · ');
}

function TopSessions({ rows, total }: { rows: UsageResp['groups']; total: number }) {
  const live = useLive();
  if (rows.length === 0) return <p class="muted">Chưa có dữ liệu.</p>;
  return (
    <div class="table-wrap flush">
      <table class="table sess-table">
        <thead>
          <tr>
            <th scope="col">Session</th><th scope="col">Model</th><th scope="col" class="num">Token</th>
            <th scope="col" class="col-share">% tổng</th><th scope="col" class="num">Chi phí</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const s = live.sessions.get(r.key);
            const frac = share(r.totals.headline, total);
            const sub = sessionSub(r.key, '');
            return (
              <tr key={r.key}>
                <td class="c-title">
                  <a href={sessionHref(r.key)} title={r.key.slice(0, 8)}>{s ? sessionTitle(s) : r.key.slice(0, 8)}</a>
                  {sub && <span class="sess-sub">{sub}</span>}
                </td>
                <td class="c-model">{s?.model ? <ModelBadge model={s.model} /> : <span class="muted">—</span>}</td>
                <td class="num c-tok">{formatTokens(r.totals.headline)}</td>
                <td class="c-share"><span class="share-cell"><MiniBar frac={frac} /><span class="alloc-pct">{formatPercent(frac)}</span></span></td>
                <td class="num c-cost">{r.totals.costUsd === null ? '—' : formatCost(r.totals.costUsd)}</td>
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
  const [range, setRange] = useState<RangeDays>(loadRange);
  const [split, setSplit] = useState<Split>('repo');
  const [hint, setHint] = useState(false);
  const [namesError, setNamesError] = useState<string | null>(null);

  const pick = (r: RangeDays): void => { setRange(r); saveRange(r); };

  const days = useRemote((s) => { const { from, to } = rangeFor(range, Date.now()); return fetchUsageDays({ from, to, split }, s).then((r) => r.days); }, [range, split, resyncs]);
  const cur = useRemote((s) => { const r = rangeFor(range, Date.now()); return fetchUsage({ ...r, groupBy: 'model' }, s); }, [range, resyncs]);
  const prev = useRemote((s) => fetchUsage({ ...previousRange(range, Date.now()), groupBy: 'model' }, s), [range, resyncs]);
  const repos = useRemote((s) => { const r = rangeFor(range, Date.now()); return fetchUsage({ ...r, groupBy: 'repo' }, s); }, [range, resyncs]);
  const top = useRemote((s) => { const r = rangeFor(range, Date.now()); return fetchUsage({ ...r, groupBy: 'session' }, s); }, [range, resyncs]);
  const today = useRemote((s) => { const to = Date.now(); return fetchUsage({ from: startOfDay(to), to, groupBy: 'model' }, s); }, [resyncs]);

  // Names/paths needed to label repos and sessions.
  useEffect(() => {
    const ac = new AbortController();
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

  const error = days.error ?? cur.error ?? top.error ?? repos.error ?? today.error;
  const t = cur.data?.totals;
  const p = prev.data?.totals;
  const tokenCmp = t && p ? compare(t.headline, p.headline) : null;
  const costCmp = t && p ? compare(t.costUsd, p.costUsd) : null;
  const ratio = t ? cacheRatio(t) : null;

  // Chart series = biggest keys overall (stable colours), the rest folded into "Khác".
  const overall = new Map<string, number>();
  for (const d of days.data ?? []) for (const g of d.series) overall.set(g.key, (overall.get(g.key) ?? 0) + g.totals.headline);
  const ranked = [...overall].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const named = ranked.slice(0, MAX_SERIES).map(([k]) => k);
  const hasOther = ranked.length > MAX_SERIES;
  const legend = [...labelsFor(split, named), ...(hasOther ? ['Khác'] : [])];
  const chartColor = colorsFor(split, named);
  const legendTotals = [...named.map((k) => overall.get(k) ?? 0), ...(hasOther ? [ranked.slice(MAX_SERIES).reduce((a, [, v]) => a + v, 0)] : [])];

  const rowsByDay = (days.data ?? []).map((d) => {
    const values: number[] = legend.map(() => 0);
    for (const g of d.series) {
      const i = named.indexOf(g.key);
      values[i === -1 ? named.length : i]! += g.totals.headline;
    }
    return { day: d.day, values };
  });
  const bars: Bar[] = rowsByDay.map((d) => ({
    label: d.day,
    segments: d.values.map((value, series) => ({ value, series })),
    tip: tooltipFor(d.day, d.values, legend, formatTokens),
  }));
  const maxDay = Math.max(0, ...rowsByDay.map((d) => d.values.reduce((a, b) => a + b, 0)));
  const peak = rowsByDay.find((d) => d.values.reduce((a, b) => a + b, 0) === maxDay);
  const peakText = peak && maxDay > 0 ? tipAria(tooltipFor(peak.day, peak.values, legend, formatTokens)) : '';

  return (
    <div class="stack">
      <div class="page-head">
        <h1>Usage</h1>
        <Segmented label="Khoảng thời gian" value={String(range) as `${RangeDays}`} onChange={(v) => pick(Number(v) as RangeDays)}
          options={RANGES.map((n) => ({ value: String(n) as `${RangeDays}`, label: `${n} ngày` }))} />
      </div>
      {error && <p class="error" role="alert">Không tải được dữ liệu: {error}</p>}
      {namesError && <p class="muted" role="status">Không tải được tên session và workspace: {namesError}</p>}
      <div class="kpi-row usage-kpis">
        <Kpi label="Token" value={t ? formatTokens(t.headline) : '—'} sub={tokenCmp ? trend(tokenCmp) : <span class="muted">{range} ngày qua</span>} />
        <Kpi
          label={<>Chi phí ước tính{' '}
            <button type="button" class="info" aria-describedby="cost-hint" aria-expanded={hint} title={COST_HINT} onClick={() => setHint((h) => !h)}>ⓘ<span class="sr-only"> Giải thích</span></button></>}
          value={t ? formatCost(t.costUsd) : '—'} sub={costCmp ? trend(costCmp) : <span class="muted">{range} ngày qua</span>} />
        <Kpi label="Cache đọc" value={ratio === null ? '—' : formatPercent(ratio)} sub={t ? `cache đọc ${formatTokens(t.cacheRead)} token` : ' '} />
        <Kpi label="Hôm nay" value={today.data ? formatTokens(today.data.totals.headline) : '—'} sub={today.data ? formatCost(today.data.totals.costUsd) : ' '} />
      </div>
      <p id="cost-hint" class={hint ? 'hint' : 'sr-only'}>{COST_HINT}</p>
      <Card
        title={`Token theo ngày · ${range} ngày`}
        actions={<Segmented label="Chia theo" value={split} onChange={setSplit} options={[{ value: 'repo', label: 'Theo repo' }, { value: 'model', label: 'Theo model' }]} />}
      >
        {days.data === null ? (days.error ? <p class="muted">Không có dữ liệu để vẽ biểu đồ.</p> : <p class="muted">Đang tải…</p>) : maxDay === 0 ? (
          <p class="muted">Chưa có dữ liệu trong {range} ngày qua.</p>
        ) : (
          <>
            <ul class="legend">
              {legend.map((l, i) => (
                <li key={i} class="chip clip" title={l}><span class={`swatch bg-${chartColor(i)}`} aria-hidden="true" />{l}<span class="legend-total">{formatTokens(legendTotals[i]!)}</span></li>
              ))}
            </ul>
            <BarChart bars={bars} formatValue={formatTokens} colorOf={chartColor} ariaLabel={`Token mỗi ngày, chia theo ${split === 'model' ? 'model' : 'repo'}. Cao nhất: ${peakText}.`} />
            <p class="muted chart-note">Token = input + output + cache ghi; cache đọc tính riêng.</p>
          </>
        )}
      </Card>
      <div class="alloc-grid">
        <Allocation title="Theo repo" split="repo" groups={repos.data?.groups ?? null} range={range} />
        <Allocation title="Theo model" split="model" groups={cur.data?.groups ?? null} range={range} />
      </div>
      <Card title="Top session" actions={<span class="muted card-range">{range} ngày</span>}>
        {top.data ? <TopSessions rows={top.data.groups.slice(0, TOP_SESSIONS)} total={top.data.totals.headline} /> : <p class="muted">{top.error ? 'Không có dữ liệu.' : 'Đang tải…'}</p>}
      </Card>
    </div>
  );
}
