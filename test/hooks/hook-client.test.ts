import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer, type Socket } from 'node:net';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type RunResult = { code: number | null; stdout: string; stderr: string; ms: number };

const HOOKS_DIR = path.join(import.meta.dirname, '..', '..', 'src', 'hooks');
const CLIENT = path.join(HOOKS_DIR, 'hook-client.ts');

function runClient(dataDirPath: string, stdinPayload: string | null, script: string = CLIENT): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
      env: { ...process.env, CROWSNEST_DATA_DIR: dataDirPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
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

async function countingServer(): Promise<{ port: number; hits: () => number; close: () => void }> {
  let n = 0;
  const server = createServer((req, res) => {
    n++;
    req.resume();
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as { port: number }).port, hits: () => n, close: () => server.close() };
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
    assert.ok(r.ms < 1000, `took ${r.ms} ms`);
    assert.equal(r.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook client exits 0 within 1 s when server accepts but never responds', async () => {
  const dir = tempDir();
  const sockets: Socket[] = [];
  const server = createNetServer((sock) => {
    sockets.push(sock);
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as { port: number };
    writeFileSync(path.join(dir, 'hook-token'), 'tok');
    writeFileSync(path.join(dir, 'port'), String(port));
    const r = await runClient(dir, '{"hook_event_name":"Stop"}');
    assert.equal(r.code, 0);
    assert.ok(r.ms < 1000, `took ${r.ms} ms`);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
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

for (const bad of ['80@evil.com', '0', '65536', 'abc', '', '-1', '1.5', '8080/x']) {
  test(`hook client sends nothing for bad port value ${JSON.stringify(bad)}`, async () => {
    const dir = tempDir();
    const srv = await countingServer();
    try {
      writeFileSync(path.join(dir, 'hook-token'), 'tok');
      writeFileSync(path.join(dir, 'port'), bad);
      const r = await runClient(dir, '{"a":1}');
      assert.equal(r.code, 0);
      assert.equal(r.stdout, '');
      assert.equal(srv.hits(), 0);
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('hook client does not allow header injection via token', async () => {
  const dir = tempDir();
  const srv = await countingServer();
  try {
    writeFileSync(path.join(dir, 'hook-token'), 'abc\r\nX-Evil: 1');
    writeFileSync(path.join(dir, 'port'), String(srv.port));
    const r = await runClient(dir, '{"a":1}');
    assert.equal(r.code, 0);
    assert.equal(r.stderr, '');
    assert.equal(srv.hits(), 0);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook client still works when launched through a symlinked directory', async (t) => {
  const dir = tempDir();
  const link = path.join(dir, 'linked-hooks');
  try {
    try {
      symlinkSync(HOOKS_DIR, link, 'junction');
    } catch {
      t.skip('cannot create symlink/junction here');
      return;
    }
    const srv = await countingServer();
    try {
      writeFileSync(path.join(dir, 'hook-token'), 'tok');
      writeFileSync(path.join(dir, 'port'), String(srv.port));
      const r = await runClient(dir, '{"a":1}', path.join(link, 'hook-client.ts'));
      assert.equal(r.code, 0);
      assert.equal(srv.hits(), 1);
    } finally {
      srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
