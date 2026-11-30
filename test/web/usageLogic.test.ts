import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cacheRatio, compare, compareText, dayLabel, DEFAULT_RANGE, foldOther, formatPercent, niceTicks, parseRange,
  previousRange, rangeFor, share, tipAria, tipBox, tooltipFor, truncate,
} from '../../web/src/usageLogic.ts';

test('parseRange: only 7/14/30, else default', () => {
  assert.equal(parseRange('7'), 7);
  assert.equal(parseRange('30'), 30);
  assert.equal(parseRange('9'), DEFAULT_RANGE);
  assert.equal(parseRange(null), DEFAULT_RANGE);
  assert.equal(parseRange('abc'), DEFAULT_RANGE);
});

test('rangeFor / previousRange: whole local days, adjacent and same length', () => {
  const now = new Date(2026, 10, 30, 15, 20).getTime();
  const r = rangeFor(7, now);
  assert.equal(r.from, new Date(2026, 10, 24).getTime());
  assert.equal(r.to, now);
  const p = previousRange(7, now);
  assert.equal(p.from, new Date(2026, 10, 17).getTime());
  assert.equal(p.to, r.from);
  assert.equal(previousRange(14, now).to, rangeFor(14, now).from);
});

test('compare: percent, flat, and no previous period', () => {
  assert.deepEqual(compare(112, 100), { kind: 'up', pct: 12 });
  assert.deepEqual(compare(50, 100), { kind: 'down', pct: 50 });
  assert.equal(compare(100.2, 100).kind, 'flat');
  assert.equal(compare(10, 0).kind, 'none');
  assert.equal(compare(null, 5).kind, 'none');
  assert.equal(compare(5, null).kind, 'none');
  assert.equal(compareText({ kind: 'up', pct: 12 }), '▲ 12% so với kỳ trước');
  assert.equal(compareText({ kind: 'down', pct: 3 }), '▼ 3% so với kỳ trước');
  assert.equal(compareText({ kind: 'flat', pct: 0 }), '— như kỳ trước');
  assert.equal(compareText({ kind: 'none', pct: 0 }), 'chưa có kỳ trước');
});

test('cacheRatio and formatPercent', () => {
  assert.equal(cacheRatio({ input: 100, cacheWrite: 100, cacheRead: 800 }), 0.8);
  assert.equal(cacheRatio({ input: 0, cacheWrite: 0, cacheRead: 0 }), null);
  assert.equal(formatPercent(0.762), '76%');
  assert.equal(formatPercent(0.001), '<1%');
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(null), '—');
  assert.equal(share(1, 0), 0);
  assert.equal(share(1, 4), 0.25);
});

test('foldOther: top N, rest folded, shares sum to 1, zero rows dropped', () => {
  const g = (key: string, headline: number, costUsd: number | null) => ({ key, headline, costUsd });
  const rows = foldOther([g('a', 10, 1), g('b', 50, 5), g('z', 0, null), g('c', 30, null), g('d', 5, 0.5), g('e', 5, null)], 2);
  assert.deepEqual(rows.map((r) => r.key), ['b', 'c', 'Khác']);
  assert.equal(rows[2]!.headline, 20);
  assert.equal(rows[2]!.costUsd, 1.5);
  assert.equal(rows[2]!.other, true);
  assert.ok(Math.abs(rows.reduce((a, r) => a + r.share, 0) - 1) < 1e-9);
  assert.equal(foldOther([g('a', 1, null)], 6).length, 1);
  assert.equal(foldOther([g('a', 1, null), g('b', 1, null), g('c', 1, null)], 2)[2]!.costUsd, null);
  assert.deepEqual(foldOther([], 6), []);
});

test('niceTicks: round values, last tick covers max', () => {
  assert.deepEqual(niceTicks(1_000_000, 4), [250_000, 500_000, 750_000, 1_000_000]);
  assert.deepEqual(niceTicks(87, 4), [25, 50, 75, 100]);
  const t = niceTicks(3_400_000, 4);
  assert.ok(t.at(-1)! >= 3_400_000 && t.length <= 5);
  assert.deepEqual(niceTicks(0), [1]);
});

test('dayLabel: weekday + dd/mm', () => {
  assert.equal(dayLabel('2026-11-30'), 'T2 30/11');
  assert.equal(dayLabel('2026-11-29'), 'CN 29/11');
  assert.equal(dayLabel('nope'), 'nope');
});

test('tooltipFor: biggest first, zero groups omitted, aria summary', () => {
  const fmt = (n: number) => `${n}k`;
  const t = tooltipFor('2026-11-30', [10, 0, 30], ['a', 'b', 'c'], fmt);
  assert.equal(t.title, 'T2 30/11');
  assert.equal(t.total, '40k token');
  assert.deepEqual(t.lines.map((l) => l.label), ['c', 'a']);
  assert.equal(tipAria(t), 'T2 30/11: 40k token. c 30k, a 10k');
  const empty = tooltipFor('2026-11-30', [0], ['a'], fmt);
  assert.equal(empty.total, 'không có token');
  assert.equal(tipAria(empty), 'T2 30/11: không có token');
});

test('tipBox: flips left near the right edge and stays inside the chart', () => {
  const tip = tooltipFor('2026-11-30', [10, 30], ['a', 'b'], (n) => `${n}k`);
  const mid = tipBox(100, 20, 600, 10, tip);
  assert.ok(mid.x > 100);
  const edge = tipBox(590, 20, 600, 10, tip);
  assert.ok(edge.x + edge.w <= 600 && edge.x < 590);
  const tiny = tipBox(5, 4, 60, 10, tip);
  assert.ok(tiny.x >= 0);
  assert.equal(truncate('abcdef', 4), 'abc…');
});
