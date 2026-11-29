// Dev-only visual QA helper (not shipped). Materializes test/fixtures/ui-demo/scenario.json into a temp Claude home,
// temp tree and real git repos, starts the BUILT CLI against it, and screenshots the main pages with headless Edge.
// Usage: npm run build && node scripts/screenshot.mjs [--out <dir>] [--keep]
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet, request as httpRequest, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const outArg = argv.indexOf('--out');
const outDir = path.resolve(outArg !== -1 && argv[outArg + 1] ? argv[outArg + 1] : path.join(root, '.superpowers', 'screens'));
const keep = argv.includes('--keep');

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));
if (!EDGE) { console.log('Microsoft Edge not found: skipping screenshots.'); process.exit(0); }
if (!existsSync(path.join(root, 'dist', 'cli', 'main.js'))) { console.error('dist/ is missing: run `npm run build` first.'); process.exit(1); }

const scenario = JSON.parse(readFileSync(path.join(root, 'test', 'fixtures', 'ui-demo', 'scenario.json'), 'utf8'));
const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cn-ui-demo-'))); // long path: git reports long paths too
const work = path.join(base, 'work');
const claudeHome = path.join(base, 'claude-home');
const fakeTmp = path.join(base, 'tmp');
const dataDir = path.join(base, 'data');
for (const d of [work, path.join(claudeHome, 'sessions'), path.join(claudeHome, 'projects'), fakeTmp, dataDir, outDir]) mkdirSync(d, { recursive: true });

const now = Date.now();
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const helpers = [];

// ---------------------------------------------------------------- git repos
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).toString();
const dirs = {}; // scenario cwd key -> absolute path
for (const r of scenario.repos) {
  const dir = path.join(work, r.name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), `# ${r.name}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  if (r.remote) {
    git(dir, 'remote', 'add', 'origin', r.remote);
    // Fake upstream (no network): origin/main a few commits away from main for ahead/behind.
    if (r.behind) {
      git(dir, 'checkout', '-q', '-b', 'upstream-tmp');
      for (let i = 0; i < r.behind; i++) git(dir, 'commit', '-q', '--allow-empty', '-m', `remote ${i}`);
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(dir, 'checkout', '-q', 'main');
      git(dir, 'branch', '-q', '-D', 'upstream-tmp');
    } else git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'config', 'branch.main.remote', 'origin');
    git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
    for (let i = 0; i < (r.ahead ?? 0); i++) git(dir, 'commit', '-q', '--allow-empty', '-m', `local ${i}`);
  }
  for (const wt of r.worktrees ?? []) {
    const p = path.join(work, wt.name);
    git(dir, 'worktree', 'add', '-q', '-b', wt.branch, p);
    dirs[wt.name] = p;
  }
  for (const s of r.subdirs ?? []) {
    mkdirSync(path.join(dir, s), { recursive: true });
    dirs[`${r.name}/${s}`] = path.join(dir, ...s.split('/'));
  }
  if (r.dirty) writeFileSync(path.join(dir, 'WIP.md'), 'work in progress\n');
  dirs[r.name] = dir;
}

// ---------------------------------------------------------------- transcripts, registry, task files
const spawnHelper = () => {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore', windowsHide: true });
  helpers.push(c);
  return c.pid;
};

function writeSession(s) {
  const cwd = dirs[s.cwd];
  if (!cwd) throw new Error(`unknown cwd ${s.cwd}`);
  const projDir = path.join(claudeHome, 'projects', cwd.replace(/[:\\/]/g, '-'));
  mkdirSync(projDir, { recursive: true });
  const common = { cwd, version: '2.3.1', entrypoint: s.registry?.entrypoint ?? 'cli', sessionId: s.id };
  const lines = [];
  let n = 0;
  const push = (ts, o) => lines.push({ ts, line: JSON.stringify({ ...o, timestamp: iso(ts), ...common }) });
  const assistant = (ts, content, usage) => push(ts, {
    type: 'assistant', uuid: `${s.id}-a${++n}`,
    message: { id: `msg_${s.id.slice(0, 8)}_${n}`, model: s.model, role: 'assistant', content,
      usage: { input_tokens: usage[0], output_tokens: usage[1], cache_creation_input_tokens: usage[2], cache_read_input_tokens: usage[3] } },
  });
  const user = (ts, content, extra = {}) => push(ts, { type: 'user', uuid: `${s.id}-u${++n}`, message: { role: 'user', content }, ...extra });

  for (const st of s.steps ?? []) {
    const ts = now + st.t * MIN;
    if (st.user) user(ts, st.user);
    if (st.assistant) {
      const content = [{ type: 'text', text: st.assistant }];
      const tools = (st.tools ?? []).map((t, i) => ({ ...t, useId: `toolu_${s.id.slice(0, 8)}_${n + 1}_${i}` }));
      for (const t of tools) content.push({ type: 'tool_use', id: t.useId, name: t.name, input: t.input });
      assistant(ts, content, st.usage ?? [100, 50, 0, 0]);
      for (const t of tools) {
        if (t.pending || t.agent) continue;
        let text = 'OK';
        if (t.bg) {
          const tasks = path.join(fakeTmp, 'claude', 'c0ffee00demo', s.id, 'tasks');
          mkdirSync(tasks, { recursive: true });
          const out = path.join(tasks, `${t.bg.id}.output`);
          writeFileSync(out, t.bg.output + (t.bg.exit !== undefined ? `\n[exited with code ${t.bg.exit}]\n` : ''));
          text = `Command running in background with ID: ${t.bg.id}. Output is being written to: ${out}. You will be notified when it completes.`;
        } else if (t.name === 'Read') text = '1\texport const session = {\n2\t  sameSite: \'strict\',\n3\t};';
        else if (t.name === 'Grep') text = 'src/auth/sso.ts:42: router.get(\'/sso/callback\', handleCallback)';
        user(ts + 5000, [{ type: 'tool_result', tool_use_id: t.useId, content: text }]);
      }
    }
  }
  // Steady token flow (feeds the 60-minute sparkline and today's totals): small assistant turns.
  if (s.burst) {
    const b = s.burst;
    for (let t = b.from, i = 0; t <= b.to; t += b.every, i++) {
      const k = b.wave ? 0.45 + 0.55 * Math.abs(Math.sin(i / 3.2)) : 0.7 + 0.3 * ((i * 7) % 5) / 4;
      assistant(now + t * MIN + 1500, [{ type: 'text', text: 'Đang tiếp tục…' }], [200, Math.round(b.tokens * k), 0, 4000]);
    }
  }
  lines.sort((a, b) => a.ts - b.ts);
  writeFileSync(path.join(projDir, `${s.id}.jsonl`), lines.map((l) => l.line).join('\n') + '\n');

  // Ended sessions are transcript-only, as after a real exit (Claude Code removes its registry file); they carry no name.
  const r = s.registry;
  if (!r) return;
  const first = Math.min(...lines.map((l) => l.ts));
  const pid = spawnHelper();
  writeFileSync(path.join(claudeHome, 'sessions', `${pid}.json`), JSON.stringify({
    pid, sessionId: s.id, cwd, startedAt: first, kind: r?.kind ?? 'interactive', entrypoint: r?.entrypoint ?? 'cli',
    version: '2.3.1', ...(s.name ? { name: s.name } : {}), status: r?.status ?? 'idle',
    ...(r?.waitingFor ? { waitingFor: r.waitingFor } : {}), updatedAt: now, statusUpdatedAt: now,
  }));
}

for (const s of scenario.sessions) writeSession(s);
scenario.history.sessions.forEach((h, i) => {
  const d = new Date(now - h.day * 86_400_000);
  d.setHours(10 + (i % 5), 0, 0, 0);
  const start = d.getTime();
  const t0 = (start - now) / MIN;
  const per = Math.round(h.tokens / 6);
  writeSession({
    id: `0000${String(i).padStart(4, '0')}-0000-4000-8000-${String(i).padStart(12, '0')}`, name: h.name, cwd: h.cwd, model: h.model,
    steps: [
      { t: t0, user: h.name },
      ...Array.from({ length: 6 }, (_, k) => ({ t: t0 + 5 + k * 9, assistant: 'Xong một bước.', usage: [Math.round(per * 0.3), Math.round(per * 0.2), Math.round(per * 0.5), per * 2] })),
    ],
  });
});

// ---------------------------------------------------------------- server + screenshots
const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const getJson = (port, p) => new Promise((resolve) => {
  httpGet({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; });
    res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
  }).on('error', () => resolve(null));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// POST the way the dashboard does (exact Origin and the action header), JSON in and out.
const postJson = (port, p, body) => new Promise((resolve) => {
  const data = JSON.stringify(body);
  const req = httpRequest({ host: '127.0.0.1', port, path: p, method: 'POST', headers: {
    Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json',
    'X-Crowsnest-Action': 'control', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
    let s = '';
    res.on('data', (d) => { s += d; });
    res.on('end', () => { try { resolve(s ? JSON.parse(s) : { status: res.statusCode }); } catch { resolve(null); } });
  });
  req.on('error', () => resolve(null));
  req.end(data);
});

const port = await freePort();
const env = { ...process.env, CROWSNEST_DATA_DIR: dataDir, CLAUDE_CONFIG_DIR: claudeHome, TMP: fakeTmp, TEMP: fakeTmp };
const cli = spawn(process.execPath, [path.join(root, 'bin', 'crowsnest.mjs'), '--no-open', '--port', String(port), '--exit-on-stdin-close'],
  { env, stdio: ['pipe', 'ignore', 'inherit'], cwd: root, windowsHide: true });

const cleanup = () => {
  try { cli.stdin.end(); } catch { /* gone */ }
  for (const h of helpers) { try { h.kill(); } catch { /* gone */ } }
};
process.on('exit', cleanup);

try {
  const waitingId = scenario.sessions.find((s) => s.registry?.status === 'waiting').id;
  const want = scenario.sessions.length + scenario.history.sessions.length;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const h = await getJson(port, '/api/health');
    const ov = h ? await getJson(port, '/api/overview') : null;
    const ws = ov ? await getJson(port, '/api/workspaces') : null;
    if (ov && ov.sessions.length >= scenario.sessions.length - 1 && ws && ws.workspaces.some((w) => w.branch)
      && ov.sessions.some((s) => s.id === waitingId && s.status === 'waiting_for_user')) break;
    if (Date.now() > deadline) throw new Error(`server/data not ready (want ~${want} sessions)`);
    await sleep(300);
  }
  await sleep(1500); // let git enrichment settle
  for (const p of ['/api/usage?from=0&to=' + Date.now() + '&groupBy=session', '/api/usage?from=' + (now - 14 * 86_400_000) + '&to=' + Date.now() + '&groupBy=day&split=repo']) {
    const t0 = Date.now();
    const r = await getJson(port, p);
    console.log(`warm-up ${p.slice(0, 60)}: ${Date.now() - t0} ms${r ? '' : ' (no JSON)'}`);
  }

  // --control: turn away mode on and hold one request of each kind through the real control hook client,
  // so the "Cần bạn xử lý" cards are on screen (and the whole hook -> server -> UI path is exercised).
  const controlOutputs = [];
  if (argv.includes('--control')) {
    const away = await postJson(port, '/api/control/away', { on: true, hours: 8 });
    if (!away?.away?.on) throw new Error('could not turn away mode on');
    const others = scenario.sessions.filter((s) => s.id !== waitingId).map((s) => s.id);
    const payloads = [
      { session_id: waitingId, hook_event_name: 'PermissionRequest', tool_name: 'Bash',
        tool_input: { command: 'npm run db:migrate -- --env staging', description: 'Run the staging migration' } },
      { session_id: others[0], hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_demo',
        tool_input: { questions: [{ question: 'Lưu phiên đăng nhập ở đâu?', header: 'Session store', multiSelect: false,
          options: [{ label: 'Redis', description: 'Nhanh, cần thêm dịch vụ' }, { label: 'Postgres', description: 'Dùng DB sẵn có' }] }] } },
      { session_id: others[1], hook_event_name: 'Stop', stop_hook_active: false,
        last_assistant_message: 'Đã sửa xong lỗi phân trang và chạy lại test, tất cả đều qua.' },
    ];
    for (const p of payloads) {
      const h = spawn(process.execPath, [path.join(root, 'dist', 'hooks', 'control-client.js')],
        { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      h.stdout.on('data', (d) => { out += d; });
      h.on('exit', () => controlOutputs.push(out));
      h.stdin.end(JSON.stringify(p));
      helpers.push(h);
    }
    for (const deadline = Date.now() + 10_000; ;) {
      const st = await getJson(port, '/api/control');
      if (st?.pending?.length === payloads.length) break;
      if (Date.now() > deadline) throw new Error('control requests were not held');
      await sleep(200);
    }
  }

  const url = (hash) => `http://127.0.0.1:${port}/${hash}`;
  const shots = [
    { file: 'overview-light.png', hash: '#/', width: 1440 },
    { file: 'overview-dark.png', hash: '#/', width: 1440, dark: true },
    { file: 'session-detail.png', hash: `#/session/${waitingId}`, width: 1440 },
    { file: 'session-detail-dark.png', hash: `#/session/${waitingId}`, width: 1440, dark: true },
    { file: 'workspaces.png', hash: '#/workspaces', width: 1440 },
    { file: 'workspaces-dark.png', hash: '#/workspaces', width: 1440, dark: true },
    { file: 'usage.png', hash: '#/usage', width: 1440 },
    { file: 'usage-dark.png', hash: '#/usage', width: 1440, dark: true },
    { file: 'overview-mobile.png', hash: '#/', width: 390, mobile: true },
    { file: 'overview-mobile-dark.png', hash: '#/', width: 390, mobile: true, dark: true },
    { file: 'session-mobile.png', hash: `#/session/${waitingId}`, width: 390, mobile: true },
    { file: 'workspaces-mobile.png', hash: '#/workspaces', width: 390, mobile: true },
    { file: 'usage-mobile.png', hash: '#/usage', width: 390, mobile: true },
  ];
  // One headless Edge driven over the DevTools protocol: full-page captures after the SPA has rendered its data.
  const profile = mkdtempSync(path.join(tmpdir(), 'cn-edge-'));
  const edge = spawn(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--disable-features=BackForwardCache', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const until = Date.now() + 20_000;
    while (!existsSync(portFile) || readFileSync(portFile, 'utf8').split('\n').length < 2) {
      if (Date.now() > until) throw new Error('Edge did not open a DevTools port');
      await sleep(100);
    }
    const devPort = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    const targets = await getJson(devPort, '/json/list');
    const page = targets.find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      const p = m.id !== undefined ? pending.get(m.id) : undefined;
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
    };
    const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true })).result.value;

    await cdp('Page.enable');
    for (const s of shots) {
      const metrics = (height) => cdp('Emulation.setDeviceMetricsOverride', { width: s.width, height, deviceScaleFactor: 1, mobile: !!s.mobile });
      await metrics(s.mobile ? 844 : 1000);
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: s.dark ? 'dark' : 'light' }] });
      await cdp('Page.navigate', { url: 'about:blank' });
      await cdp('Page.navigate', { url: url(s.hash) });
      const ready = Date.now() + 20_000;
      await sleep(800);
      while (Date.now() < ready && await evaluate("!document.querySelector('main') || /Đang tải/.test(document.body.innerText)")) await sleep(200);
      await sleep(600);
      const height = await evaluate('Math.ceil(document.documentElement.scrollHeight)');
      await metrics(Math.max(height, s.mobile ? 844 : 900));
      await sleep(200);
      const overflow = await evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      const file = path.join(outDir, s.file);
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(`${file}${overflow > 0 ? `  (horizontal overflow ${overflow}px)` : ''}`);
    }
    ws.close();
  } finally {
    edge.kill();
    await sleep(500);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  if (argv.includes('--control')) {
    // Answer each held request the way the dashboard would and print what the hook handed to Claude Code.
    const st = await getJson(port, '/api/control');
    const answer = { permission: { action: 'allow' }, question: { action: 'answer', text: 'Session store: Redis' },
      turn_end: { action: 'reply', text: 'Tốt lắm, giờ cập nhật CHANGELOG "nhé" & push.\nCảm ơn!' } };
    for (const p of st.pending) console.log(`resolve ${p.kind}:`, JSON.stringify(await postJson(port, `/api/control/pending/${p.id}`, answer[p.kind])));
    for (const deadline = Date.now() + 10_000; controlOutputs.length < st.pending.length && Date.now() < deadline;) await sleep(100);
    for (const o of controlOutputs) console.log('hook output:', o || '(none)');
  }
} finally {
  cleanup();
  await sleep(500);
  if (keep) console.log(`kept demo tree: ${base}`);
  else rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
