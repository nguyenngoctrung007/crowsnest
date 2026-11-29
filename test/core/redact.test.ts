import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, snippet } from '../../src/core/redact.ts';

const R = '[REDACTED]';
// Secrets are assembled at runtime so this file contains no literal key shapes.

test('redacts provider keys', () => {
  const cases: Array<[string, string]> = [
    ['key sk-ant-api03-' + 'AAAAbbbbCCCCddddEEEEffff', 'key ' + R],
    ['sk-proj-' + 'Qw3rTy7uIo9pAs1dFg5hJk2l', R],
    ['token ghp_' + 'a'.repeat(36) + ' end', 'token ' + R + ' end'],
    ['github_pat_' + '11ABCDEFG0' + 'x'.repeat(30), R],
    ['id AKIA' + 'ABCDEFGHIJKLMNOP' + ' done', 'id ' + R + ' done'],
    ['slack xoxb-' + '1234567890-abcdefghij', 'slack ' + R],
    ['jwt eyJ' + 'hbGciOiJIUzI1NiJ9' + '.eyJ' + 'zdWIiOiIxMjM0In0' + '.sig_part', 'jwt ' + R],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redact(input), expected, input);
  }
});

test('redacts key=value secrets', () => {
  assert.equal(redact('password=hunter2'), 'password=' + R);
  assert.equal(redact('TOKEN: abc123'), 'TOKEN: ' + R);
  assert.equal(redact('run --api-key abc now'), 'run --api-key ' + R + ' now');
  assert.equal(redact('Authorization: Bearer xyz'), 'Authorization: ' + R);
});

test('redacts PEM blocks', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\nabc123\n-----END RSA PRIVATE KEY-----';
  assert.equal(redact('before ' + pem + ' after'), 'before ' + R + ' after');
});

test('redacts long high-entropy strings but keeps sentences, SHAs and UUIDs', () => {
  const random40 = 'k7Qx2mZ9pL4vR8sT1nB6wY3hC5jF0dG7aE2uI9oM';
  assert.equal(random40.length, 40);
  assert.equal(redact('blob ' + random40), 'blob ' + R);

  const sentence = 'the quick brown fox jumps over the lazy dog ok';
  assert.equal(sentence.length, 46);
  assert.equal(redact(sentence), sentence);

  const sha = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(redact('commit ' + sha), 'commit ' + sha);

  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  assert.equal(redact('session ' + uuid), 'session ' + uuid);
});

test('snippet truncates to 150 after redaction', () => {
  const long = snippet('a'.repeat(400));
  assert.ok(long !== null);
  assert.equal(long.length, 150);
  assert.ok(long.endsWith('…'));
  assert.equal(snippet(null), null);
  assert.equal(snippet(undefined), null);
  assert.equal(snippet('  a \n b '), 'a b');
});

// Helper: the secret starts `before` chars before the 150-char cut in the ORIGINAL text, so the cut falls inside
// the secret span (before >= 2 secret chars precede it) and at least one secret char follows it.
function straddle(secret: string, before: number): { text: string; secretStart: number } {
  const lead = 'x'.repeat(149 - before - 1) + ' ';
  const text = lead + secret;
  assert.ok(lead.length + before === 149 && text.length > 150 && lead.length + secret.length > 150);
  return { text, secretStart: lead.length };
}

test('secret straddling the cut is still redacted', () => {
  const secret = 'ghp_' + 'b'.repeat(36);
  const { text } = straddle(secret, 6); // cut falls 6 chars into the secret
  const out = snippet(text);
  assert.ok(out !== null);
  for (const frag of ['ghp', 'gh', 'bb']) assert.ok(!out.includes(frag), frag);
  assert.ok(out.length <= 150);
});

// ---- Fix round 1 ----
const hv = 'hunter' + '2';

test('redacts quoted and JSON values, keeping the key', () => {
  assert.equal(redact('{"password": "' + hv + '"}'), '{"password": ' + R + '}');
  assert.equal(redact('{"api_key":"abcd1234efgh"}'), '{"api_key":' + R + '}');
  assert.equal(redact('password="my secret pass"'), 'password=' + R);
  assert.equal(redact("password: 'abc def'"), 'password: ' + R);
  assert.equal(redact('DB_PASSWORD = "x y"'), 'DB_PASSWORD = ' + R);
  assert.equal(redact('--token "abc def" next'), '--token ' + R + ' next');
  assert.equal(redact('password="a \\" b c" tail'), 'password=' + R + ' tail');
  assert.equal(redact('password="unterminated secret'), 'password=' + R);
});

test('redacts embedded key names', () => {
  for (const k of ['accessToken', 'secretKey', 'authToken', 'apiToken', 'clientSecret', 'mypassword', 'DB_PASSWORD', 'auth', 'x-auth', 'auth_token']) {
    assert.equal(redact(k + '=abc123XYZ'), k + '=' + R, k);
  }
  assert.equal(redact('x-api-key: abc123'), 'x-api-key: ' + R);
  assert.equal(redact('PASSWORD=abc'), 'PASSWORD=' + R);
  assert.equal(redact('Api-Key: abc'), 'Api-Key: ' + R);
});

test('does not redact prose that merely contains key substrings', () => {
  for (const s of ['author: Jane', 'tokenize(text)', 'the password is required', 'authority = none']) {
    assert.equal(redact(s), s, s);
  }
});

test('redacts Authorization header values to end of line', () => {
  assert.equal(redact('Authorization: Basic dXNlcjpwYXNz\nnext'), 'Authorization: ' + R + '\nnext');
  assert.equal(redact('Authorization: Bearer x'), 'Authorization: ' + R);
  assert.equal(redact('Authorization: Token x y z'), 'Authorization: ' + R);
});

test('unquoted values end only at whitespace or quotes; & ends in URLs', () => {
  assert.equal(redact('password=ab;cdef12'), 'password=' + R);
  assert.equal(redact('password=ab,cd&ef rest'), 'password=' + R + ' rest');
  assert.equal(redact('https://x/?token=abc&page=2'), 'https://x/?token=' + R + '&page=2');
  assert.equal(redact('https://x/?a=1&token=abc&page=2'), 'https://x/?a=1&token=' + R + '&page=2');
});

test('redacts URL credentials', () => {
  assert.equal(redact('postgres://user:' + hv + '@db/x'), 'postgres://user:' + R + '@db/x');
});

test('hex in key=value position is always redacted; bare hex is kept', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(redact('token=' + sha), 'token=' + R);
  assert.equal(redact('"secret": "' + sha + '"'), '"secret": ' + R);
  assert.equal(redact('commit ' + sha), 'commit ' + sha);
});

test('orphan PEM header redacts to end of text', () => {
  assert.equal(redact('a -----BEGIN PRIVATE KEY-----\nMIIE\nmore'), 'a ' + R);
  assert.equal(redact('-----BEGIN OPENSSH PRIVATE KEY-----'), R);
});

test('file paths are judged per segment, not as one token', () => {
  const real = 'bash "C:/Users/someone/.claude/plugins/cache/anthropic-plugin-directory/superpowers/7.0.2-22f0b463e7a5/skills/brainstorming/scripts/start-server.sh"';
  assert.equal(redact(real), real);
  const rnd = 'aB3xK9mQ2wR7tY5uI1oP8sD4fG6hJ0lZ+cVnM2b';
  assert.equal(redact(`/home/u/${rnd}/x.txt`), `/home/u/${R}/x.txt`);
  assert.equal(redact(`/home/u/${rnd}/deep/file`), `/home/u/${R}/deep/file`);
});

// This test exists to catch ReDoS, where a pathological pattern takes seconds or worse. The budget is generous
// (2 s) so ordinary CPU contention from parallel test files cannot fail it.
const BUDGET_MS = 2000;

test('adversarial 1 MB input redacts quickly', () => {
  const inputs = [
    '-----BEGIN RSA PRIVATE KEY----- '.repeat(Math.ceil(1_000_000 / 32)),
    'password '.repeat(111_112),
    'password="'.repeat(100_000),
    'a.b-c_'.repeat(170_000),
    'x='.repeat(500_000),
    'a'.repeat(1_000_000),
    ' '.repeat(1_000_000) + 'password',
  ];
  for (const input of inputs) {
    const t0 = performance.now();
    redact(input);
    const ms = performance.now() - t0;
    assert.ok(ms < BUDGET_MS, `took ${ms}ms for ${input.slice(0, 12)}`);
  }
});

test('snippet bounds input to 64 KiB before redacting', () => {
  const t0 = performance.now();
  const out = snippet('password '.repeat(200_000));
  assert.ok(performance.now() - t0 < BUDGET_MS);
  assert.ok(out !== null && out.length <= 150);
  const tail = snippet(' '.repeat(65_000) + 'ghp_' + 'c'.repeat(36) + ' end');
  assert.ok(tail !== null && !tail.includes('ghp') && !tail.includes('ccc'));
  const cut = snippet(' '.repeat(65_530) + ' ghp_' + 'c'.repeat(36));
  assert.ok(cut !== null && !cut.includes('gh') && !cut.includes('cc'));
});

test('provider shapes: AWS temp, Stripe, Google', () => {
  const cases: Array<[string, string]> = [
    ['ASIA' + 'ABCDEFGHIJKLMNOP', R],
    ['sk_' + 'live_' + 'a1B2c3D4e5F6g7H8', R],
    ['sk_' + 'test_' + 'a1B2c3D4e5F6g7H8', R],
    ['rk_' + 'live_' + 'a1B2c3D4e5F6g7H8', R],
    ['rk_' + 'test_' + 'a1B2c3D4e5F6g7H8', R],
    ['k AIza' + 'SyA-1234567890abcdefghijklmnopqrstu', 'k ' + R],
  ];
  for (const [i, e] of cases) assert.equal(redact(i), e, i);
});

test('snippet truncation never leaves a lone surrogate', () => {
  const out = snippet('a'.repeat(148) + '😀' + 'b'.repeat(20));
  assert.ok(out !== null);
  assert.equal(out, 'a'.repeat(148) + '…');
  assert.ok(!/[\ud800-\udbff]…$/.test(out));
});

test('secret straddling the cut leaves no prefix, even mid-secret', () => {
  const cases: [string, number, string[]][] = [
    ['AKIA' + 'ABCDEFGHIJKLMNOP', 10, ['AKI', 'ABC', 'AK']],
    ['ghp_' + 'b'.repeat(36), 3, ['gh', 'bb']],
    ['password=' + 'secretvalue123', 12, ['secretv', 'secr']],
  ];
  for (const [secret, before, frags] of cases) {
    const { text, secretStart } = straddle(secret, before);
    assert.ok(secretStart + before === 149); // 149 = chars kept before the ellipsis
    const out = snippet(text);
    assert.ok(out !== null && out.length <= 150, secret);
    for (const f of frags) assert.ok(!out.includes(f), `${secret}: ${f} in ${out.slice(-40)}`);
  }
});

test('a bare secret containing a few slashes (AWS secret key shape) is still redacted whole', () => {
  const key = 'wJalrXUtnFEMI' + '/K7MDENG/' + 'bPxRfiCYEXAMPLEKEY9q';
  assert.equal(redact(`secret is ${key} ok`), 'secret is [REDACTED] ok');
});
