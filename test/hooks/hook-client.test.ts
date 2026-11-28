import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type RunResult = { code: number | null; stdout: string; stderr: string; ms: number };

function runClient(dataDirPath: string, stdinPayload: string | null): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', 'src/hooks/hook-client.ts'],
      { env: { ...process.env, CROWSNEST_DATA_DIR: dataDirPath }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    if (stdinPayload !== null) child.stdin.end(stdinPayload);
    // stdinPayload === null: leave stdin open (it never closes)
  });
}

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'crowsnest-hook-'));
}

test('hook client exits 0 fast when server is down', async () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'hook-token'), 'tok');
    writeFileSync(path.join(dir, 'port'), '1'); // nothing listens on port 1
    const r = await runClient(dir, '{"hook_event_name":"Stop"}');
    assert.equal(r.code, 0);
    assert.ok(r.ms < 1000, `took ${r.ms} ms`);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook client exits 0 when token file missing', async () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'port'), '1');
    const r = await runClient(dir, '{"hook_event_name":"Stop"}');
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook client finishes within 1 s even if stdin never closes', async () => {
  const dir = tempDir();
  try {
    const r = await runClient(dir, null);
    assert.equal(r.code, 0);
    assert.ok(r.ms < 1500, `took ${r.ms} ms`);
    assert.equal(r.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook client posts payload with token', async () => {
  const dir = tempDir();
  const seen: { url?: string; method?: string; token?: string; ctype?: string; body: string } = { body: '' };
  const server = createServer((req, res) => {
    seen.url = req.url;
    seen.method = req.method;
    seen.token = req.headers['x-crowsnest-token'] as string;
    seen.ctype = req.headers['content-type'];
    req.on('data', (d) => (seen.body += d));
    req.on('end', () => {
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as { port: number };
    writeFileSync(path.join(dir, 'hook-token'), 'secret-token\n');
    writeFileSync(path.join(dir, 'port'), `${port}\n`);
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1', cwd: 'C:\\Dự án\\my app' });
    const r = await runClient(dir, payload);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, '/api/hooks/claude-code');
    assert.equal(seen.token, 'secret-token');
    assert.match(seen.ctype ?? '', /application\/json/);
    assert.equal(seen.body, payload);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
