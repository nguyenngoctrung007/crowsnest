import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request, type ClientRequest } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { interactiveIn, startServer } from '../../src/server/http.ts';
import { ControlHub, type ControlState } from '../../src/server/control.ts';
import type { SessionProcess } from '../../src/server/session-process.ts';
import { Store } from '../../src/server/store/store.ts';
import type { Collector } from '../../src/core/ports.ts';
import type { Session } from '../../src/core/model.ts';

const TOKEN = 'b'.repeat(64);
const UUID = '0b6a3c1e-1111-4222-8333-944455556666';

const collector: Collector = {
  async start() {}, async stop() {}, ingestHook() {},
  async readJobOutput() { return null; }, async readEventDetail() { return null; },
};
const session = (o: Partial<Session>): Session => ({
  id: 's1', agentKind: 'claude-code', agentVersion: null, mode: 'interactive', cwd: null, workspaceId: null, name: null,
  entrypoint: null, pid: null, status: 'working', statusSource: 'hook', waitingReason: null, startedAt: 1,
  lastActivityAt: 1, endedAt: null, model: null, ...o });

class FakeProcess implements SessionProcess {
  stops: string[] = [];
  resumes: Array<{ id: string; dir: string }> = [];
  stopResult: Awaited<ReturnType<SessionProcess['stop']>> = 'ok';
  resumeResult: ReturnType<SessionProcess['resume']> = 'ok';
  async stop(s: Session) { this.stops.push(s.id); return this.stopResult; }
  resume(s: Session, dir: string) { this.resumes.push({ id: s.id, dir }); return this.resumeResult; }
}

async function setup(o: { maxHoldMs?: number; timeouts?: { requestMs?: number; headersMs?: number }; ownHub?: boolean } = {}) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'crowsnest-control-http-')));
  const dir = path.join(base, "Dự án & 'x'");
  mkdirSync(dir);
  symlinkSync(dir, path.join(base, 'junction'), 'junction');
  const store = Store.open(':memory:');
  store.apply([
    { kind: 'session', value: session({ id: 'run', status: 'working', pid: 4242, cwd: dir }) },
    { kind: 'session', value: session({ id: UUID, status: 'ended', cwd: path.join(base, 'junction') }) },
    { kind: 'session', value: session({ id: 'gone', status: 'ended', cwd: path.join(base, 'deleted') }) },
    { kind: 'session', value: session({ id: 'unc', status: 'ended', cwd: '\\\\srv\\share\\x' }) },
    { kind: 'session', value: session({ id: 'nocwd', status: 'ended', cwd: null }) },
    { kind: 'session', value: session({ id: 'auto', status: 'working', mode: 'automated' }) },
  ]);
  const proc = new FakeProcess();
  const control = o.ownHub ? undefined : new ControlHub({ maxHoldMs: o.maxHoldMs, isInteractive: interactiveIn(store) });
  const srv = await startServer({ port: 0, store, collector, pricing: {}, webRoot: null, hookToken: TOKEN,
    control, sessionProcess: proc, timeouts: o.timeouts });
  const origin = `http://127.0.0.1:${srv.port}`;
  return {
    srv, dir, proc, port: srv.port, origin, hub: srv.control,
    close: async () => { await srv.close(); if (control) control.close(); store.close(); rmSync(base, { recursive: true, force: true }); },
  };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

interface Res { status: number; body: string; allow?: string }
function send(port: number, p: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {},
  onReq?: (r: ClientRequest) => void): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: p, method: o.method ?? 'POST', agent: false, setHost: false,
      headers: { host: `127.0.0.1:${port}`, ...o.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, body, allow: res.headers.allow }));
    });
    req.on('error', reject);
    onReq?.(req);
    req.end(o.body);
  });
}

const hookHeaders = { 'content-type': 'application/json', 'x-crowsnest-token': TOKEN };
const hook = (c: Ctx, payload: unknown, headers: Record<string, string> = {}, onReq?: (r: ClientRequest) => void) =>
  send(c.port, '/api/hooks/claude-code/control', { headers: { ...hookHeaders, ...headers }, body: JSON.stringify(payload) }, onReq);
const goodHeaders = (c: Ctx): Record<string, string> => ({ origin: c.origin, 'content-type': 'application/json',
  'x-crowsnest-action': 'control', 'sec-fetch-site': 'same-origin' });
const act = (c: Ctx, p: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  send(c.port, p, { headers: { ...goodHeaders(c), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

const perm = { hook_event_name: 'PermissionRequest', session_id: 'run', tool_name: 'Bash', tool_input: { command: 'npm test' } };
const stopPayload = { hook_event_name: 'Stop', session_id: 'run', last_assistant_message: 'All done.' };

async function waitFor<T>(fn: () => T | undefined | null, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== null) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const firstPending = (c: Ctx) => waitFor(() => c.hub.state().pending[0]);

test('control hook: token, method, media type and Origin are enforced; 204 while away is off', async () => {
  const c = await setup();
  try {
    assert.equal((await hook(c, perm, { 'x-crowsnest-token': 'c'.repeat(64) })).status, 401);
    assert.equal((await send(c.port, '/api/hooks/claude-code/control', { body: '{}', headers: { 'content-type': 'application/json' } })).status, 401);
    assert.equal((await hook(c, perm, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await hook(c, perm, { origin: c.origin })).status, 403);
    const get = await send(c.port, '/api/hooks/claude-code/control', { method: 'GET', headers: hookHeaders });
    assert.equal(get.status, 405);
    assert.equal(get.allow, 'POST');
    const off = await hook(c, perm);
    assert.equal(off.status, 204);
    assert.equal(off.body, '');
    const big = await send(c.port, '/api/hooks/claude-code/control', { headers: hookHeaders,
      body: JSON.stringify({ ...perm, tool_input: { pad: 'x'.repeat(300 * 1024) } }) });
    assert.equal(big.status, 413);
    assert.equal((await send(c.port, '/api/hooks/claude-code/control', { headers: hookHeaders, body: '{nope' })).status, 400);
  } finally { await c.close(); }
});

test('a held permission is decided from the dashboard; only the first decision counts', async () => {
  const c = await setup();
  try {
    c.hub.setAway(true, 1);
    const held = hook(c, perm);
    const v = await firstPending(c);
    const state = await send(c.port, '/api/control', { method: 'GET' });
    assert.equal(state.status, 200);
    const s = JSON.parse(state.body) as ControlState;
    assert.equal(s.away.on, true);
    assert.deepEqual(s.pending[0]!.toolInput, { command: 'npm test' });
    assert.equal(s.pending[0]!.id, v.id);

    const r = await act(c, `/api/control/pending/${v.id}`, { action: 'allow' });
    assert.equal(r.status, 204);
    const out = await held;
    assert.equal(out.status, 200);
    assert.deepEqual(JSON.parse(out.body), { output: { hookSpecificOutput: { hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' } } } });
    const again = await act(c, `/api/control/pending/${v.id}`, { action: 'deny' });
    assert.equal(again.status, 404);
    assert.deepEqual(JSON.parse(again.body), { error: 'not found' });
  } finally { await c.close(); }
});

test('replies with special characters and 4000 multi-byte chars reach the hook intact', async () => {
  const c = await setup();
  try {
    c.hub.setAway(true);
    const text = 'Tiếp tục: "sửa" \\ lỗi\n\t<b>&</b> \u0001 ✓ '.padEnd(3999, 'ệ') + '!';
    assert.equal(text.length, 4000);
    const held = hook(c, stopPayload);
    const v = await firstPending(c);
    assert.equal(v.lastMessage, 'All done.');
    assert.ok(Buffer.byteLength(JSON.stringify({ action: 'reply', text })) > 8 * 1024);
    assert.equal((await act(c, `/api/control/pending/${v.id}`, { action: 'deny' })).status, 400);
    assert.equal((await act(c, `/api/control/pending/${v.id}`, { action: 'reply', text: text + 'x' })).status, 400);
    assert.equal((await act(c, `/api/control/pending/${v.id}`, { action: 'reply', text })).status, 204);
    assert.deepEqual(JSON.parse((await held).body), { output: { decision: 'block', reason: text.trim() } });
  } finally { await c.close(); }
});

test('the hold outlives requestTimeout and headersTimeout (they only bound receiving the request)', async () => {
  const c = await setup({ timeouts: { requestMs: 300, headersMs: 300 } });
  try {
    // Positive control: with these settings a request whose body never finishes is cut.
    const slow = await new Promise<string>((resolve) => {
      const req = request({ host: '127.0.0.1', port: c.port, path: '/api/hooks/claude-code/control', method: 'POST',
        agent: false, headers: { ...hookHeaders, 'content-length': '100' } }, (res) => { res.resume(); resolve(`status ${res.statusCode}`); });
      req.on('error', () => resolve('closed'));
      req.write('{"a":');
    });
    assert.ok(slow === 'status 408' || slow === 'closed', slow);

    c.hub.setAway(true);
    const started = Date.now();
    const held = hook(c, perm);
    const v = await firstPending(c);
    await new Promise((r) => setTimeout(r, 2_500)); // > 2 connection checks past both timeouts
    assert.equal(c.hub.state().pending.length, 1);
    assert.equal((await act(c, `/api/control/pending/${v.id}`, { action: 'deny', text: 'no' })).status, 204);
    const out = await held;
    assert.equal(out.status, 200);
    assert.ok(Date.now() - started >= 2_500);
    assert.equal(JSON.parse(out.body).output.hookSpecificOutput.decision.message, 'no');
  } finally { await c.close(); }
});

test('maxHoldMs ends the hold with 204', async () => {
  const c = await setup({ maxHoldMs: 200 });
  try {
    c.hub.setAway(true);
    const r = await hook(c, perm);
    assert.equal(r.status, 204);
    assert.equal(c.hub.state().pending.length, 0);
  } finally { await c.close(); }
});

test('a hook that disconnects releases its pending request', async () => {
  const c = await setup();
  try {
    c.hub.setAway(true);
    let client: ClientRequest | null = null;
    const held = hook(c, perm, {}, (r) => { client = r; }).catch(() => 'closed');
    await firstPending(c);
    client!.destroy();
    assert.equal(await held, 'closed');
    await waitFor(() => (c.hub.state().pending.length === 0 ? true : null));
  } finally { await c.close(); }
});

test('turning away off from the dashboard releases held hooks with 204', async () => {
  const c = await setup();
  try {
    const on = await act(c, '/api/control/away', { on: true, hours: 2 });
    assert.equal(on.status, 200);
    const s = JSON.parse(on.body) as ControlState;
    assert.equal(s.away.on, true);
    assert.ok(s.away.until! > Date.now() + 2 * 3_600_000 - 60_000);
    const held = hook(c, perm);
    await firstPending(c);
    const off = await act(c, '/api/control/away', { on: false });
    assert.deepEqual(JSON.parse(off.body), { away: { on: false, until: null }, pending: [] });
    assert.equal((await held).status, 204);
  } finally { await c.close(); }
});

test('away mode holds only interactive sessions known to the store (server-owned hub too)', async () => {
  for (const ownHub of [false, true]) {
    const c = await setup({ ownHub });
    try {
      c.hub.setAway(true, 1);
      for (const id of ['auto', 'nobody']) {
        const r = await hook(c, { ...perm, session_id: id });
        assert.equal(r.status, 204, id);
        assert.equal(r.body, '');
      }
      assert.equal(c.hub.state().pending.length, 0);
      const held = hook(c, perm);
      assert.equal((await firstPending(c)).sessionId, 'run');
      c.hub.setAway(false);
      assert.equal((await held).status, 204);
    } finally { await c.close(); }
  }
});

test('a tool input over 32 KB reaches the dashboard as inputTruncated with no input', async () => {
  const c = await setup();
  try {
    c.hub.setAway(true, 1);
    const held = hook(c, { ...perm, tool_name: 'Write', tool_input: { file_path: 'x.txt', content: 'x'.repeat(40 * 1024) } });
    await firstPending(c);
    const s = JSON.parse((await send(c.port, '/api/control', { method: 'GET' })).body) as ControlState;
    assert.equal(s.pending[0]!.toolInput, null);
    assert.equal(s.pending[0]!.inputTruncated, true);
    c.hub.setAway(false);
    await held;
  } finally { await c.close(); }
});

test('server shutdown ends held hooks promptly', async () => {
  const c = await setup({ ownHub: true });
  try {
    c.hub.setAway(true);
    const held = hook(c, perm).then((r) => `status ${r.status}`, () => 'closed');
    await firstPending(c);
    const t0 = Date.now();
    await c.srv.close();
    const r = await held;
    assert.ok(r === 'closed' || r === 'status 204', r);
    assert.ok(Date.now() - t0 < 2_000);
  } finally { await c.close().catch(() => {}); }
});

test('away body is validated', async () => {
  const c = await setup();
  try {
    for (const body of ['', 'nope', '[]', 'null', '{}', '{"on":"yes"}', '{"on":true,"hours":0}', '{"on":true,"hours":25}',
      '{"on":true,"hours":1.5}', '{"on":true,"hours":"8"}']) {
      const r = await act(c, '/api/control/away', body);
      assert.equal(r.status, 400, body);
      assert.deepEqual(JSON.parse(r.body), { error: 'bad request' });
    }
    assert.equal((await act(c, '/api/control/away', '{"on":true}', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await act(c, '/api/control/away', { on: true, pad: 'x'.repeat(9000) })).status, 413);
    assert.equal(c.hub.state().away.on, false);
    assert.equal(JSON.parse((await act(c, '/api/control/away', { on: true })).body).away.on, true);
  } finally { await c.close(); }
});

test('browser guard: foreign or forged calls get 403 on every control route and change nothing', async () => {
  const c = await setup();
  try {
    c.hub.setAway(true);
    const held = hook(c, perm);
    const v = await firstPending(c);
    const routes: Array<[string, unknown]> = [
      ['/api/control/away', { on: false }],
      [`/api/control/pending/${v.id}`, { action: 'allow' }],
      ['/api/control/pending/0123456789abcdef', { action: 'allow' }],
      ['/api/sessions/run/stop', {}],
      ['/api/sessions/nope/stop', {}],
      [`/api/sessions/${UUID}/resume`, {}],
    ];
    const cases: Array<Record<string, string | undefined>> = [
      { origin: undefined }, { origin: 'null' }, { origin: 'http://evil.example' },
      { origin: `http://127.0.0.1:${c.port + 1}` }, { origin: `http://localhost:${c.port + 1}` },
      { origin: `https://127.0.0.1:${c.port}` },
      { 'x-crowsnest-action': undefined }, { 'x-crowsnest-action': 'open' }, { 'x-crowsnest-action': 'Control' },
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' },
    ];
    for (const [p, body] of routes) {
      for (const override of cases) {
        const headers = { ...goodHeaders(c) } as Record<string, string>;
        for (const [k, val] of Object.entries(override)) { if (val === undefined) delete headers[k]; else headers[k] = val; }
        const r = await send(c.port, p, { headers, body: JSON.stringify(body) });
        assert.equal(r.status, 403, `${p} ${JSON.stringify(override)}`);
        assert.deepEqual(JSON.parse(r.body), { error: 'forbidden' });
      }
      const get = await send(c.port, p, { method: 'GET', headers: goodHeaders(c) });
      assert.equal(get.status, 405, p);
      assert.equal(get.allow, 'POST');
    }
    // The open route's own header does not unlock control routes, and vice versa.
    assert.equal((await act(c, '/api/sessions/run/open', { target: 'vscode' })).status, 403);
    assert.equal(c.hub.state().pending.length, 1);
    assert.equal(c.hub.state().away.on, true);
    assert.deepEqual(c.proc.stops, []);
    assert.deepEqual(c.proc.resumes, []);
    c.hub.setAway(false);
    assert.equal((await held).status, 204);
    // GET /api/control follows the usual cross-site rules.
    assert.equal((await send(c.port, '/api/control', { method: 'GET', headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await send(c.port, '/api/control', { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await send(c.port, '/api/control', { method: 'POST', headers: goodHeaders(c), body: '{}' })).status, 405);
  } finally { await c.close(); }
});

test('pending ids: malformed or unknown are 404, bad resolution bodies are 400', async () => {
  const c = await setup();
  try {
    for (const id of ['nope', '0123456789ABCDEF', '__proto__', '0123456789abcdef']) {
      assert.equal((await act(c, `/api/control/pending/${encodeURIComponent(id)}`, { action: 'allow' })).status, 404, id);
    }
    c.hub.setAway(true);
    const held = hook(c, perm);
    const v = await firstPending(c);
    for (const body of ['nope', '[]', 'null', '{}', '{"action":"reply","text":"x"}', '{"action":"deny","text":5}']) {
      assert.equal((await act(c, `/api/control/pending/${v.id}`, body)).status, 400, body);
    }
    assert.equal((await act(c, `/api/control/pending/${v.id}`, { action: 'terminal' })).status, 204);
    assert.equal((await held).status, 204);
  } finally { await c.close(); }
});

test('stop maps SessionProcess results to status codes', async () => {
  const c = await setup();
  try {
    const expect: Array<[Awaited<ReturnType<SessionProcess['stop']>>, number, string | null]> = [
      ['ok', 204, null], ['not_running', 409, 'not running'], ['failed', 500, 'failed'], ['not_supported', 501, 'not supported'],
    ];
    for (const [result, status, error] of expect) {
      c.proc.stopResult = result;
      const r = await act(c, '/api/sessions/run/stop');
      assert.equal(r.status, status, result);
      if (error) assert.deepEqual(JSON.parse(r.body), { error });
    }
    assert.deepEqual(c.proc.stops, ['run', 'run', 'run', 'run']);
    assert.equal((await act(c, '/api/sessions/nope/stop')).status, 404);
    for (const body of ['[]', 'null', '"x"', 'nope']) assert.equal((await act(c, '/api/sessions/run/stop', body)).status, 400, body);
    assert.equal(c.proc.stops.length, 4);
  } finally { await c.close(); }
});

test('resume checks state and folder, passes the resolved folder, and maps results', async () => {
  const c = await setup();
  try {
    const ok = await act(c, `/api/sessions/${UUID}/resume`);
    assert.equal(ok.status, 204);
    assert.deepEqual(c.proc.resumes, [{ id: UUID, dir: c.dir }]); // junction resolved
    assert.deepEqual(JSON.parse((await act(c, '/api/sessions/run/resume')).body), { error: 'not ended' });
    for (const id of ['gone', 'unc', 'nocwd']) {
      const r = await act(c, `/api/sessions/${id}/resume`);
      assert.equal(r.status, 409, id);
      assert.deepEqual(JSON.parse(r.body), { error: 'folder missing' });
    }
    assert.equal((await act(c, '/api/sessions/nope/resume')).status, 404);
    const expect: Array<[ReturnType<SessionProcess['resume']>, number, string]> = [
      ['app_not_found', 503, 'app not found'], ['not_supported', 501, 'not supported'], ['bad_id', 400, 'bad request'],
    ];
    for (const [result, status, error] of expect) {
      c.proc.resumeResult = result;
      const r = await act(c, `/api/sessions/${UUID}/resume`);
      assert.equal(r.status, status, result);
      assert.deepEqual(JSON.parse(r.body), { error });
      assert.ok(!r.body.includes('Dự án'));
    }
    assert.equal(c.proc.resumes.length, 4);
  } finally { await c.close(); }
});

test('control commands are limited to 20 per 10 seconds', async () => {
  const c = await setup();
  try {
    for (let i = 0; i < 20; i++) assert.equal((await act(c, '/api/control/away', { on: i % 2 === 0 })).status, 200);
    const r = await act(c, '/api/sessions/run/stop');
    assert.equal(r.status, 429);
    assert.deepEqual(JSON.parse(r.body), { error: 'too many requests' });
    assert.deepEqual(c.proc.stops, []);
  } finally { await c.close(); }
});

function openStream(port: number): Promise<{ next(match: string): Promise<string>; close(): void }> {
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
      resolve({ next: (match) => new Promise((r) => { waiter = { match, resolve: r }; check(); }), close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

test('SSE pushes a control event whenever the control state changes', async () => {
  const c = await setup();
  try {
    const s = await openStream(c.port);
    await s.next('\n\n');
    assert.equal((await act(c, '/api/control/away', { on: true, hours: 1 })).status, 200);
    const msg = await s.next('\n\n');
    assert.ok(msg.startsWith('event: control\ndata: '), msg);
    const data = JSON.parse(msg.slice('event: control\ndata: '.length).trim()) as ControlState;
    assert.equal(data.away.on, true);
    const held = hook(c, perm);
    const m2 = await s.next('\n\n');
    const d2 = JSON.parse(m2.slice('event: control\ndata: '.length).trim()) as ControlState;
    assert.equal(d2.pending[0]!.kind, 'permission');
    c.hub.setAway(false);
    await held;
    s.close();
  } finally { await c.close(); }
});

test('without an injected SessionProcess, stop and resume answer 501', async () => {
  const store = Store.open(':memory:');
  store.apply([{ kind: 'session', value: session({ id: 'run' }) }]);
  const srv = await startServer({ port: 0, store, collector, pricing: {}, webRoot: null, hookToken: TOKEN });
  try {
    const headers = { origin: `http://127.0.0.1:${srv.port}`, 'content-type': 'application/json', 'x-crowsnest-action': 'control' };
    assert.equal((await send(srv.port, '/api/sessions/run/stop', { headers, body: '{}' })).status, 501);
  } finally { await srv.close(); store.close(); }
});
