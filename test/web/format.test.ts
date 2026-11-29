import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathKey, subPath, remoteHost, baseName, countRunningBySession, formatStamp, uniqueLabels, formatCost, formatDuration, formatTokens, modelFamily, modelLabel, relativeAgo, relativeTime } from '../../web/src/format.ts';

test('formatTokens', () => {
  const table: [number, string][] = [
    [0, '0'], [999, '999'], [1000, '1k'], [1234, '1.2k'], [45_000, '45k'], [999_949, '999.9k'],
    [999_950, '1M'], [1_000_000, '1M'], [1_200_000, '1.2M'], [12_345_678, '12.3M'], [2_500_000_000, '2.5B'],
  ];
  for (const [n, want] of table) assert.equal(formatTokens(n), want, String(n));
});

test('formatCost', () => {
  assert.equal(formatCost(null), '—');
  assert.equal(formatCost(4.1), '~$4.10');
  assert.equal(formatCost(0), '~$0.00');
  assert.equal(formatCost(12.345), '~$12.35');
});

test('relativeTime (Vietnamese)', () => {
  const now = 1_000_000_000_000;
  const table: [number, string][] = [
    [now, 'vừa xong'], [now - 30_000, 'vừa xong'], [now + 5000, 'vừa xong'],
    [now - 60_000, '1 phút'], [now - 120_000, '2 phút'], [now - 59 * 60_000, '59 phút'],
    [now - 3_600_000, '1 giờ'], [now - 5 * 3_600_000, '5 giờ'], [now - 26 * 3_600_000, '1 ngày'], [now - 3 * 86_400_000, '3 ngày'],
  ];
  for (const [ts, want] of table) assert.equal(relativeTime(ts, now), want, String(now - ts));
});

test('modelLabel shortens model ids', () => {
  const table: [string | null, string][] = [
    [null, ''], ['', ''],
    ['claude-sonnet-5-5', 'sonnet 5.5'], ['claude-opus-4', 'opus 4'], ['claude-opus-4-1-20250805', 'opus 4.1'],
    ['claude-3-5-sonnet-20241022', 'sonnet 3.5'], ['claude-haiku-4-5', 'haiku 4.5'], ['claude-opus-4-5[1m]', 'opus 4.5'],
    ['claude-fable', 'fable'], ['gpt-4o', 'gpt-4o'], ['<synthetic>', '<synthetic>'],
  ];
  for (const [id, want] of table) assert.equal(modelLabel(id), want, String(id));
});

test('baseName handles both separators and trailing slashes', () => {
  const table: [string | null, string][] = [
    [null, ''], ['', ''], ['C:\\Dự án\\my app', 'my app'], ['/home/me/proj/', 'proj'], ['c:\\', 'c:'], ['solo', 'solo'],
  ];
  for (const [p, want] of table) assert.equal(baseName(p), want, String(p));
});

test('relativeAgo appends "trước" except for "vừa xong"', () => {
  const now = 1_000_000_000_000;
  assert.equal(relativeAgo(now - 10_000, now), 'vừa xong');
  assert.equal(relativeAgo(now - 120_000, now), '2 phút trước');
});

test('formatDuration', () => {
  const table: [number, string][] = [[0, '0 ms'], [450, '450 ms'], [1500, '1.5 s'], [59_000, '59 s'], [61_000, '1 phút 1 s'], [3_600_000, '1 giờ 0 phút']];
  for (const [ms, want] of table) assert.equal(formatDuration(ms), want, String(ms));
});

test('uniqueLabels appends the parent dir only to duplicate base names', () => {
  assert.deepEqual(uniqueLabels(['C:\\a\\app', 'C:\\b\\app', 'C:\\a\\web']), ['app (a)', 'app (b)', 'web']);
  assert.deepEqual(uniqueLabels(['/x/app', '/x/app']), ['app (x)', 'app (x)']);
  assert.deepEqual(uniqueLabels([]), []);
});

test('uniqueLabels keeps adding path segments until labels are unique', () => {
  assert.deepEqual(uniqueLabels(['C:\\w\\a\\x\\app', 'C:\\w\\b\\x\\app']), ['app (a/x)', 'app (b/x)']);
  const l = uniqueLabels(['C:\\p\\one\\x\\app', 'C:\\p\\two\\x\\app', 'C:\\p\\two\\y\\app', 'C:\\q\\web']);
  assert.equal(new Set(l).size, l.length);
  assert.equal(l[3], 'web');
});

test('formatStamp gives local dd/MM HH:mm', () => {
  assert.equal(formatStamp(new Date(2026, 10, 28, 14, 5).getTime()), '28/11 14:05');
  assert.equal(formatStamp(new Date(2026, 0, 3, 9, 7).getTime()), '03/01 09:07');
});

test('modelFamily maps ids', () => {
  const table: [string | null, string][] = [
    ['claude-opus-5-5', 'opus'], ['claude-sonnet-5-5', 'sonnet'], ['claude-3-5-haiku-20241022', 'haiku'],
    ['claude-mythos-5-2', 'fable'], ['claude-fable-1', 'fable'], ['gpt-4', 'other'], ['', 'other'], [null, 'other'],
  ];
  for (const [id, want] of table) assert.equal(modelFamily(id), want, String(id));
});

test('remoteHost extracts the host of a git remote', () => {
  const table: [string | null, string][] = [
    [null, ''], ['', ''], ['https://github.com/acme/app.git', 'github.com'], ['https://user:tok@gitlab.com/a/b', 'gitlab.com'],
    ['git@github.com:acme/app.git', 'github.com'], ['ssh://git@host.example:2222/a/b.git', 'host.example'], ['/local/path/repo', ''],
    ['https://u:p@ss@host.io/x', 'host.io'], ['https://u:pa/ss@host.io/x', ''], ['https://host.io:8443/a/b', 'host.io'],
    ['ssh://git@[::1]:22/a/b', '[::1]'], ['https://[2001:db8::1]/a', '[2001:db8::1]'], ['https://host.io/a/b@x', ''], ['https://host.io', 'host.io'],
  ];
  for (const [url, want] of table) assert.equal(remoteHost(url), want, String(url));
});

test('countRunningBySession counts only running jobs per session', () => {
  const m = countRunningBySession([
    { sessionId: 'a', kind: 'subagent', status: 'running' },
    { sessionId: 'a', kind: 'subagent', status: 'running' },
    { sessionId: 'a', kind: 'background_command', status: 'running' },
    { sessionId: 'a', kind: 'subagent', status: 'succeeded' },
    { sessionId: 'b', kind: 'background_command', status: 'failed' },
    { sessionId: 'c', kind: 'background_command', status: 'running' },
  ]);
  assert.deepEqual(m.get('a'), { subagents: 2, commands: 1 });
  assert.deepEqual(m.get('c'), { subagents: 0, commands: 1 });
  assert.equal(m.has('b'), false);
});

const win = (p: string): string => p.replaceAll('/', String.fromCharCode(92)); // Windows separators

test('pathKey normalizes case and separators', () => {
  assert.equal(pathKey('C:/Work/Repo/'), pathKey(win('c:/work/repo')));
  assert.notEqual(pathKey('C:/Work/Repo'), pathKey('C:/Work/Repo2'));
});

test('subPath returns the part of cwd below root, or empty', () => {
  assert.equal(subPath(win('C:/Work/api'), win('C:/Work/api/packages/invoices')), 'packages/invoices');
  assert.equal(subPath('C:/work/API', win('c:/Work/api/Src')), 'Src');
  assert.equal(subPath('C:/Work/api', 'C:/Work/api'), '');
  assert.equal(subPath('C:/Work/api', 'C:/Work/api2/x'), '');
  assert.equal(subPath('C:/Work/api', null), '');
});
