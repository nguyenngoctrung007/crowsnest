import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../../src/server/http.ts';
import type { Opener, OpenTarget } from '../../src/server/open.ts';
import { Store } from '../../src/server/store/store.ts';
import type { Collector } from '../../src/core/ports.ts';
import type { Session, Workspace } from '../../src/core/model.ts';

const DIR_NAME = "Dự án; a,b & 'c'"; // " is not a legal Windows file name character

const collector: Collector = {
  async start() {}, async stop() {}, ingestHook() {},
  async readJobOutput() { return null; }, async readEventDetail() { return null; },
};

const session = (o: Partial<Session>): Session => ({
  id: 's1', agentKind: 'claude-code', agentVersion: null, mode: 'interactive', cwd: null, workspaceId: null, name: null,
  entrypoint: null, pid: null, status: 'working', statusSource: 'hook', waitingReason: null, startedAt: 1,
  lastActivityAt: 1, endedAt: null, model: null, ...o });
const workspace = (o: Partial<Workspace>): Workspace => ({
  id: 'w1', path: '', repoRoot: null, remoteUrl: null, isWorktree: false, branch: null, dirty: null, ahead: null,
  behind: null, lastCheckedAt: null, ...o });

class FakeOpener implements Opener {
  calls: Array<{ target: OpenTarget; dir: string }> = [];
  result: ReturnType<Opener['open']> = 'ok';
  open(target: OpenTarget, dir: string): ReturnType<Opener['open']> { this.calls.push({ target, dir }); return this.result; }
}

async function setup() {
  // Resolved base: the opener receives the real path, and tmpdir() may be an 8.3 short name.
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'crowsnest-open-http-')));
  const dir = path.join(base, DIR_NAME);
  mkdirSync(dir);
  symlinkSync(dir, path.join(base, 'junction'), 'junction'); // junctions need no admin rights on Windows
  const store = Store.open(':memory:');
  const wsId = dir.toLowerCase();
  store.apply([
    { kind: 'session', value: session({ id: 's1', cwd: dir }) },
    { kind: 'session', value: session({ id: 'gone', cwd: path.join(base, 'deleted') }) },
    { kind: 'session', value: session({ id: 'unc', cwd: '\\\\srv\\share\\x' }) },
    { kind: 'session', value: session({ id: 'nocwd', cwd: null }) },
    { kind: 'session', value: session({ id: 'link', cwd: path.join(base, 'junction') }) },
    { kind: 'workspace', value: workspace({ id: wsId, path: dir }) },
  ]);
  const opener = new FakeOpener();
  const srv = await startServer({ port: 0, store, collector, pricing: {}, webRoot: null, hookToken: 'a'.repeat(64), opener });
  const origin = `http://127.0.0.1:${srv.port}`;
  return {
    dir, wsId, opener, port: srv.port, origin,
    close: async () => { await srv.close(); store.close(); rmSync(base, { recursive: true, force: true }); },
  };
}

interface Res { status: number; body: string; allow?: string }
function send(port: number, p: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: p, method: o.method ?? 'POST', agent: false, setHost: false,
      headers: { host: `127.0.0.1:${port}`, ...o.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, body, allow: res.headers.allow }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

type Ctx = Awaited<ReturnType<typeof setup>>;
const goodHeaders = (c: Ctx): Record<string, string> =>
  ({ origin: c.origin, 'content-type': 'application/json', 'x-crowsnest-action': 'open', 'sec-fetch-site': 'same-origin' });
const open = (c: Ctx, p: string, o: { headers?: Record<string, string>; body?: string; method?: string } = {}) =>
  send(c.port, p, { method: o.method, headers: { ...goodHeaders(c), ...o.headers }, body: o.body ?? '{"target":"vscode"}' });

test('POST /api/sessions/:id/open launches the opener with the stored cwd', async () => {
  const c = await setup();
  try {
    const r = await open(c, '/api/sessions/s1/open', { body: '{"target":"terminal"}' });
    assert.equal(r.status, 204);
    assert.equal(r.body, '');
    assert.deepEqual(c.opener.calls, [{ target: 'terminal', dir: c.dir }]);
  } finally { await c.close(); }
});

test('POST /api/workspaces/:id/open uses the workspace path (id decoded from the URL)', async () => {
  const c = await setup();
  try {
    const r = await open(c, `/api/workspaces/${encodeURIComponent(c.wsId)}/open`, { body: '{"target":"explorer"}' });
    assert.equal(r.status, 204);
    assert.deepEqual(c.opener.calls, [{ target: 'explorer', dir: c.dir }]);
  } finally { await c.close(); }
});

test('localhost origin is accepted; Sec-Fetch-Site may be absent', async () => {
  const c = await setup();
  try {
    const r = await send(c.port, '/api/sessions/s1/open', { method: 'POST', body: '{"target":"vscode"}', headers: {
      host: `localhost:${c.port}`, origin: `http://localhost:${c.port}`, 'content-type': 'application/json; charset=utf-8',
      'x-crowsnest-action': 'open' } });
    assert.equal(r.status, 204);
  } finally { await c.close(); }
});

test('cross-origin and forged requests are refused with 403 and launch nothing', async () => {
  const c = await setup();
  try {
    const cases: Array<Record<string, string | undefined>> = [
      { origin: undefined },
      { origin: 'null' },
      { origin: 'http://evil.example' },
      { origin: `http://127.0.0.1:${c.port + 1}` },
      { origin: `https://127.0.0.1:${c.port}` },
      { 'x-crowsnest-action': undefined },
      { 'x-crowsnest-action': 'Open' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'none' },
    ];
    for (const override of cases) {
      const headers = { ...goodHeaders(c) } as Record<string, string>;
      for (const [k, v] of Object.entries(override)) { if (v === undefined) delete headers[k]; else headers[k] = v; }
      const r = await send(c.port, '/api/sessions/s1/open', { method: 'POST', headers, body: '{"target":"vscode"}' });
      assert.equal(r.status, 403, JSON.stringify(override));
      assert.deepEqual(JSON.parse(r.body), { error: 'forbidden' });
    }
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});

test('body, media type and target are validated', async () => {
  const c = await setup();
  try {
    const p = '/api/sessions/s1/open';
    assert.equal((await open(c, p, { headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await open(c, p, { headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
    for (const body of ['', 'nope', '{"target":"cmd"}', '{"target":"VSCODE"}', '{}', '[]', 'null', '"vscode"', '{"target":["vscode"]}']) {
      const r = await open(c, p, { body });
      assert.equal(r.status, 400, body);
      assert.deepEqual(JSON.parse(r.body), { error: 'bad request' });
    }
    const big = await open(c, p, { body: JSON.stringify({ target: 'vscode', pad: 'x'.repeat(2000) }) });
    assert.equal(big.status, 413);
    assert.deepEqual(JSON.parse(big.body), { error: 'payload too large' });
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});

test('unknown ids and sessions without a folder are 404', async () => {
  const c = await setup();
  try {
    for (const p of ['/api/sessions/nope/open', '/api/workspaces/nope/open', '/api/sessions/nocwd/open']) {
      const r = await open(c, p);
      assert.equal(r.status, 404, p);
      assert.deepEqual(JSON.parse(r.body), { error: 'not found' });
    }
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});

test('missing or UNC folders are 409 without launching, and never echo the path', async () => {
  const c = await setup();
  try {
    for (const id of ['gone', 'unc']) {
      const r = await open(c, `/api/sessions/${id}/open`);
      assert.equal(r.status, 409, id);
      assert.deepEqual(JSON.parse(r.body), { error: 'folder missing' });
      assert.ok(!r.body.includes('deleted') && !r.body.includes('srv'));
    }
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});

test('opener outcomes map to 503 and 501', async () => {
  const c = await setup();
  try {
    c.opener.result = 'app_not_found';
    const a = await open(c, '/api/sessions/s1/open');
    assert.equal(a.status, 503);
    assert.deepEqual(JSON.parse(a.body), { error: 'app not found' });
    c.opener.result = 'not_supported';
    const b = await open(c, '/api/sessions/s1/open');
    assert.equal(b.status, 501);
    assert.deepEqual(JSON.parse(b.body), { error: 'not supported' });
    assert.ok(!a.body.includes(DIR_NAME) && !b.body.includes(DIR_NAME));
  } finally { await c.close(); }
});

test('at most 5 launches per 10 seconds', async () => {
  const c = await setup();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await open(c, '/api/sessions/s1/open')).status, 204);
    const r = await open(c, `/api/workspaces/${encodeURIComponent(c.wsId)}/open`);
    assert.equal(r.status, 429);
    assert.deepEqual(JSON.parse(r.body), { error: 'too many requests' });
    assert.equal(c.opener.calls.length, 5);
  } finally { await c.close(); }
});

test('other methods are 405 with Allow: POST', async () => {
  const c = await setup();
  try {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await send(c.port, '/api/sessions/s1/open', { method, headers: goodHeaders(c) });
      assert.equal(r.status, 405, method);
      assert.equal(r.allow, 'POST');
    }
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});

test('other API routes stay GET-only', async () => {
  const c = await setup();
  try {
    const r = await open(c, '/api/sessions/s1');
    assert.equal(r.status, 405);
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});

test('a folder reached through a junction is opened at its resolved path', async () => {
  const c = await setup();
  try {
    const r = await open(c, '/api/sessions/link/open', { body: '{"target":"explorer"}' });
    assert.equal(r.status, 204);
    assert.deepEqual(c.opener.calls, [{ target: 'explorer', dir: c.dir }]);
  } finally { await c.close(); }
});

test('origin checks run before the id lookup: a foreign caller gets 403 for known and unknown ids alike', async () => {
  const c = await setup();
  try {
    for (const id of ['s1', 'no-such-id']) {
      const r = await open(c, `/api/sessions/${id}/open`, { headers: { origin: 'http://evil.example' } });
      assert.equal(r.status, 403);
    }
    assert.equal(c.opener.calls.length, 0);
  } finally { await c.close(); }
});
