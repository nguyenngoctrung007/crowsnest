import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet, request as httpRequest, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// End-to-end smoke: the BUILT CLI against an invented Claude home and temp tree. Requires `npm run build` first.
// Replaces the brief's .key atime check with a stronger one (controller ruling R24): a .key file holds a unique
// sentinel, and the sentinel must never appear in the database bytes or in any API response.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'crowsnest.mjs');
const built = existsSync(path.join(root, 'dist', 'cli', 'main.js')) && existsSync(bin);

const SID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const SID_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const SENTINEL = 'KEY-SENTINEL-7f3c9a51d2e84b60';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function get(port: number, p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

function postJson(port: number, p: string, body: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: p, method: 'POST', headers: {
      Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), ...headers,
    } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.end(body);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, ms: number, fn: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

const line = (o: unknown) => JSON.stringify(o) + '\n';
const assistant = (n: number, ts: number, usage: Record<string, number>, content: unknown[]) => line({
  type: 'assistant', uuid: `a${n}`, timestamp: new Date(ts).toISOString(), cwd: 'C:\\demo\\app', version: '2.1.0',
  entrypoint: 'cli', sessionId: SID_A,
  message: { id: `msg_${n}`, model: 'claude-demo-1', role: 'assistant', content, usage },
});

test('smoke: fixtures to API', { skip: built ? false : 'dist/ is missing: run `npm run build` first', timeout: 60_000 }, async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'cn-smoke-'));
  const dataDir = path.join(base, 'data');
  const claudeHome = path.join(base, 'claude-home');
  const fakeTmp = path.join(base, 'tmp');
  const tasksDir = path.join(fakeTmp, 'claude', 'abc123def4567890', SID_A, 'tasks');
  const sessionsDir = path.join(claudeHome, 'sessions');
  const projectDir = path.join(claudeHome, 'projects', 'C--demo-app');
  for (const d of [dataDir, tasksDir, sessionsDir, projectDir]) mkdirSync(d, { recursive: true });

  // Day boundary: fixture timestamps are "now" and must all fall on one local calendar day, so never run within 10 s of local midnight.
  for (;;) {
    const d = new Date();
    const sinceMidnight = d.getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    if (sinceMidnight >= 10_000 && sinceMidnight <= 86_400_000 - 10_000) break;
    await sleep(1000);
  }
  const now = Date.now();
  const transcript = path.join(projectDir, `${SID_A}.jsonl`);
  const outFile = path.join(tasksDir, 'job127.output');
  writeFileSync(outFile, 'bash: nosuchcmd: command not found\n\n[exited with code 127]\n');
  writeFileSync(transcript,
    line({ type: 'user', uuid: 'u1', timestamp: new Date(now - 4000).toISOString(), cwd: 'C:\\demo\\app', version: '2.1.0',
      entrypoint: 'cli', sessionId: SID_A, message: { role: 'user', content: 'run the thing' } })
    + assistant(1, now - 3000, { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 },
      [{ type: 'text', text: 'Starting.' }, { type: 'tool_use', id: 'toolu_127', name: 'Bash', input: { command: 'nosuchcmd', run_in_background: true } }])
    + line({ type: 'user', uuid: 'u2', timestamp: new Date(now - 2000).toISOString(), cwd: 'C:\\demo\\app', version: '2.1.0',
      entrypoint: 'cli', sessionId: SID_A, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_127',
        content: `Command running in background with ID: job127. Output is being written to: ${outFile}. You will be notified when it completes.` }] } })
    + assistant(2, now - 1000, { input_tokens: 10, output_tokens: 5 }, [{ type: 'text', text: 'Done.' }]));
  const expectedHeadline = (100 + 50 + 20) + (10 + 5);

  const reg = (sid: string, extra: Record<string, unknown>) => ({
    pid: process.pid, sessionId: sid, cwd: 'C:\\demo\\app', startedAt: now - 60_000, kind: 'interactive',
    entrypoint: 'cli', version: '2.1.0', updatedAt: now, statusUpdatedAt: now, ...extra,
  });
  writeFileSync(path.join(sessionsDir, `${process.pid}.json`), JSON.stringify(reg(SID_A, { status: 'busy', name: 'Smoke A' })));
  // Session B needs a live pid the test owns: a long-lived helper process, killed in `finally`.
  const helper: ChildProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
  const helperPid = helper.pid!;
  writeFileSync(path.join(sessionsDir, `${helperPid}.json`),
    JSON.stringify({ ...reg(SID_B, { status: 'waiting', waitingFor: 'permission prompt', name: 'Smoke B' }), pid: helperPid }));
  writeFileSync(path.join(sessionsDir, `${process.pid}.0123abcd.key`), SENTINEL);

  const env = { ...process.env, CROWSNEST_DATA_DIR: dataDir, CLAUDE_CONFIG_DIR: claudeHome, TMP: fakeTmp, TEMP: fakeTmp };
  let child: ChildProcess | undefined;
  let port = 0;
  let stderr = '';
  const portFile = path.join(dataDir, 'port');
  const start = async (): Promise<boolean> => {
    port = await freePort();
    stderr = '';
    child = spawn(process.execPath, [bin, '--no-open', '--port', String(port), '--exit-on-stdin-close'],
      { env, stdio: ['pipe', 'pipe', 'pipe'], cwd: root });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (c: string) => { stderr += c; });
    child.stdout!.resume();
    const c = child;
    await waitFor('port file or exit', 10_000, () => (existsSync(portFile) || c.exitCode !== null ? true : undefined));
    return existsSync(portFile);
  };
  try {
    // R4: free port found by binding port 0; retry once if it was taken in the meantime.
    if (!(await start())) assert.ok(await start(), `server did not start: ${stderr}`);
    assert.equal(Number(readFileSync(portFile, 'utf8')), port);

    const bodies: string[] = [];
    const api = async (p: string) => { const r = await get(port, p); bodies.push(r.body); return r; };

    type Ov = { sessions: { id: string; status: string }[]; jobs: { status: string; hasOutput: boolean }[]; today: { headline: number } };
    const ov = await waitFor('overview with fixtures', 20_000, async () => {
      const r = await api('/api/overview');
      assert.equal(r.status, 200);
      const o = JSON.parse(r.body) as Ov;
      const ready = o.sessions.some((s) => s.id === SID_A) && o.sessions.some((s) => s.id === SID_B)
        && o.jobs.some((j) => j.status === 'failed') && o.today.headline === expectedHeadline;
      return ready ? o : undefined;
    });
    assert.equal(ov.sessions.find((s) => s.id === SID_B)!.status, 'waiting_for_user');
    assert.equal(ov.today.headline, expectedHeadline);
    assert.equal(ov.jobs.filter((j) => j.status === 'failed').length, 1);
    assert.equal(ov.jobs.find((j) => j.status === 'failed')!.hasOutput, true);
    const statusA = ov.sessions.find((s) => s.id === SID_A)!.status;
    assert.ok(['working', 'idle', 'waiting_for_user'].includes(statusA), `session A status ${statusA}`);

    for (const p of ['/api/workspaces', '/api/usage', `/api/sessions/${SID_A}`, `/api/sessions/${SID_A}/events`]) {
      assert.equal((await api(p)).status, 200, p);
    }

    // Live stream: appending a transcript line produces a `records` event carrying that line within 5 s.
    // Only a complete `records` frame whose payload carries the appended line counts (unrelated records, such as git
    // enrichment or registry updates, must not satisfy it).
    let appended: Promise<void> = Promise.resolve();
    let sse = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { req.destroy(); reject(new Error('no records frame with the appended line within 5 s')); }, 5000);
      const req = httpGet({ host: '127.0.0.1', port, path: '/api/stream', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          buf += c;
          sse += c;
          const frames = buf.split('\n\n');
          buf = frames.pop()!; // keep the incomplete tail
          for (const fr of frames) {
            if (!/^event: records$/m.test(fr)) continue;
            const data = fr.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
            let json: unknown;
            try { json = JSON.parse(data); } catch { continue; }
            const text = JSON.stringify(json);
            if (text.includes('Live line.') || text.includes('msg_3')) { clearTimeout(timer); req.destroy(); resolve(); return; }
          }
        });
        res.on('error', () => {});
      });
      req.on('error', () => {});
      appended = sleep(500).then(() => appendFileSync(transcript,
        assistant(3, Date.now(), { input_tokens: 1, output_tokens: 1 }, [{ type: 'text', text: 'Live line.' }])));
    });
    bodies.push(sse); // whole stream joined, so a value split across chunks is still caught

    await appended;

    // Hooks reach the adapter: a permission Notification posted to the hook route (as the installed hook client does)
    // turns session A into hook-sourced waiting_for_user within 3 s.
    const hookPayload = { ...JSON.parse(readFileSync(path.join(root, 'test', 'fixtures', 'hooks', 'notification-permission.json'), 'utf8')),
      session_id: SID_A };
    const token = readFileSync(path.join(dataDir, 'hook-token'), 'utf8').trim();
    assert.equal(await postJson(port, '/api/hooks/claude-code', JSON.stringify(hookPayload), { 'X-Crowsnest-Token': token }), 204);
    await waitFor('hook-sourced waiting_for_user on session A', 3000, async () => {
      const r = await api('/api/overview');
      const a = (JSON.parse(r.body) as { sessions: { id: string; status: string; statusSource: string }[] }).sessions
        .find((s) => s.id === SID_A);
      return a?.status === 'waiting_for_user' && a.statusSource === 'hook' ? true : undefined;
    });

    // Nothing private leaks: no fixture paths and no .key content in any response.
    const uniq = path.basename(base);
    // A transcript's own text may quote a path in a 150-char snippet (the fixture's tool_result does, like the real one),
    // so snippets are removed before the path check; the private reference fields must never appear at all.
    for (const b of bodies) {
      const structural = b.replace(/"snippet":"(?:[^"\\]|\\.)*"/g, '"snippet":""');
      assert.ok(!structural.includes(uniq), 'a response leaked a fixture path');
      assert.ok(!/outputRef|detailRef/.test(b), 'a response exposed outputRef/detailRef');
      assert.ok(!b.includes(SENTINEL), 'a response leaked a .key file');
    }

    // Shutdown by closing stdin.
    const exited = new Promise<number | null>((resolve) => child!.once('exit', (code) => resolve(code)));
    child!.stdin!.end();
    const killer = setTimeout(() => child!.kill(), 10_000);
    const code = await exited;
    clearTimeout(killer);
    assert.equal(code, 0, `exit code (stderr: ${stderr})`);
    assert.equal(existsSync(portFile), false, 'port file removed');

    // The .key sentinel never reached the database.
    for (const f of readdirSync(dataDir)) {
      assert.ok(!readFileSync(path.join(dataDir, f)).includes(SENTINEL), `${f} contains the .key sentinel`);
    }
    assert.ok(existsSync(path.join(dataDir, 'crowsnest.db')));
  } finally {
    if (child && child.exitCode === null) child.kill();
    helper.kill();
    await sleep(200);
    try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* must not mask the real failure */ }
  }
});
