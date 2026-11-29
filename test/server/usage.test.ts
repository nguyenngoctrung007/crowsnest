import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Usage } from '../../src/core/model.ts';
import { loadPricing, priceFor, type Price } from '../../src/server/pricing.ts';
import { activityBuckets, burnRate, dayBreakdown, groupBy, repoResolver, totals } from '../../src/server/usage.ts';

const PRICE: Price = { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 }; // USD per 1M tokens
const table: Record<string, Price> = { 'model-a': PRICE };

type Row = Usage & { workspaceId: string | null };

function row(over: Partial<Row> = {}): Row {
  return {
    messageId: 'm', sessionId: 's1', jobId: null, model: 'model-a', timestamp: 0,
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0,
    workspaceId: 'C:\\repo', ...over,
  };
}

test('headline excludes cacheRead and thinking', () => {
  const t = totals([row({ inputTokens: 100, outputTokens: 20, cacheCreationTokens: 30, cacheReadTokens: 999, thinkingTokens: 7 })], table);
  assert.equal(t.headline, 150);
  assert.equal(t.input, 100);
  assert.equal(t.output, 20);
  assert.equal(t.cacheWrite, 30);
  assert.equal(t.cacheRead, 999);
  assert.equal(t.thinking, 7);
});

test('cost uses all four rates', () => {
  // 1M of each kind: 10 + 50 + 12.5 + 1 = 73.5 USD
  const t = totals([row({
    inputTokens: 1_000_000, outputTokens: 1_000_000, cacheCreationTokens: 1_000_000, cacheReadTokens: 1_000_000,
  })], table);
  assert.equal(t.costUsd, 73.5);
  assert.equal(t.unpricedTokens, 0);
});

test('unknown model counted as unpriced', () => {
  const t = totals([
    row({ inputTokens: 1_000_000 }),
    row({ model: 'mystery-9', inputTokens: 400, outputTokens: 100, cacheCreationTokens: 50, cacheReadTokens: 5000 }),
    row({ model: null, inputTokens: 25 }),
  ], table);
  assert.equal(t.costUsd, 10); // only the priced row contributes
  assert.equal(t.unpricedTokens, 575); // headline tokens of unpriced rows: 400+100+50 and 25
  assert.equal(t.headline, 1_000_000 + 550 + 25);
});

test('cost is null when no row is priced', () => {
  const t = totals([row({ model: 'mystery-9', inputTokens: 10 })], table);
  assert.equal(t.costUsd, null);
  assert.equal(t.unpricedTokens, 10);
});

test('group by day uses local timezone boundary', () => {
  const tz = 'Asia/Ho_Chi_Minh'; // UTC+7, no DST
  const lateEvening = Date.UTC(2026, 10, 28, 16, 30); // 2026-11-28 23:30 local
  const shortlyAfterMidnight = Date.UTC(2026, 10, 28, 17, 30); // 2026-11-29 00:30 local
  const groups = groupBy([
    row({ timestamp: lateEvening, inputTokens: 1 }),
    row({ timestamp: shortlyAfterMidnight, inputTokens: 2 }),
  ], 'day', table, tz);
  assert.deepEqual(groups.map((g) => g.key), ['2026-11-28', '2026-11-29']);
  assert.equal(groups[0].totals.headline, 1);
  assert.equal(groups[1].totals.headline, 2);
});

test('group by workspace and model', () => {
  const rows = [
    row({ workspaceId: 'C:\\a', inputTokens: 5 }),
    row({ workspaceId: 'C:\\a', inputTokens: 5 }),
    row({ workspaceId: null, inputTokens: 3 }),
  ];
  const byWs = groupBy(rows, 'workspace', table);
  assert.equal(byWs.find((g) => g.key === 'C:\\a')?.totals.headline, 10);
  assert.equal(byWs.reduce((n, g) => n + g.totals.headline, 0), 13);
  const byModel = groupBy(rows, 'model', table);
  assert.equal(byModel.length, 1);
  assert.equal(byModel[0].totals.headline, 13);
});

test('burn rate over last hour', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0);
  const rows = [
    row({ timestamp: now - 3_600_000 - 1, inputTokens: 1000 }), // outside window
    row({ timestamp: now - 1_800_000, inputTokens: 300, outputTokens: 100, cacheReadTokens: 9999 }), // inside
    row({ timestamp: now - 60_000, cacheCreationTokens: 600 }), // inside
  ];
  assert.equal(burnRate(rows, now), 1000);
  // half-hour window only holds the 600-token row: 600 tokens in 0.5h = 1200 per hour
  assert.equal(burnRate(rows, now, 1_800_000), 1200);
});

test('prefix price match', () => {
  const t: Record<string, Price> = {
    'claude-opus-5': PRICE,
    'claude-opus-5-1': { ...PRICE, input: 99 },
    'claude-opus': { ...PRICE, input: 1 },
  };
  assert.equal(priceFor('claude-opus-5', t), PRICE); // exact key wins
  assert.equal(priceFor('claude-opus-5-1-20261101', t)?.input, 99); // longest prefix wins
  assert.equal(priceFor('claude-opus-5-20261101', t), PRICE); // shorter prefix
  assert.equal(priceFor('claude-opus-4', t), null); // no version boundary: '-4' is not a date or [..] suffix
  assert.equal(priceFor('gpt-x', t), null);
  assert.equal(priceFor(null, t), null);
});

test('prefix price match requires a version boundary (date suffix or [..] tag)', () => {
  const t = loadPricing(fileURLToPath(new URL('../../data/pricing.json', import.meta.url)));
  assert.equal(priceFor('claude-opus-5-5[1m]', t), t['claude-opus-5-5']);
  assert.equal(priceFor('claude-opus-5-6', t), null);
  assert.equal(priceFor('claude-opus-5-6-20270101', t), null);
  assert.equal(priceFor('claude-haiku-4-5-20251001', t), t['claude-haiku-4-5']);
  assert.equal(priceFor('claude-opus-5-20261101', t), t['claude-opus-5']);
  assert.equal(priceFor('claude-opus-5[1m]', t), t['claude-opus-5']);
  assert.equal(priceFor('claude-opus-5-20x', t), null);
  assert.equal(priceFor('claude-opus-5x', t), null);
});

test('loadPricing reads the models map', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cn-pricing-'));
  try {
    const file = path.join(dir, 'pricing.json');
    writeFileSync(file, JSON.stringify({ _source: 'x', _updated: null, models: { 'model-a': PRICE } }));
    assert.deepEqual(loadPricing(file), { 'model-a': PRICE });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadPricing rejects entry with missing rate', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cn-pricing-'));
  try {
    const file = path.join(dir, 'pricing.json');
    const { cacheRead: _omitted, ...partial } = PRICE;
    writeFileSync(file, JSON.stringify({ models: { 'model-a': partial } }));
    assert.throws(() => loadPricing(file), (err: unknown) =>
      err instanceof Error && err.message.includes('model-a'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadPricing rejects negative or non-numeric rates', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cn-pricing-'));
  try {
    const file = path.join(dir, 'pricing.json');
    for (const bad of [{ ...PRICE, output: -1 }, { ...PRICE, input: '10' }, { ...PRICE, cacheWrite: null }]) {
      writeFileSync(file, JSON.stringify({ models: { 'model-a': bad } }));
      assert.throws(() => loadPricing(file), /model-a/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('burnRate rejects non-positive window', () => {
  assert.throws(() => burnRate([], 0, 0), RangeError);
  assert.throws(() => burnRate([], 0, -1), RangeError);
  assert.throws(() => burnRate([], 0, Number.NaN), RangeError);
});

test('group by session', () => {
  const groups = groupBy([
    row({ sessionId: 's2', inputTokens: 4 }),
    row({ sessionId: 's1', inputTokens: 1 }),
    row({ sessionId: 's1', inputTokens: 2 }),
  ], 'session', table);
  assert.deepEqual(groups.map((g) => [g.key, g.totals.headline]), [['s2', 4], ['s1', 3]]);
});

test('group by model separates models', () => {
  const groups = groupBy([
    row({ model: 'model-a', inputTokens: 5 }),
    row({ model: 'model-b', inputTokens: 7 }),
    row({ model: 'model-a', inputTokens: 5 }),
  ], 'model', table);
  assert.deepEqual(groups.map((g) => [g.key, g.totals.headline]), [['model-a', 10], ['model-b', 7]]);
});

test('ordering ties broken by key', () => {
  const groups = groupBy([
    row({ workspaceId: 'C:\\b', inputTokens: 5 }),
    row({ workspaceId: 'C:\\a', inputTokens: 5 }),
  ], 'workspace', table);
  assert.deepEqual(groups.map((g) => g.key), ['C:\\a', 'C:\\b']);
});

test('dayBreakdown buckets by day in the given zone and splits each day', () => {
  const rows = [
    row({ timestamp: Date.parse('2026-01-01T23:30:00Z'), model: 'model-a', inputTokens: 5, workspaceId: 'w1' }),
    row({ timestamp: Date.parse('2026-01-02T00:30:00Z'), model: 'model-b', inputTokens: 7, workspaceId: 'w2' }),
    row({ timestamp: Date.parse('2026-01-02T01:00:00Z'), model: 'model-a', inputTokens: 9, workspaceId: 'w1' }),
  ];
  const utc = dayBreakdown(rows, 'model', table, 'UTC');
  assert.deepEqual(utc.map((d) => d.day), ['2026-01-01', '2026-01-02']);
  assert.equal(utc[1]!.totals.headline, 16);
  assert.deepEqual(utc[1]!.series.map((s) => [s.key, s.totals.headline]), [['model-a', 9], ['model-b', 7]]);
  // +07:00 moves the first row into the 2nd
  const vn = dayBreakdown(rows, 'workspace', table, 'Asia/Ho_Chi_Minh');
  assert.deepEqual(vn.map((d) => [d.day, d.totals.headline]), [['2026-01-02', 21]]);
  assert.deepEqual(vn[0]!.series.map((s) => s.key), ['w1', 'w2']);
  assert.deepEqual(dayBreakdown([], 'model', table, 'UTC'), []);
});

test('dayBreakdown fills empty days in [from, to) with zero totals and empty series', () => {
  const rows = [row({ timestamp: Date.parse('2026-01-03T10:00:00Z'), model: 'model-a', inputTokens: 5 })];
  const from = Date.parse('2026-01-01T12:00:00Z');
  const to = Date.parse('2026-01-05T00:00:00Z');
  const days = dayBreakdown(rows, 'model', table, 'UTC', { from, to });
  assert.deepEqual(days.map((d) => d.day), ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']);
  assert.deepEqual(days.map((d) => d.totals.headline), [0, 0, 5, 0]);
  assert.deepEqual(days[0]!.series, []);
  assert.equal(days[0]!.totals.costUsd, null);
  // zone shift: the same window in +07:00 ends on the local day of `to - 1`
  const vn = dayBreakdown([], 'model', table, 'Asia/Ho_Chi_Minh', { from, to });
  assert.deepEqual(vn.map((d) => d.day), ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05']);
  // capped at 400 days (the newest ones)
  const long = dayBreakdown([], 'model', table, 'UTC', { from: 0, to: 1000 * 86_400_000 });
  assert.equal(long.length, 400);
  assert.equal(long.at(-1)!.day, '1972-09-26');
});

test('group by repo folds a subfolder workspace into its repo root; keys fall back to path then id', () => {
  const ws = (id: string, p: string, repoRoot: string | null) => ({ id, path: p, repoRoot, remoteUrl: null, isWorktree: false,
    branch: null, dirty: null, ahead: null, behind: null, lastCheckedAt: null });
  const repoOf = repoResolver([
    ws('c:\\r', 'C:\\R', 'C:\\R'),
    ws('c:\\r\\sources\\api', 'C:\\R\\sources\\api', 'C:\\R'),
    ws('c:\\plain', 'C:\\Plain', null),
  ]);
  const rows = [
    row({ workspaceId: 'c:\\r', inputTokens: 1 }),
    row({ workspaceId: 'c:\\r\\sources\\api', inputTokens: 2 }),
    row({ workspaceId: 'c:\\plain', inputTokens: 4 }),
    row({ workspaceId: 'c:\\unknown', inputTokens: 8 }),
    row({ workspaceId: null, inputTokens: 16 }),
  ];
  const g = groupBy(rows, 'repo', table, undefined, repoOf);
  assert.deepEqual(g.map((x) => [x.key, x.totals.headline]),
    [['(none)', 16], ['c:\\unknown', 8], ['c:\\plain', 4], ['c:\\r', 3]]);
  assert.equal(groupBy(rows, 'workspace', table).length, 5, 'split=workspace unchanged');
  assert.equal(dayBreakdown(rows, 'repo', table, 'UTC', undefined, repoOf)[0]!.series.length, 4);
});

test('activityBuckets places rows into 5-minute buckets, oldest first', () => {
  const now = 10_000_000_000;
  const rows = [
    row({ timestamp: now - 60_000, inputTokens: 1 }), // 1 min ago -> newest bucket
    row({ timestamp: now - 7 * 60_000, outputTokens: 2 }), // 7 min ago -> second newest
    row({ timestamp: now - 59 * 60_000, cacheCreationTokens: 4 }), // 59 min ago -> oldest bucket
  ];
  const b = activityBuckets(rows, now);
  assert.equal(b.length, 12);
  assert.equal(b[11], 1);
  assert.equal(b[10], 2);
  assert.equal(b[0], 4);
  assert.equal(b.reduce((a, x) => a + x, 0), 7);
});

test('activityBuckets ignores rows older than the window and in the future', () => {
  const now = 10_000_000_000;
  const rows = [
    row({ timestamp: now - 60 * 60_000, inputTokens: 100 }), // exactly one hour old: outside (now - 1h, now]
    row({ timestamp: now - 2 * 60 * 60_000, inputTokens: 100 }),
    row({ timestamp: now + 1, inputTokens: 100 }),
    row({ timestamp: now, inputTokens: 5 }), // now itself is inside
  ];
  const b = activityBuckets(rows, now);
  assert.equal(b.reduce((a, x) => a + x, 0), 5);
  assert.equal(b[11], 5);
});

test('activityBuckets excludes cacheRead', () => {
  const now = 10_000_000_000;
  const b = activityBuckets([row({ timestamp: now - 1000, inputTokens: 10, outputTokens: 20, cacheCreationTokens: 30, cacheReadTokens: 999, thinkingTokens: 7 })], now);
  assert.equal(b[11], 60);
});

test('activityBuckets returns zeros for no rows', () => {
  const b = activityBuckets([], 10_000_000_000);
  assert.deepEqual(b, new Array(12).fill(0));
});
