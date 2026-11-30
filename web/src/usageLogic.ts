// Pure helpers for the Usage page (no DOM, no JSX): range math, period comparison, shares, folding, tooltip text.

export const RANGES = [7, 14, 30] as const;
export type RangeDays = (typeof RANGES)[number];
export const RANGE_KEY = 'crowsnest.usage.range';
export const DEFAULT_RANGE: RangeDays = 14;

export function parseRange(raw: string | null): RangeDays {
  const n = Number(raw);
  return (RANGES as readonly number[]).includes(n) ? (n as RangeDays) : DEFAULT_RANGE;
}

// Local midnight `back` calendar days before the day containing `now` (setDate keeps DST days right).
export function startOfDay(now: number, back = 0): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return d.getTime();
}

export interface Span { from: number; to: number }

// The last `days` local calendar days including today (so the chart shows exactly `days` columns).
export const rangeFor = (days: number, now: number): Span => ({ from: startOfDay(now, days - 1), to: now });
// The `days` calendar days right before rangeFor(days).
export const previousRange = (days: number, now: number): Span => ({ from: startOfDay(now, 2 * days - 1), to: startOfDay(now, days - 1) });

export interface Compare { kind: 'up' | 'down' | 'flat' | 'none'; pct: number }

// cur vs prev; 'none' when the previous period has nothing to compare against (null or 0).
export function compare(cur: number | null, prev: number | null): Compare {
  if (cur === null || prev === null || !(prev > 0)) return { kind: 'none', pct: 0 };
  const pct = Math.round(((cur - prev) / prev) * 100);
  return { kind: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat', pct: Math.abs(pct) };
}

export function compareText(c: Compare): string {
  switch (c.kind) {
    case 'up': return `▲ ${c.pct}% so với kỳ trước`;
    case 'down': return `▼ ${c.pct}% so với kỳ trước`;
    case 'flat': return '— như kỳ trước';
    case 'none': return 'chưa có kỳ trước';
  }
}

// Share of input-side tokens served from cache: cacheRead / (input + cacheWrite + cacheRead). null when there are none.
export function cacheRatio(t: { input: number; cacheWrite: number; cacheRead: number }): number | null {
  const den = t.input + t.cacheWrite + t.cacheRead;
  return den > 0 ? t.cacheRead / den : null;
}

// 0.762 -> '76%'; tiny non-zero shares show '<1%' instead of a misleading '0%'.
export function formatPercent(frac: number | null): string {
  if (frac === null || !Number.isFinite(frac)) return '—';
  const p = Math.round(frac * 100);
  return p === 0 && frac > 0 ? '<1%' : `${p}%`;
}

export const share = (part: number, total: number): number => (total > 0 ? Math.min(1, Math.max(0, part / total)) : 0);

export interface AllocRow { key: string; headline: number; costUsd: number | null; share: number; other: boolean }

// Biggest `max` groups by headline tokens (zero rows dropped), the rest folded into one "Khác" row.
export function foldOther(groups: { key: string; headline: number; costUsd: number | null }[], max: number): AllocRow[] {
  const rows = groups.filter((g) => g.headline > 0).sort((a, b) => b.headline - a.headline);
  const total = rows.reduce((a, g) => a + g.headline, 0);
  const head: AllocRow[] = rows.slice(0, max).map((g) => ({ ...g, share: share(g.headline, total), other: false }));
  const rest = rows.slice(max);
  if (rest.length === 0) return head;
  const headline = rest.reduce((a, g) => a + g.headline, 0);
  const priced = rest.filter((g) => g.costUsd !== null);
  const costUsd = priced.length === 0 ? null : priced.reduce((a, g) => a + g.costUsd!, 0);
  return [...head, { key: 'Khác', headline, costUsd, share: share(headline, total), other: true }];
}

// Round axis: up to `count` ticks (excluding 0) on a 1/2/2.5/5 x 10^k step; the last tick is >= max.
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [1];
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow;
  const n = Math.ceil(max / step - 1e-9);
  return Array.from({ length: n }, (_, i) => +((i + 1) * step).toPrecision(12));
}

const WEEKDAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];

// '2026-11-28' -> 'T7 28/11'; anything else is returned unchanged.
export function dayLabel(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const wd = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)).getUTCDay();
  return `${WEEKDAYS[wd]} ${m[3]}/${m[2]}`;
}
export const shortDay = (day: string): string => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

export interface TipLine { series: number; label: string; value: string }
export interface Tip { title: string; total: string; lines: TipLine[] }

// Tooltip content for one day: groups with tokens, biggest first.
export function tooltipFor(day: string, values: number[], labels: string[], fmt: (n: number) => string): Tip {
  const total = values.reduce((a, b) => a + b, 0);
  const lines = values
    .map((v, series) => ({ series, v, label: labels[series] ?? '' }))
    .filter((x) => x.v > 0)
    .sort((a, b) => b.v - a.v)
    .map((x) => ({ series: x.series, label: x.label, value: fmt(x.v) }));
  return { title: dayLabel(day), total: total > 0 ? `${fmt(total)} token` : 'không có token', lines };
}

export const tipAria = (t: Tip): string =>
  `${t.title}: ${t.total}${t.lines.length ? `. ${t.lines.map((l) => `${l.label} ${l.value}`).join(', ')}` : ''}`;

export const truncate = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const TIP = { px: 6.4, pad: 10, row: 16, head: 18, swatch: 14, maxLabel: 22 } as const;

export interface TipBox { x: number; y: number; w: number; h: number }

// Tooltip rectangle in chart coordinates: right of the bar when it fits, else left, clamped inside [0, chartW].
export function tipBox(anchorX: number, barW: number, chartW: number, top: number, tip: Tip): TipBox {
  const rowChars = tip.lines.map((l) => Math.min(l.label.length, TIP.maxLabel) + l.value.length + 2);
  const chars = Math.max(tip.title.length, tip.total.length, ...rowChars);
  const w = Math.ceil(chars * TIP.px + TIP.pad * 2 + (tip.lines.length ? TIP.swatch : 0));
  const h = TIP.pad * 2 + TIP.head * 2 + tip.lines.length * TIP.row - 4;
  const right = anchorX + barW / 2 + 8;
  const x = right + w <= chartW ? right : anchorX - barW / 2 - 8 - w;
  return { x: Math.max(0, Math.min(x, chartW - w)), y: top, w, h };
}
