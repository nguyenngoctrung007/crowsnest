import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attentionRank, compareAttention, gitLineText, needsAttention, parseFilter, shortenPath, statusParts, summarize, summaryParts,
} from '../../web/src/workspaceLogic.ts';

const s = (status: string, lastActivityAt: number | null = null) => ({ status, lastActivityAt });

test('attentionRank: waiting > conflict > working > idle > inactive', () => {
  assert.equal(attentionRank([s('working'), s('waiting_for_user')], false), 0);
  assert.equal(attentionRank([s('working')], true), 1);
  assert.equal(attentionRank([s('waiting_for_user')], true), 0);
  assert.equal(attentionRank([s('working'), s('idle')], false), 2);
  assert.equal(attentionRank([s('idle')], false), 3);
  assert.equal(attentionRank([s('unknown')], false), 3);
  assert.equal(attentionRank([s('ended')], false), 4);
  assert.equal(attentionRank([], false), 4);
  assert.equal(needsAttention(2), true);
  assert.equal(needsAttention(3), false);
});

test('compareAttention: rank, then recency, then main worktree, then name', () => {
  const rows = [
    { rank: 2, activity: 5, name: 'b' },
    { rank: 0, activity: 1, name: 'z' },
    { rank: 2, activity: 9, name: 'a' },
    { rank: 4, activity: 0, name: 'm', main: false },
    { rank: 4, activity: 0, name: 'x', main: true },
    { rank: 4, activity: 0, name: 'c', main: false },
  ];
  assert.deepEqual(rows.sort(compareAttention).map((r) => r.name), ['z', 'a', 'b', 'x', 'c', 'm']);
});

test('summaryParts hides zero parts and tones waiting/conflict', () => {
  const sum = summarize(3, 5, [s('working'), s('working'), s('waiting_for_user'), s('idle')], [{ level: 'high', workspaceIds: [] }, { level: 'info', workspaceIds: [] }]);
  assert.deepEqual(summaryParts(sum).map((p) => p.text), ['3 repo', '5 worktree', '2 đang làm', '1 chờ bạn', '⚠ 1 thư mục có 2+ session']);
  assert.deepEqual(summaryParts(sum).map((p) => p.tone), [null, null, null, 'waiting', 'conflict']);
  assert.deepEqual(summaryParts(summarize(1, 1, [s('idle')], [])).map((p) => p.text), ['1 repo', '1 worktree']);
  assert.deepEqual(summaryParts(summarize(0, 0, [], [])), []);
});

test('statusParts counts live statuses, zero dropped', () => {
  assert.deepEqual(statusParts([s('waiting_for_user'), s('working'), s('working'), s('idle'), s('ended')]).map((p) => p.text), ['1 chờ bạn', '2 đang làm', '1 rảnh']);
  assert.deepEqual(statusParts([s('ended')]), []);
});

test('shortenPath: ~ for home and middle ellipsis', () => {
  assert.equal(shortenPath('/home/ann/code/app'), '~/code/app');
  assert.equal(shortenPath('/Users/ann'), '~');
  assert.equal(shortenPath('C:\\Users\\ann\\Projects\\crowsnest'), '~\\Projects\\crowsnest');
  assert.equal(shortenPath('/srv/app'), '/srv/app');
  assert.equal(shortenPath('d:\\work\\a'), 'd:\\work\\a');
  const long = '/home/ann/code/clients/acme/services/billing/packages/invoices-api';
  const out = shortenPath(long, 40);
  assert.ok(out.startsWith('~/…/'), out);
  assert.ok(out.endsWith('invoices-api'), out);
  assert.ok(out.length <= 40, out);
  assert.equal(shortenPath('/opt/a/b/c/d/e/f/g/h', 8), '/…/f/g/h');
});

test('gitLineText: clean, dirty, ahead/behind, unknown', () => {
  const g = (branch: string | null, dirty: boolean | null, ahead: number | null = null, behind: number | null = null) => gitLineText({ branch, dirty, ahead, behind });
  assert.equal(g('main', false), '⎇ main · ✓ sạch');
  assert.equal(g('main', true, 2, 1), '⎇ main · ● có thay đổi · ↑2 ↓1');
  assert.equal(g('dev', false, 0, 3), '⎇ dev · ✓ sạch · ↓3');
  assert.equal(g('dev', null, 4, 0), '⎇ dev · ? chưa rõ · ↑4');
  assert.equal(g(null, null), '⎇ (không có nhánh) · ? chưa rõ');
});

test('parseFilter defaults to all', () => {
  assert.equal(parseFilter('attention'), 'attention');
  assert.equal(parseFilter('all'), 'all');
  assert.equal(parseFilter(null), 'all');
  assert.equal(parseFilter('junk'), 'all');
});
