// Pure display helpers (no DOM, no JSX) so they can be unit-tested under plain Node.

const UNITS: [number, string][] = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']];

// 1234 -> '1.2k', 1_200_000 -> '1.2M'. One decimal, trailing ".0" dropped.
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  let i = UNITS.findIndex(([size]) => abs >= size);
  if (i === -1) return String(Math.round(n));
  let tenths = Math.round(abs / (UNITS[i]![0] / 10)); // integer math avoids toFixed rounding surprises
  if (tenths >= 10_000 && i > 0) { i--; tenths = Math.round(abs / (UNITS[i]![0] / 10)); } // 999.95k rounds up to 1M
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return `${n < 0 ? '-' : ''}${whole}${frac === 0 ? '' : `.${frac}`}${UNITS[i]![1]}`;
}

// null (nothing could be priced) -> '—'; otherwise an estimate with a leading '~'.
export function formatCost(usd: number | null): string {
  return usd === null ? '—' : `~$${usd.toFixed(2)}`;
}

// Vietnamese relative time for a timestamp in the past.
export function relativeTime(ms: number, now: number): string {
  const diff = now - ms;
  if (diff < 45_000) return 'vừa xong';
  const min = Math.floor(diff / 60_000);
  if (min < 60) return `${Math.max(min, 1)} phút`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 24) return `${hours} giờ`;
  return `${Math.floor(diff / 86_400_000)} ngày`;
}

// 'claude-sonnet-5-5' -> 'sonnet 5.5', 'claude-3-5-sonnet-20241022' -> 'sonnet 3.5'.
// Unrecognised shapes are returned unchanged (the UI shows the full id in a tooltip anyway).
export function modelLabel(id: string | null): string {
  if (id === null || id === '') return '';
  if (!id.startsWith('claude-')) return id;
  const parts = id.slice('claude-'.length).replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '').split('-');
  const words = parts.filter((p) => !/^\d+$/.test(p));
  const nums = parts.filter((p) => /^\d+$/.test(p));
  if (words.length !== 1 || !/^[a-z]+$/.test(words[0]!) || nums.length > 3) return id;
  return nums.length === 0 ? words[0]! : `${words[0]} ${nums.join('.')}`;
}

// Last path segment for Windows or POSIX paths ('' for null/empty).
export function baseName(p: string | null): string {
  if (p === null) return '';
  const parts = p.split(/[\\/]+/).filter((s) => s !== '');
  return parts.at(-1) ?? '';
}

export function relativeAgo(ms: number, now: number): string {
  const t = relativeTime(ms, now);
  return t === 'vừa xong' ? t : `${t} trước`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${Number.isInteger(s) ? s : s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} phút ${Math.floor(s % 60)} s`;
  return `${Math.floor(m / 60)} giờ ${m % 60} phút`;
}

// Base names of paths; names that occur more than once get the parent directory appended.
export function uniqueLabels(paths: string[]): string[] {
  const base = paths.map((p) => baseName(p) || p);
  const count = new Map<string, number>();
  for (const b of base) count.set(b, (count.get(b) ?? 0) + 1);
  return paths.map((p, i) => {
    if (count.get(base[i]!)! < 2) return base[i]!;
    const segs = p.split(/[\\/]+/).filter((s) => s !== '');
    const parent = segs.length > 1 ? segs[segs.length - 2]! : '';
    return parent ? `${base[i]} (${parent})` : base[i]!;
  });
}
