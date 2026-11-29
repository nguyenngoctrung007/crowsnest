import type { Usage, Workspace } from '../core/model.ts';
import { workspaceIdFor } from '../core/conflicts.ts';
import { priceFor, type Price } from './pricing.ts';

export interface UsageTotals {
  headline: number; // input + output + cacheWrite (cacheRead and thinking excluded)
  input: number; output: number; cacheWrite: number; cacheRead: number;
  thinking: number; // subset of output, shown for information only
  costUsd: number | null; // null when no row could be priced
  unpricedTokens: number; // headline tokens of rows with no price
}

type Row = Usage & { workspaceId: string | null };

const headlineOf = (r: Usage): number => r.inputTokens + r.outputTokens + r.cacheCreationTokens;

export function totals(rows: Usage[], table: Record<string, Price>): UsageTotals {
  const t: UsageTotals = {
    headline: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, thinking: 0,
    costUsd: null, unpricedTokens: 0,
  };
  let cost = 0;
  let pricedRows = 0;
  for (const r of rows) {
    t.headline += headlineOf(r);
    t.input += r.inputTokens;
    t.output += r.outputTokens;
    t.cacheWrite += r.cacheCreationTokens;
    t.cacheRead += r.cacheReadTokens;
    t.thinking += r.thinkingTokens;
    const p = priceFor(r.model, table);
    if (p === null) {
      t.unpricedTokens += headlineOf(r);
      continue;
    }
    pricedRows++;
    cost += (r.inputTokens * p.input + r.outputTokens * p.output
      + r.cacheCreationTokens * p.cacheWrite + r.cacheReadTokens * p.cacheRead) / 1_000_000;
  }
  if (pricedRows > 0) t.costUsd = cost;
  return t;
}

// Local calendar day as YYYY-MM-DD in the given zone (system zone when omitted).
function dayKeyer(tz?: string): (ts: number) => string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ts) => fmt.format(new Date(ts));
}

// Maps a workspace id to its repo key: normalized repoRoot when known, else the workspace path, else the id itself,
// so a session started in a subfolder lands in the same bucket as one started at the repo root.
export type RepoOf = (workspaceId: string | null) => string;

export function repoResolver(workspaces: Workspace[]): RepoOf {
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  return (id) => {
    if (id === null) return '(none)';
    const w = byId.get(id);
    if (!w) return id;
    const p = w.repoRoot || w.path;
    return p ? workspaceIdFor(p) : id;
  };
}

export function groupBy(
  rows: Row[],
  key: 'day' | 'workspace' | 'repo' | 'model' | 'session',
  table: Record<string, Price>,
  tz?: string,
  repoOf: RepoOf = (id) => id ?? '(none)',
): { key: string; totals: UsageTotals }[] {
  const dayOf = key === 'day' ? dayKeyer(tz) : null;
  const keyOf = (r: Row): string => {
    switch (key) {
      case 'day': return dayOf!(r.timestamp);
      case 'workspace': return r.workspaceId ?? '(none)';
      case 'repo': return repoOf(r.workspaceId);
      case 'model': return r.model ?? '(unknown)';
      case 'session': return r.sessionId;
    }
  };
  const buckets = new Map<string, Row[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const bucket = buckets.get(k);
    if (bucket) bucket.push(r);
    else buckets.set(k, [r]);
  }
  const groups = [...buckets].map(([k, rs]) => ({ key: k, totals: totals(rs, table) }));
  if (key === 'day') groups.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  else groups.sort((a, b) => (b.totals.headline - a.totals.headline) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return groups;
}

// Headline tokens per hour over the window (now - windowMs, now].
export function burnRate(rows: Usage[], now: number, windowMs = 3_600_000): number {
  if (!(windowMs > 0)) throw new RangeError(`windowMs must be > 0, got ${windowMs}`);
  let tokens = 0;
  for (const r of rows) {
    if (r.timestamp > now - windowMs && r.timestamp <= now) tokens += headlineOf(r);
  }
  return tokens / (windowMs / 3_600_000);
}

// Headline tokens per bucket over the last buckets * bucketMs (oldest first, newest bucket ends at now).
// Rows outside (now - buckets * bucketMs, now] are ignored.
export function activityBuckets(rows: Usage[], now: number, buckets = 12, bucketMs = 300_000): number[] {
  const out = new Array<number>(buckets).fill(0);
  const span = buckets * bucketMs;
  for (const r of rows) {
    if (r.timestamp > now || r.timestamp <= now - span) continue;
    const age = now - r.timestamp;
    out[buckets - 1 - Math.floor(age / bucketMs)]! += headlineOf(r);
  }
  return out;
}

export interface DayBreakdown { day: string; totals: UsageTotals; series: { key: string; totals: UsageTotals }[] }

const MAX_DAYS = 400;

// One entry per local day (zone `tz`, oldest first): day totals plus the day's rows split by workspace or model.
// With `range`, every day in [from, to) is present (empty days have zero totals and no series), at most the
// newest MAX_DAYS, so a chart axis stays continuous.
export function dayBreakdown(
  rows: Row[], split: 'workspace' | 'repo' | 'model', table: Record<string, Price>, tz?: string,
  range?: { from: number; to: number }, repoOf?: RepoOf,
): DayBreakdown[] {
  const dayOf = dayKeyer(tz);
  const buckets = new Map<string, Row[]>();
  if (range && range.to > range.from) {
    // Sample every 6 h (a local day is at least 23 h) plus the last instant, so no local day is skipped.
    const keys: string[] = [];
    const add = (ts: number): void => { const k = dayOf(ts); if (keys.at(-1) !== k) keys.push(k); };
    for (let t = range.from; t < range.to; t += 6 * 3_600_000) add(t);
    add(range.to - 1);
    for (const k of keys.slice(-MAX_DAYS)) buckets.set(k, []);
  }
  for (const r of rows) {
    const k = dayOf(r.timestamp);
    const bucket = buckets.get(k);
    if (bucket) bucket.push(r);
    else if (!range) buckets.set(k, [r]);
  }
  return [...buckets]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, rs]) => ({ day, totals: totals(rs, table), series: groupBy(rs, split, table, tz, repoOf) }));
}
