import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runControl } from '../../src/hooks/control-client.ts';

const CLIENT = path.join(import.meta.dirname, '..', '..', 'src', 'hooks', 'control-client.ts');
const TOKEN = 'tok-abc123';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function fake(handler: Handler): Promise<{ port: number; seen: { url?: string; token?: unknown; body: string; method?: string }[]; close: () => void }> {
  const seen: { url?: string; token?: unknown; body: string; method?: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, token: req.headers['x-crowsnest-token'], body, method: req.method });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { port, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

function dataDir(port: number | string): { dir: string; done: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowsnest-ctl-'));
  writeFileSync(path.join(dir, 'hook-token'), TOKEN);
  writeFileSync(path.join(dir, 'port'), String(port));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function run(port: number | string, stdin: Readable | string, postTimeoutMs?: number): Promise<string[]> {
  const d = dataDir(port);
  const out: string[] = [];
  try {
    await runControl(typeof stdin === 'string' ? Readable.from([Buffer.from(stdin)]) : stdin, { CROWSNEST_DATA_DIR: d.dir }, {
      write: (t) => out.push(t),
      postTimeoutMs,
    });
  } finally {
    d.done();
  }
  return out;
}

test('prints the output object on 200 and posts token + body to the control path', async () => {
  const output = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  const s = await fake((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ output })); });
  try {
    const out = await run(s.port, '{"hook_event_name":"PermissionRequest"}');
    assert.deepEqual(out, [JSON.stringify(output)]);
    assert.equal(s.seen[0]!.url, '/api/hooks/claude-code/control');
    assert.equal(s.seen[0]!.method, 'POST');
    assert.equal(s.seen[0]!.token, TOKEN);
    assert.equal(s.seen[0]!.body, '{"hook_event_name":"PermissionRequest"}');
  } finally { s.close(); }
});

for (const [name, handler] of [
  ['204', (_q, res) => { res.writeHead(204); res.end(); }],
  ['500', (_q, res) => { res.writeHead(500); res.end('{"output":{"a":1}}'); }],
  ['broken JSON', (_q, res) => { res.writeHead(200); res.end('{oops'); }],
  ['output not an object', (_q, res) => { res.writeHead(200); res.end('{"output":"x"}'); }],
  ['output array', (_q, res) => { res.writeHead(200); res.end('{"output":[1]}'); }],
  ['no output', (_q, res) => { res.writeHead(200); res.end('{}'); }],
] as [string, Handler][]) {
  test(`prints nothing on ${name}`, async () => {
    const s = await fake(handler);
    try { assert.deepEqual(await run(s.port, '{"a":1}'), []); } finally { s.close(); }
  });
}

test('prints nothing when the server is down or the port file is bad', async () => {
  const s = await fake((_q, res) => res.end());
  const port = s.port;
  s.close();
  assert.deepEqual(await run(port, '{"a":1}'), []);
  assert.deepEqual(await run('80@evil.com', '{"a":1}'), []);
});

test('does not post when stdin exceeds 1 MB', async () => {
  const s = await fake((_q, res) => { res.writeHead(200); res.end('{"output":{"a":1}}'); });
  try {
    assert.deepEqual(await run(s.port, 'x'.repeat(1024 * 1024 + 1)), []);
    assert.equal(s.seen.length, 0);
  } finally { s.close(); }
});

test('gives up when the server holds longer than the post timeout', async () => {
  const s = await fake(() => { /* never answers */ });
  try { assert.deepEqual(await run(s.port, '{"a":1}', 150), []); } finally { s.close(); }
});

test('as a process: prints the decision, exits 0, empty stderr', async () => {
  const s = await fake((_q, res) => { res.writeHead(200); res.end('{"output":{"decision":"block"}}'); });
  const d = dataDir(s.port);
  try {
    const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLIENT], {
        env: { ...process.env, CROWSNEST_DATA_DIR: d.dir }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      c.stdout.on('data', (x) => (stdout += x));
      c.stderr.on('data', (x) => (stderr += x));
      c.on('error', reject);
      c.on('close', (code) => resolve({ code, stdout, stderr }));
      c.stdin.end('{"hook_event_name":"Stop"}');
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '{"decision":"block"}');
    assert.equal(r.stderr, '');
  } finally { d.done(); s.close(); }
});
