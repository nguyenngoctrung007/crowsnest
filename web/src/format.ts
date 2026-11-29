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

// Base names of paths; names that occur more than once get parent directories appended, one more segment at a
// time, until the labels are unique (or the paths run out, e.g. the very same path listed twice).
export function uniqueLabels(paths: string[]): string[] {
  const segs = paths.map((p) => p.split(/[\\/]+/).filter((s) => s !== ''));
  const base = paths.map((p, i) => segs[i]!.at(-1) ?? p);
  const labels = [...base];
  const maxDepth = Math.max(0, ...segs.map((x) => x.length - 1));
  for (let k = 1; k <= maxDepth; k++) {
    const count = new Map<string, number>();
    for (const l of labels) count.set(l, (count.get(l) ?? 0) + 1);
    if ([...count.values()].every((n) => n < 2)) break;
    labels.forEach((l, i) => {
      if (count.get(l)! < 2) return;
      const parents = segs[i]!.slice(Math.max(0, segs[i]!.length - 1 - k), -1);
      if (parents.length) labels[i] = `${base[i]} (${parents.join('/')})`;
    });
  }
  return labels;
}

// Short local start stamp used to tell same-named sessions apart: '28/11 14:05'.
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  return `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export type ModelFamily = 'opus' | 'sonnet' | 'haiku' | 'fable' | 'other';

// 'claude-opus-5-5' -> 'opus'; 'claude-mythos-5-2' -> 'fable'; anything unrecognised (or null) -> 'other'.
export function modelFamily(id: string | null): ModelFamily {
  const s = (id ?? '').toLowerCase();
  if (s.includes('opus')) return 'opus';
  if (s.includes('sonnet')) return 'sonnet';
  if (s.includes('haiku')) return 'haiku';
  if (s.includes('mythos') || s.includes('fable')) return 'fable';
  return 'other';
}

// Host of a git remote URL ('https://github.com/a/b.git' or 'git@github.com:a/b.git' -> 'github.com'); '' if none
// or if the URL is ambiguous (e.g. an '@' after the first '/', which could be userinfo or path): never show userinfo.
export function remoteHost(url: string | null): string {
  if (!url) return '';
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^?#]*)/i.exec(url);
  if (!m) {
    const scp = /^[^/@\s:]+@([^:/\s@]+):/.exec(url);
    return scp ? scp[1]! : '';
  }
  const rest = m[1]!;
  const slash = rest.indexOf('/');
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  if (slash !== -1 && rest.indexOf('@', slash) !== -1 && !authority.includes('@')) return '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const host = hostPort.startsWith('[') ? (/^\[[0-9a-f:.]+\]/i.exec(hostPort)?.[0] ?? '') : hostPort.replace(/:\d*$/, '');
  return /[\s@]/.test(host) ? '' : host;
}

// Running jobs per session: subagents vs background commands. Sessions with none are absent from the map.
export function countRunningBySession(
  jobs: { sessionId: string; kind: string; status: string }[],
): Map<string, { subagents: number; commands: number }> {
  const m = new Map<string, { subagents: number; commands: number }>();
  for (const j of jobs) {
    if (j.status !== 'running') continue;
    const c = m.get(j.sessionId) ?? { subagents: 0, commands: 0 };
    if (j.kind === 'subagent') c.subagents++; else c.commands++;
    m.set(j.sessionId, c);
  }
  return m;
}

// Comparable form of a filesystem path: forward slashes, lower case, no trailing slash (Windows paths are case-insensitive).
export function pathKey(p: string): string {
  return p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
}

// The part of `cwd` below `root` ('packages/invoices'), in cwd's own case; '' when cwd is root, outside it, or null.
export function subPath(root: string, cwd: string | null): string {
  if (cwd === null) return '';
  const r = pathKey(root);
  const norm = cwd.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  if (!norm.toLowerCase().startsWith(`${r}/`)) return '';
  return norm.slice(r.length + 1);
}
