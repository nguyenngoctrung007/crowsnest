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

test('secret straddling the cut is still redacted', () => {
  const out = snippet('x'.repeat(140) + ' ghp_' + 'b'.repeat(36));
  assert.ok(out !== null);
  assert.ok(!out.includes('ghp_'));
  assert.ok(out.length <= 150);
});
