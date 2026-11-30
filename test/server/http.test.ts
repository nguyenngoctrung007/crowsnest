import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer, type ServerOptions } from '../../src/server/http.ts';
import { loadOrCreateHookToken } from '../../src/server/security.ts';
import { Store } from '../../src/server/store/store.ts';
import type { Collector, CollectorRecord, CollectorSink } from '../../src/core/ports.ts';
import type { Job, Session, TimelineEvent, Usage, Workspace } from '../../src/core/model.ts';

const TOKEN = 'a'.repeat(64);
const HOOK_FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'hooks', 'stop.json');
const SECRET_PATH = 'C:\\Users\\Người dùng\\secret dir\\tasks\\j1.output';

const session = (o: Partial<Session> = {}): Session => ({
  id: 's1', agentKind: 'claude-code', agentVersion: '2.0.0', mode: 'interactive', cwd: 'C:\\Dự án\\my app',
  workspaceId: 'c:\\dự án\\my app', name: null, entrypoint: 'cli', pid: 42, status: 'working', statusSource: 'hook',
  waitingReason: null, startedAt: Date.now() - 60_000, lastActivityAt: Date.now(), endedAt: null, model: 'claude-opus-4', ...o });
const job = (o: Partial<Job> = {}): Job => ({
  id: 'j1', sessionId: 's1', kind: 'background_command', description: 'npm test', status: 'running', exitCode: null,
  startedAt: Date.now() - 1000, endedAt: null, outputRef: SECRET_PATH, ...o });
const usage = (o: Partial<Usage> = {}): Usage => ({
  messageId: 'm1', sessionId: 's1', jobId: null, model: 'claude-opus-4', timestamp: Date.now() - 1000, inputTokens: 10,
  outputTokens: 20, cacheCreationTokens: 30, cacheReadTokens: 40, thinkingTokens: 5, ...o });
const event = (o: Partial<TimelineEvent> = {}): TimelineEvent => ({
  id: 'e1', sessionId: 's1', jobId: null, timestamp: 1000, type: 'tool_call', toolName: 'Bash', durationMs: null,
  snippet: 'ls', detailRef: 'C:\\Users\\Người dùng\\.claude\\projects\\x.jsonl#12', ...o });
const workspace = (o: Partial<Workspace> = {}): Workspace => ({
  id: 'c:\\dự án\\my app', path: 'C:\\Dự án\\my app', repoRoot: 'C:\\Dự án\\my app', remoteUrl: null, isWorktree: false,
  branch: 'main', dirty: false, ahead: 0, behind: 0, lastCheckedAt: 1, ...o });

class FakeCollector implements Collector {
  hooks: Array<{ agentKind: string; payload: unknown }> = [];
  outputCalls: Array<{ ref: string; maxBytes: number }> = [];
  detailCalls: string[] = [];
  failOutput = false;
  throwOnHook = false;
  async start(_sink: CollectorSink): Promise<void> {}
  async stop(): Promise<void> {}
  ingestHook(agentKind: string, payload: unknown): void {
    this.hooks.push({ agentKind, payload });
    if (this.throwOnHook) throw new Error(`boom at ${SECRET_PATH}`);
  }
  async readJobOutput(ref: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null> {
    this.outputCalls.push({ ref, maxBytes });
    if (this.failOutput) throw new Error(`ENOENT: no such file, open '${ref}'`);
    return ref === SECRET_PATH ? { text: 'PASS 3 tests', truncated: false } : null;
  }
  async readEventDetail(ref: string): Promise<string | null> {
    this.detailCalls.push(ref);
    return 'full tool input';
  }
}

interface Ctx {
  url: string; port: number; store: Store; collector: FakeCollector; webRoot: string;
  publish(records: CollectorRecord[]): void; close(): Promise<void>;
}

async function setup(o: Partial<ServerOptions> = {}): Promise<Ctx> {
  const base = mkdtempSync(path.join(tmpdir(), 'crowsnest-http-'));
  const webRoot = path.join(base, 'web root ở đây');
  mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>Crow</title>');
  writeFileSync(path.join(webRoot, 'assets', 'app-1.js'), 'console.log(1)');
  writeFileSync(path.join(webRoot, 'assets', 'app-1.css'), 'body{}');
  writeFileSync(path.join(base, 'package.json'), '{"secret":true}');
  writeFileSync(path.join(base, 'secret.txt'), 'top secret');
  const store = Store.open(':memory:');
  const collector = new FakeCollector();
  const srv = await startServer({ port: 0, store, collector, pricing: { 'claude-opus-4': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } },
    webRoot, hookToken: TOKEN, ...o });
  return {
    url: srv.url, port: srv.port, store, collector, webRoot, publish: srv.publish,
    close: async () => { await srv.close(); store.close(); rmSync(base, { recursive: true, force: true }); },
  };
}

interface Res { status: number; headers: IncomingHttpHeaders; body: string }

function send(port: number, p: string, o: { method?: string; headers?: Record<string, string | number>; body?: string | Buffer } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: p, method: o.method ?? 'GET', agent: false, setHost: false,
      headers: { host: `127.0.0.1:${port}`, ...o.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

const json = (r: Res): any => JSON.parse(r.body);
const hookHeaders = (o: Record<string, string | number> = {}) => ({ 'content-type': 'application/json', 'x-crowsnest-token': TOKEN, ...o });
const tick = () => new Promise((r) => setImmediate(r));

test('GET /api/health identifies Crow\'s Nest and keeps the API security checks', async () => {
  const c = await setup({ version: '9.8.7' });
  try {
    const r = await send(c.port, '/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(json(r), { app: 'crowsnest', version: '9.8.7' });
    assert.equal((await send(c.port, '/api/health', { headers: { host: `evil.example:${c.port}` } })).status, 421);
    assert.equal((await send(c.port, '/api/health', { headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await send(c.port, '/api/health', { method: 'POST' })).status, 405);
  } finally { await c.close(); }
});

test('binds to 127.0.0.1 only', async () => {
  const c = await setup();
  try {
    assert.match(c.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(c.url, `http://127.0.0.1:${c.port}`);
    assert.equal((await send(c.port, '/api/overview')).status, 200);
    const err = await new Promise<Error | null>((resolve) => {
      const s = connect({ host: '::1', port: c.port });
      s.on('connect', () => { s.destroy(); resolve(null); });
      s.on('error', (e) => resolve(e));
    });
    assert.ok(err, 'must not accept connections on ::1');
  } finally { await c.close(); }
});

test('rejects foreign Host header', async () => {
  const c = await setup();
  try {
    for (const host of [`evil.example:${c.port}`, `127.0.0.1:${c.port + 1}`, '127.0.0.1', `127.0.0.1.evil:${c.port}`]) {
      const r = await send(c.port, '/api/overview', { headers: { host } });
      assert.equal(r.status, 421, host);
      assert.deepEqual(json(r), { error: 'misdirected request' });
    }
    assert.equal((await send(c.port, '/index.html', { headers: { host: `evil.example:${c.port}` } })).status, 421);
    assert.equal((await send(c.port, '/api/overview', { headers: { host: `LocalHost:${c.port}` } })).status, 200);
  } finally { await c.close(); }
});

test('rejects foreign Origin and cross-site fetches', async () => {
  const c = await setup();
  try {
    assert.equal((await send(c.port, '/api/overview', { headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await send(c.port, '/api/overview', { headers: { origin: `http://localhost:${c.port + 1}` } })).status, 403);
    assert.equal((await send(c.port, '/api/overview', { headers: { origin: 'null' } })).status, 403);
    assert.equal((await send(c.port, '/', { headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await send(c.port, '/api/overview', { headers: { origin: `http://localhost:${c.port}` } })).status, 200);
    assert.equal((await send(c.port, '/api/overview', { headers: { origin: `http://127.0.0.1:${c.port}` } })).status, 200);
    assert.equal((await send(c.port, '/api/overview', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await send(c.port, '/api/overview', { headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
    assert.equal((await send(c.port, '/api/overview', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
    assert.equal((await send(c.port, '/', { headers: { 'sec-fetch-site': 'none' } })).status, 200);
    assert.equal((await send(c.port, '/api/overview', { headers: { 'sec-fetch-site': 'Cross-Site' } })).status, 403);
    assert.equal((await send(c.port, '/api/overview', { headers: { 'sec-fetch-site': 'SAME-SITE' } })).status, 403);
  } finally { await c.close(); }
});

test('rejects hook without token', async () => {
  const c = await setup();
  try {
    const body = readFileSync(HOOK_FIXTURE);
    const cases: Record<string, string | number>[] = [
      { 'content-type': 'application/json' },
      hookHeaders({ 'x-crowsnest-token': 'b'.repeat(64) }),
      hookHeaders({ 'x-crowsnest-token': 'a'.repeat(63) }),
      hookHeaders({ 'x-crowsnest-token': '' }),
    ];
    for (const headers of cases) {
      const r = await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers, body });
      assert.equal(r.status, 401);
      assert.deepEqual(json(r), { error: 'unauthorized' });
    }
    await tick();
    assert.equal(c.collector.hooks.length, 0);
  } finally { await c.close(); }
});

test('rejects hook with Origin header', async () => {
  const c = await setup();
  try {
    for (const origin of [`http://127.0.0.1:${c.port}`, 'http://evil.example', 'null']) {
      const r = await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers: hookHeaders({ origin }), body: '{}' });
      assert.equal(r.status, 403, origin);
    }
    await tick();
    assert.equal(c.collector.hooks.length, 0);
  } finally { await c.close(); }
});

test('rejects oversize hook body', async () => {
  const c = await setup();
  try {
    const big = `{"x":"${'y'.repeat(70 * 1024)}"}`;
    const r = await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers: hookHeaders(), body: big });
    assert.equal(r.status, 413);
    // chunked (no content-length): limit enforced while streaming
    const streamed = await new Promise<number | string>((resolve) => {
      const req = request({ host: '127.0.0.1', port: c.port, path: '/api/hooks/claude-code', method: 'POST', agent: false,
        headers: hookHeaders({ 'transfer-encoding': 'chunked' }) }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
      for (let i = 0; i < 20; i++) req.write('y'.repeat(8 * 1024));
      req.end();
    });
    assert.equal(streamed, 413);
    await tick();
    assert.equal(c.collector.hooks.length, 0);
    // server still healthy
    assert.equal((await send(c.port, '/api/overview')).status, 200);
  } finally { await c.close(); }
});

test('accepts valid hook and forwards payload', async () => {
  const c = await setup();
  try {
    const body = readFileSync(HOOK_FIXTURE);
    const r = await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers: hookHeaders({ 'content-type': 'application/json; charset=utf-8' }), body });
    assert.equal(r.status, 204);
    assert.equal(r.body, '');
    await tick();
    assert.deepEqual(c.collector.hooks, [{ agentKind: 'claude-code', payload: JSON.parse(body.toString('utf8')) }]);

    assert.equal((await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers: hookHeaders({ 'content-type': 'text/plain' }), body })).status, 415);
    assert.equal((await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers: hookHeaders(), body: '{nope' })).status, 400);
    assert.equal((await send(c.port, '/api/hooks/Bad..Kind', { method: 'POST', headers: hookHeaders(), body })).status, 404);
    assert.equal((await send(c.port, '/api/hooks/claude-code')).status, 405);

    c.collector.throwOnHook = true;
    assert.equal((await send(c.port, '/api/hooks/claude-code', { method: 'POST', headers: hookHeaders(), body })).status, 204);
    await tick();
    assert.equal(c.collector.hooks.length, 2);
    assert.equal((await send(c.port, '/api/overview')).status, 200);
  } finally { await c.close(); }
});

test('security headers present on API and static', async () => {
  const c = await setup();
  try {
    const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
      + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    const api = await send(c.port, '/api/overview');
    const stat = await send(c.port, '/');
    const err = await send(c.port, '/api/nope');
    const denied = await send(c.port, '/api/overview', { headers: { host: 'evil.example' } });
    for (const r of [api, stat, err, denied]) {
      assert.equal(r.headers['content-security-policy'], csp);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
      assert.deepEqual(Object.keys(r.headers).filter((h) => h.startsWith('access-control-')), []);
    }
    for (const r of [api, err]) assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(api.headers['content-type']!, /^application\/json/);
    assert.match(stat.headers['content-type']!, /^text\/html/);
    assert.equal(stat.body, '<!doctype html><title>Crow</title>');
    assert.equal(err.status, 404);
    assert.deepEqual(json(err), { error: 'not found' });
  } finally { await c.close(); }
});

test('static serving: types, spa fallback, methods', async () => {
  const c = await setup();
  try {
    const js = await send(c.port, '/assets/app-1.js');
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type']!, /^text\/javascript/);
    assert.match((await send(c.port, '/assets/app-1.css')).headers['content-type']!, /^text\/css/);
    const spa = await send(c.port, '/sessions/abc');
    assert.equal(spa.status, 200);
    assert.match(spa.headers['content-type']!, /^text\/html/);
    assert.equal((await send(c.port, '/assets/missing.js')).status, 404);
    assert.equal((await send(c.port, '/assets')).status, 200); // directory, no extension -> spa
    assert.equal((await send(c.port, '/', { method: 'POST', body: 'x' })).status, 405);
    assert.equal((await send(c.port, '/api/overview', { method: 'DELETE' })).status, 405);
  } finally { await c.close(); }
  const nullRoot = await setup({ webRoot: null });
  try {
    assert.equal((await send(nullRoot.port, '/')).status, 404);
    assert.equal((await send(nullRoot.port, '/api/overview')).status, 200);
  } finally { await nullRoot.close(); }
});

test('static path traversal blocked', async () => {
  const c = await setup();
  try {
    for (const p of ['/..%2f..%2fpackage.json', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/assets/..%5c..%5csecret.txt',
      '/assets%2f..%2f..%2fsecret.txt', '/../secret.txt', '/./index.html', '/index.html%00', '/index.html%00.js',
      '/%E0%A4%A', '/index.html::$DATA', '/C:%5cWindows%5cwin.ini', '/.env', '//secret.txt', '/assets//app-1.js']) {
      const r = await send(c.port, p);
      assert.equal(r.status, 404, p);
      assert.ok(!r.body.includes('secret'), p);
      assert.ok(!r.body.includes('<title>'), `${p} must not fall back to index`);
    }
  } finally { await c.close(); }
});

test('job output looked up by id, not path', async () => {
  const c = await setup();
  try {
    c.store.apply([{ kind: 'session', value: session() }, { kind: 'job', value: job() },
      { kind: 'usage', value: usage({ messageId: 'm1', jobId: 'j1', model: 'claude-sonnet-4' }) },
      { kind: 'usage', value: usage({ messageId: 'm2', jobId: 'j1', model: 'claude-sonnet-4' }) },
      { kind: 'usage', value: usage({ messageId: 'm3', jobId: 'j1', model: 'claude-haiku-4' }) }]);
    const r = await send(c.port, '/api/jobs/j1/output');
    assert.equal(r.status, 200);
    assert.deepEqual(json(r), { text: 'PASS 3 tests', truncated: false });
    assert.deepEqual(c.collector.outputCalls, [{ ref: SECRET_PATH, maxBytes: 65536 }]);

    assert.equal((await send(c.port, '/api/jobs/j1/output?maxBytes=999999999')).status, 200);
    assert.equal(c.collector.outputCalls[1]!.maxBytes, 262144);
    assert.equal((await send(c.port, '/api/jobs/j1/output?maxBytes=0')).status, 200);
    assert.equal(c.collector.outputCalls[2]!.maxBytes, 1);
    for (const bad of ['abc', '-1', '1e3', '12.5', '', '99999999999999999999']) {
      assert.equal((await send(c.port, `/api/jobs/j1/output?maxBytes=${bad}`)).status, 400, bad);
    }
    const calls = c.collector.outputCalls.length;
    const byPath = await send(c.port, `/api/jobs/${encodeURIComponent(SECRET_PATH)}/output`);
    assert.equal(byPath.status, 404);
    assert.equal(c.collector.outputCalls.length, calls);

    // session detail exposes jobs by id with model, never the collector path
    const d = await send(c.port, '/api/sessions/s1');
    assert.equal(d.status, 200);
    assert.ok(!d.body.includes('output'.concat('Ref')) && !d.body.includes('secret dir'));
    const detail = json(d);
    assert.equal(detail.session.model, 'claude-opus-4');
    assert.equal(detail.jobs[0].id, 'j1');
    assert.equal(detail.jobs[0].model, 'claude-sonnet-4');
    assert.equal(detail.usage.headline, 180);
    assert.equal(typeof detail.burnRate, 'number');
    assert.equal((await send(c.port, '/api/sessions/nope')).status, 404);
  } finally { await c.close(); }
});

test('events paging limit capped at 500', async () => {
  const c = await setup();
  try {
    const recs: CollectorRecord[] = [{ kind: 'session', value: session() }];
    for (let i = 0; i < 600; i++) recs.push({ kind: 'event', value: event({ id: `e${String(i).padStart(3, '0')}`, timestamp: 1000 + Math.floor(i / 2) }) });
    c.store.apply(recs);
    const first = json(await send(c.port, '/api/sessions/s1/events?limit=10000'));
    assert.equal(first.events.length, 500);
    assert.equal(first.events[0].id, 'e599');
    assert.equal(first.events[0].hasDetail, true);
    assert.ok(!('detailRef' in first.events[0]));
    const last = first.events[499];
    assert.deepEqual(first.nextCursor, { before: last.timestamp, beforeId: last.id });
    const second = json(await send(c.port, `/api/sessions/s1/events?before=${last.timestamp}&beforeId=${last.id}&limit=500`));
    assert.equal(second.events.length, 100);
    assert.equal(second.events[0].id, 'e099');
    assert.equal(second.nextCursor, null);
    assert.equal(json(await send(c.port, '/api/sessions/s1/events')).events.length, 100); // default
    assert.equal(json(await send(c.port, '/api/sessions/s1/events?types=tool_result')).events.length, 0);
    for (const q of ['limit=abc', 'limit=-5', 'limit=1.5', 'before=x', 'beforeId=e1', 'beforeId=e1&limit=5', 'types=tool_call,evil', 'limit=1&limit=2x']) {
      assert.equal((await send(c.port, `/api/sessions/s1/events?${q}`)).status, 400, q);
    }
    assert.equal((await send(c.port, '/api/sessions/nope/events')).status, 404);

    const det = await send(c.port, '/api/events/e001/detail');
    assert.deepEqual(json(det), { text: 'full tool input' });
    assert.deepEqual(c.collector.detailCalls, [event().detailRef]);
    assert.equal((await send(c.port, '/api/events/nope/detail')).status, 404);
  } finally { await c.close(); }
});

test('overview includes activity for live sessions only', async () => {
  const c = await setup();
  try {
    const now = Date.now();
    c.store.apply([
      { kind: 'session', value: session() },
      { kind: 'session', value: session({ id: 'gone', status: 'ended', endedAt: now - 60_000 }) },
      { kind: 'usage', value: usage({ timestamp: now - 60_000, inputTokens: 100, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }) },
      { kind: 'usage', value: usage({ messageId: 'm2', sessionId: 'gone', timestamp: now - 60_000, inputTokens: 50 }) },
    ]);
    const o = json(await send(c.port, '/api/overview'));
    assert.deepEqual(Object.keys(o.activity), ['s1']);
    assert.equal(o.activity.s1.buckets.length, 12);
    assert.equal(o.activity.s1.buckets[11], 100);
    assert.equal(typeof o.activity.s1.burnRate, 'number');
    assert.equal(o.activity.s1.burnRate, 100);
  } finally { await c.close(); }
});

test('overview lastEvent: newest tool_call or assistant_message of unfinished sessions only', async () => {
  const c = await setup();
  try {
    const now = Date.now();
    c.store.apply([
      { kind: 'session', value: session() },
      { kind: 'session', value: session({ id: 'idle1', status: 'idle' }) },
      { kind: 'session', value: session({ id: 'gone', status: 'ended', endedAt: now - 60_000 }) },
      { kind: 'session', value: session({ id: '__proto__' }) },
      { kind: 'event', value: event({ id: 'a', timestamp: now - 5000, type: 'tool_call', toolName: 'Read', snippet: 'a.ts' }) },
      { kind: 'event', value: event({ id: 'b', timestamp: now - 4000, type: 'assistant_message', toolName: null, snippet: 'done' }) },
      { kind: 'event', value: event({ id: 'c', timestamp: now - 3000, type: 'tool_call', toolName: 'Bash', snippet: 'npm test' }) },
      { kind: 'event', value: event({ id: 'd', timestamp: now - 2000, type: 'tool_result', toolName: 'Bash', snippet: 'ok' }) },
      { kind: 'event', value: event({ id: 'e', timestamp: now - 1000, type: 'user_message', toolName: null, snippet: 'hi' }) },
      { kind: 'event', value: event({ id: 'g', sessionId: 'gone', timestamp: now - 1000, snippet: 'x' }) },
      { kind: 'event', value: event({ id: 'p', sessionId: '__proto__', timestamp: now - 1000, snippet: 'p' }) },
    ]);
    const o = json(await send(c.port, '/api/overview'));
    assert.deepEqual(Object.keys(o.lastEvent).sort(), ['__proto__', 's1']);
    assert.deepEqual(o.lastEvent.s1, { type: 'tool_call', toolName: 'Bash', snippet: 'npm test', timestamp: now - 3000 });
    assert.equal(JSON.stringify(o.lastEvent).includes('detailRef'), false);
    assert.equal(JSON.stringify(o.lastEvent).includes('projects'), false);
  } finally { await c.close(); }
});

test('overview includes sessions ended within 24 h (cap 50, newest first), not older', async () => {
  const c = await setup();
  try {
    const now = Date.now();
    const H = 3_600_000;
    c.store.apply([
      { kind: 'session', value: session({ id: 'live' }) },
      { kind: 'session', value: session({ id: 'e3h', status: 'ended', endedAt: now - 3 * H, lastActivityAt: now - 3 * H }) },
      { kind: 'session', value: session({ id: 'e30h', status: 'ended', endedAt: now - 30 * H, lastActivityAt: now - 30 * H }) },
    ]);
    let o = json(await send(c.port, '/api/overview'));
    assert.deepEqual(o.sessions.map((s: Session) => s.id).sort(), ['e3h', 'live']);
    c.store.apply(Array.from({ length: 60 }, (_, i) => ({
      kind: 'session' as const, value: session({ id: `m${i}`, status: 'ended', endedAt: now - 2 * H - i * 1000, lastActivityAt: now - 2 * H - i * 1000 }) })));
    o = json(await send(c.port, '/api/overview'));
    const ended = o.sessions.filter((s: Session) => s.status === 'ended');
    assert.equal(ended.length, 50);
    assert.equal(ended[0].id, 'm0');
    assert.ok(o.sessions.some((s: Session) => s.id === 'live'));
  } finally { await c.close(); }
});

test('overview, workspaces and usage endpoints', async () => {
  const c = await setup({ tz: 'Asia/Ho_Chi_Minh' });
  try {
    const now = Date.now();
    c.store.apply([
      { kind: 'workspace', value: workspace() },
      { kind: 'session', value: session() },
      { kind: 'session', value: session({ id: 's2' }) },
      { kind: 'session', value: session({ id: 'old', status: 'ended', endedAt: now - 2 * 3_600_000 }) },
      { kind: 'session', value: session({ id: 'recent', status: 'ended', endedAt: now - 60_000 }) },
      { kind: 'job', value: job() },
      { kind: 'job', value: job({ id: 'jold', status: 'succeeded', endedAt: now - 2 * 3_600_000 }) },
      { kind: 'usage', value: usage({ timestamp: now - 1000 }) },
    ]);
    const o = json(await send(c.port, '/api/overview'));
    assert.deepEqual(o.sessions.map((s: Session) => s.id).sort(), ['old', 'recent', 's1', 's2']);
    assert.deepEqual(o.jobs.map((j: Job) => j.id), ['j1']);
    assert.equal(o.jobs[0].model, null);
    assert.equal(o.jobs[0].hasOutput, true);
    assert.equal(o.today.headline, 60);
    assert.equal(o.conflicts[0].level, 'high');

    const w = json(await send(c.port, '/api/workspaces'));
    assert.equal(w.workspaces[0].id, workspace().id);
    assert.deepEqual(w.sessionsByWorkspace[workspace().id].map((s: Session) => s.id).sort(), ['old', 'recent', 's1', 's2']);
    assert.equal(w.conflicts.length, 1);

    const u = json(await send(c.port, `/api/usage?from=${now - 30 * 86_400_000}&to=${now + 1000}&groupBy=model`));
    assert.equal(u.groups[0].key, 'claude-opus-4');
    assert.equal(u.totals.headline, 60);
    assert.equal(json(await send(c.port, '/api/usage')).groupBy, 'day');
    const d = json(await send(c.port, `/api/usage?from=${now - 30 * 86_400_000}&to=${now + 1000}&groupBy=day&split=model`));
    // continuous axis: empty days are present with zero totals and no series
    assert.ok(d.days.length >= 30);
    const filled = d.days.filter((x: { totals: { headline: number } }) => x.totals.headline > 0);
    assert.equal(filled.length, 1);
    assert.equal(filled[0].totals.headline, 60);
    assert.equal(filled[0].series[0].key, 'claude-opus-4');
    assert.deepEqual(d.days[0].series, []);
    const byWs = json(await send(c.port, `/api/usage?from=${now - 30 * 86_400_000}&to=${now + 1000}&groupBy=day&split=workspace`));
    assert.equal(byWs.days.find((x: { series: unknown[] }) => x.series.length > 0).series[0].key, workspace().id);
    for (const q of ['split=evil', 'groupBy=model&split=model', 'split=model&split=workspace', 'split=', 'groupBy=day&split=session']) {
      assert.equal((await send(c.port, `/api/usage?${q}`)).status, 400, q);
    }
    const DAYMS = 86_400_000;
    for (const q of [`from=0&to=${401 * DAYMS}`, `from=0&to=${401 * DAYMS}&groupBy=day&split=model`]) {
      assert.equal((await send(c.port, `/api/usage?${q}`)).status, 400, q);
    }
    assert.equal((await send(c.port, `/api/usage?from=0&to=${400 * DAYMS}`)).status, 200);
    for (const q of ['groupBy=evil', 'from=abc', 'from=10&to=5', 'to=-1']) {
      assert.equal((await send(c.port, `/api/usage?${q}`)).status, 400, q);
    }
  } finally { await c.close(); }
});

function openStream(port: number): Promise<{ status: number; next(match: string): Promise<string>; close(): void }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/stream', agent: false }, (res) => {
      let buf = '';
      let waiter: { match: string; resolve: (s: string) => void } | null = null;
      const check = () => {
        if (waiter && buf.includes(waiter.match)) { const w = waiter; waiter = null; const out = buf; buf = ''; w.resolve(out); }
      };
      res.setEncoding('utf8');
      res.on('data', (d: string) => { buf += d; check(); });
      res.on('error', () => {});
      resolve({
        status: res.statusCode!,
        next: (match) => new Promise((r) => { waiter = { match, resolve: r }; check(); }),
        close: () => req.destroy(),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('sse delivers changed records after store.apply', async () => {
  const c = await setup();
  try {
    const s = await openStream(c.port);
    assert.equal(s.status, 200);
    await s.next('\n\n'); // initial comment flushes headers
    c.publish([]); // no-op
    const s1 = session();
    c.store.apply([{ kind: 'session', value: s1 }]);
    c.publish(c.store.apply([{ kind: 'session', value: s1 }, { kind: 'job', value: job() },
      { kind: 'event', value: event() }])); // session unchanged -> only job + event
    const msg = await s.next('\n\n');
    assert.ok(msg.startsWith('event: records\ndata: '), msg);
    const data = JSON.parse(msg.slice('event: records\ndata: '.length).trim()) as Array<{ kind: string; value: any }>;
    assert.deepEqual(data.map((r) => r.kind), ['job', 'event']);
    assert.ok(!('outputRef' in data[0]!.value) && data[0]!.value.hasOutput === true && data[0]!.value.model === null);
    assert.ok(!('detailRef' in data[1]!.value) && data[1]!.value.hasDetail === true);
    assert.ok(!msg.includes('secret dir') && !msg.includes('.jsonl'));
    s.close();
  } finally { await c.close(); }
});

test('sse caps clients and sets stream headers', async () => {
  const c = await setup();
  const streams: Array<{ status: number; close(): void }> = [];
  try {
    const first = await new Promise<IncomingHttpHeaders>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: c.port, path: '/api/stream', agent: false }, (res) => {
        resolve(res.headers); req.destroy();
      });
      req.on('error', reject);
      req.end();
    });
    assert.match(first['content-type']!, /^text\/event-stream/);
    assert.equal(first['cache-control'], 'no-store');
    assert.equal(first['x-accel-buffering'], 'no');
    for (let i = 0; i < 32; i++) streams.push(await openStream(c.port));
    let extra = await send(c.port, '/api/stream');
    for (let i = 0; extra.status !== 503 && i < 20; i++) { await tick(); extra = await send(c.port, '/api/stream'); }
    assert.equal(extra.status, 503);
  } finally {
    for (const s of streams) s.close();
    await c.close();
  }
});

test('errors do not leak paths', async () => {
  const c = await setup();
  try {
    c.store.apply([{ kind: 'session', value: session() }, { kind: 'job', value: job() },
      { kind: 'job', value: job({ id: 'j2', outputRef: 'C:\\other\\gone.output' }) },
      { kind: 'job', value: job({ id: 'j3', outputRef: null }) }]);
    c.collector.failOutput = true;
    const r = await send(c.port, '/api/jobs/j1/output');
    assert.equal(r.status, 500);
    assert.deepEqual(json(r), { error: 'internal error' });
    c.collector.failOutput = false;
    const gone = await send(c.port, '/api/jobs/j2/output');
    assert.equal(gone.status, 404);
    assert.ok(!gone.body.includes('other'));
    assert.equal((await send(c.port, '/api/jobs/j3/output')).status, 404);
    const bad = await send(c.port, '/api/sessions/%E0%A4%A');
    assert.equal(bad.status, 400);
    assert.deepEqual(json(bad), { error: 'bad request' });
    for (const res of [r, gone, bad]) assert.ok(!/[A-Z]:\\|node_modules|\bat\s/.test(res.body), res.body);
  } finally { await c.close(); }
});

test('loadOrCreateHookToken creates a 0600 hex token once', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'crowsnest-tok-')), 'Dữ liệu dir');
  try {
    const t1 = loadOrCreateHookToken(dir);
    assert.match(t1, /^[0-9a-f]{64}$/);
    assert.equal(loadOrCreateHookToken(dir), t1);
    assert.equal(readFileSync(path.join(dir, 'hook-token'), 'utf8'), t1);
    if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, 'hook-token')).mode & 0o777, 0o600);
    writeFileSync(path.join(dir, 'hook-token'), 'garbage');
    const t2 = loadOrCreateHookToken(dir);
    assert.match(t2, /^[0-9a-f]{64}$/);
    assert.notEqual(t2, t1);
  } finally { rmSync(path.dirname(dir), { recursive: true, force: true }); }
});

function rawExchange(port: number, data: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port });
    let out = '';
    s.setEncoding('utf8');
    s.on('data', (d: string) => (out += d));
    s.on('end', () => resolve(out));
    s.on('close', () => resolve(out));
    s.on('error', reject);
    s.end(data);
  });
}

test('rejects duplicate Host headers', async () => {
  const c = await setup();
  try {
    const out = await rawExchange(c.port,
      `GET /api/overview HTTP/1.1\r\nHost: 127.0.0.1:${c.port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`);
    assert.match(out, /^HTTP\/1\.1 400 /);
    const ok = await rawExchange(c.port, `GET /api/overview HTTP/1.1\r\nHost: 127.0.0.1:${c.port}\r\nConnection: close\r\n\r\n`);
    assert.match(ok, /^HTTP\/1\.1 200 /);
  } finally { await c.close(); }
});

test('invalid tz fails at startup', async () => {
  const store = Store.open(':memory:');
  try {
    await assert.rejects(startServer({ port: 0, store, collector: new FakeCollector(), pricing: {}, webRoot: null,
      hookToken: TOKEN, tz: 'Mars/Olympus_Mons' }), /invalid time zone/i);
  } finally { store.close(); }
});

// headersTimeout is 10 s; with connectionsCheckingInterval 1 s a trickling client is cut well before
// requestTimeout (30 s). Bounded at 14 s so a regression fails instead of hanging.
test('trickled headers are cut by headersTimeout', { timeout: 20_000 }, async () => {
  const c = await setup();
  try {
    const started = Date.now();
    const closedAfter = await new Promise<number>((resolve, reject) => {
      const s = connect({ host: '127.0.0.1', port: c.port });
      s.on('error', () => {});
      s.on('close', () => { clearInterval(drip); clearTimeout(guard); resolve(Date.now() - started); });
      s.write(`GET /api/overview HTTP/1.1\r\nHost: 127.0.0.1:${c.port}\r\n`);
      const drip = setInterval(() => s.write('X-A: b\r\n'), 500);
      const guard = setTimeout(() => { clearInterval(drip); s.destroy(); reject(new Error('not closed within 14 s')); }, 14_000);
    });
    assert.ok(closedAfter >= 9_000 && closedAfter < 14_000, String(closedAfter));
  } finally { await c.close(); }
});

test('hook token file: symlink is replaced, existing file tightened', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'crowsnest-tok2-'));
  const dir = path.join(base, 'data dir');
  try {
    mkdirSync(dir);
    const target = path.join(base, 'elsewhere.txt');
    writeFileSync(target, 'b'.repeat(64));
    let linked = true;
    try { symlinkSync(target, path.join(dir, 'hook-token')); } catch { linked = false; } // Windows without privilege
    if (linked) {
      const t = loadOrCreateHookToken(dir);
      assert.notEqual(t, 'b'.repeat(64));
      assert.equal(lstatSync(path.join(dir, 'hook-token')).isSymbolicLink(), false);
      assert.equal(readFileSync(target, 'utf8'), 'b'.repeat(64)); // never wrote through the link
    }
    rmSync(path.join(dir, 'hook-token'), { force: true });
    writeFileSync(path.join(dir, 'hook-token'), 'c'.repeat(64), { mode: 0o644 });
    assert.equal(loadOrCreateHookToken(dir), 'c'.repeat(64));
    if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, 'hook-token')).mode & 0o777, 0o600);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('usage split=repo folds two workspaces of one repo into one series; split=workspace still separates them', async () => {
  const c = await setup({ tz: 'UTC' });
  try {
    const now = Date.now();
    const sub = workspace({ id: 'c:\\dự án\\my app\\sources\\api', path: 'C:\\Dự án\\my app\\sources\\api' });
    c.store.apply([
      { kind: 'workspace', value: workspace() },
      { kind: 'workspace', value: sub },
      { kind: 'session', value: session({ id: 'root1' }) },
      { kind: 'session', value: session({ id: 'sub1', workspaceId: sub.id }) },
      { kind: 'usage', value: usage({ messageId: 'u-root', sessionId: 'root1', timestamp: now - 1000 }) },
      { kind: 'usage', value: usage({ messageId: 'u-sub', sessionId: 'sub1', timestamp: now - 900 }) },
    ]);
    const q = `from=${now - 86_400_000}&to=${now + 1000}&groupBy=day`;
    const day = (r: { days: { series: { key: string }[] }[] }) => r.days.find((d) => d.series.length > 0)!;
    const repo = day(json(await send(c.port, `/api/usage?${q}&split=repo`)));
    assert.deepEqual(repo.series.map((s) => s.key), [workspace().id]);
    assert.equal(day(json(await send(c.port, `/api/usage?${q}&split=workspace`))).series.length, 2);
    const g = json(await send(c.port, `/api/usage?from=${now - 86_400_000}&to=${now + 1000}&groupBy=repo`));
    assert.deepEqual(g.groups.map((x: { key: string }) => x.key), [workspace().id]);
  } finally { await c.close(); }
});
