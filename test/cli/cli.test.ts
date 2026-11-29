import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, get as httpGet } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { autostartDisable, autostartEnable, autostartEntry, autostartStatus } from '../../src/cli/autostart.ts';
import { buildControlCommand, buildHookCommand, isCrowsnest, parseArgs, runHooks, type HooksDeps } from '../../src/cli/main.ts';
import { startServer } from '../../src/server/http.ts';
import { Store } from '../../src/server/store/store.ts';
import { DeliveryRefused, guardedCollector } from '../../src/cli/wire.ts';
import type { Collector, CollectorRecord } from '../../src/core/ports.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mainTs = path.join(root, 'src', 'cli', 'main.ts');
const temps: string[] = [];
const procs: ChildProcess[] = [];
const mk = (): string => { const d = mkdtempSync(path.join(tmpdir(), 'crowsnest-cli-')); temps.push(d); return d; };
after(() => {
  for (const p of procs) if (p.exitCode === null) p.kill();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

interface Env { env: NodeJS.ProcessEnv; data: string; claude: string }
function sandbox(): Env {
  const base = mk();
  const data = path.join(base, 'data');
  const claude = path.join(base, 'claude-home');
  const tmp = path.join(base, 'tmp');
  cpSync(path.join(root, 'test', 'fixtures', 'claude-home'), claude, { recursive: true });
  mkdirSync(path.join(tmp, 'claude'), { recursive: true });
  const env = { ...process.env, CROWSNEST_DATA_DIR: data, CLAUDE_CONFIG_DIR: claude, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  return { env, data, claude };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}

interface Run { child: ChildProcess; out: () => string; exited: Promise<number | null> }
function run(args: string[], env: NodeJS.ProcessEnv): Run {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', mainTs, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(child);
  let buf = '';
  child.stdout!.on('data', (d: Buffer) => { buf += d.toString('utf8'); });
  child.stderr!.on('data', (d: Buffer) => { buf += d.toString('utf8'); });
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  return { child, out: () => buf, exited };
}

async function waitFor(cond: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function getOverview(port: number): Promise<{ status: number; type: string }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: '127.0.0.1', port, path: '/api/overview', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']) }));
    }).on('error', reject);
  });
}

// Windows cannot deliver SIGTERM gracefully, so tests close stdin (--exit-on-stdin-close) there.
function stop(r: Run): void {
  if (process.platform === 'win32') r.child.stdin!.end(); else r.child.kill('SIGTERM');
}

describe('parseArgs', () => {
  test('parseArgs defaults', () => {
    const a = parseArgs([]);
    assert.equal(a.cmd, 'start');
    assert.equal(a.port, 4747);
    assert.equal(a.open, true);
    assert.equal(a.notify, process.platform === 'win32');
  });
  test('parseArgs --no-notify turns notifications off', () => {
    assert.equal(parseArgs(['--no-notify']).notify, false);
    assert.equal(parseArgs(['--no-notify', '--port', '5000']).port, 5000);
  });
  test('parseArgs rejects port outside 1024-65535', () => {
    for (const p of ['80', '1023', '65536', 'abc', '-1', '']) assert.throws(() => parseArgs(['--port', p]), /1024-65535/);
    assert.throws(() => parseArgs(['--port']), /1024-65535/);
    assert.equal(parseArgs(['--port', '1024']).port, 1024);
    assert.equal(parseArgs(['--port=65535', '--no-open']).open, false);
  });
  test('parseArgs commands', () => {
    assert.deepEqual([parseArgs(['hooks', 'status']).cmd, parseArgs(['hooks', 'status']).sub], ['hooks', 'status']);
    assert.equal(parseArgs(['autostart', 'enable']).sub, 'enable');
    assert.equal(parseArgs(['--version']).cmd, 'version');
    assert.equal(parseArgs(['--help']).cmd, 'help');
    assert.throws(() => parseArgs(['hooks']), /Cách dùng/);
    assert.throws(() => parseArgs(['hooks', 'nope']), /Cách dùng/);
    assert.throws(() => parseArgs(['bogus']), /không hợp lệ/);
    assert.throws(() => parseArgs(['--weird']), /không hợp lệ/);
  });
});

describe('autostart', () => {
  const appData = 'C:\\Users\\A B\\AppData\\Roaming';
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
  const mainPath = 'C:\\My Tools\\crow\'s nest\\dist\\cli\\main.js';

  test('autostart returns null on linux', () => {
    assert.equal(autostartEntry('linux', '/x', '/usr/bin/node', '/x/main.js'), null);
    assert.equal(autostartEnable('darwin', '/x', 'node', 'main'), 'unsupported');
  });
  test('autostart enable is idempotent', { skip: process.platform !== 'win32' }, () => {
    const dir = mk();
    assert.equal(autostartStatus('win32', dir), 'not-enabled');
    assert.equal(autostartEnable('win32', dir, nodePath, mainPath), 'enabled');
    const file = autostartEntry('win32', dir, nodePath, mainPath)!.file;
    const first = readFileSync(file, 'utf8');
    assert.equal(autostartEnable('win32', dir, nodePath, mainPath), 'already-enabled');
    assert.equal(readFileSync(file, 'utf8'), first);
    assert.equal(autostartStatus('win32', dir), 'enabled');
    assert.equal(autostartDisable('win32', dir), 'disabled');
    assert.equal(existsSync(file), false);
    assert.equal(autostartDisable('win32', dir), 'not-enabled');
  });
});

describe('cli process', () => {
  test('hooks status on missing settings', async () => {
    const sb = sandbox();
    const settings = path.join(sb.claude, 'settings.json');
    assert.equal(existsSync(settings), false);
    const r = run(['hooks', 'status'], sb.env);
    assert.equal(await r.exited, 0);
    assert.match(r.out(), /Hooks: chưa cài/);
    assert.match(r.out(), /không có tệp port/);
    assert.equal(existsSync(settings), false, 'status is read-only');
  });

  test('--version prints package version', async () => {
    const r = run(['--version'], sandbox().env);
    assert.equal(await r.exited, 0);
    const v = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
    assert.equal(r.out().trim(), v);
  });

  test('start on busy port with running instance exits 0, and shutdown removes the port file', async () => {
    const sb = sandbox();
    const port = await freePort();
    const portFile = path.join(sb.data, 'port');
    const a = run(['--no-open', '--port', String(port), '--exit-on-stdin-close'], sb.env);
    await waitFor(() => existsSync(portFile));
    assert.equal(readFileSync(portFile, 'utf8').trim(), String(port));
    const ov = await getOverview(port);
    assert.equal(ov.status, 200);
    assert.match(ov.type, /application\/json/);

    const b = run(['--no-open', '--port', String(port)], sb.env);
    assert.equal(await b.exited, 0);
    assert.match(b.out(), /đã chạy/);

    stop(a);
    assert.equal(await a.exited, 0);
    assert.equal(existsSync(portFile), false);
  });

  test('start on busy port with a foreign listener exits 1', async () => {
    const sb = sandbox();
    const blocker = createHttpServer((_, res) => { res.end('x'); });
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as { port: number }).port;
    try {
      const r = run(['--no-open', '--port', String(port)], sb.env);
      assert.equal(await r.exited, 1);
      assert.match(r.out(), /đang được chương trình khác dùng/);
    } finally { blocker.close(); }
  });
});

describe('crowsnest detection', () => {
  const foreignJson = () => createHttpServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ sessions: [], today: {}, app: 'other' }));
  });

  test('isCrowsnest is false for a foreign server that answers JSON 200 everywhere', async () => {
    const foreign = foreignJson();
    await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', r));
    try {
      assert.equal(await isCrowsnest((foreign.address() as { port: number }).port), false);
    } finally { foreign.close(); }
  });

  test('isCrowsnest is true for a Crow\'s Nest server', async () => {
    const store = Store.open(':memory:');
    const collector: Collector = { async start() {}, async stop() {}, ingestHook() {},
      readJobOutput: async () => null, readEventDetail: async () => null };
    const srv = await startServer({ port: 0, store, collector, pricing: {}, webRoot: null, hookToken: 'x'.repeat(64), version: '1.2.3' });
    try {
      assert.equal(await isCrowsnest(srv.port), true);
    } finally { await srv.close(); store.close(); }
  });

  test('start on a port held by a foreign JSON server exits 1 instead of reporting it as running', async () => {
    const sb = sandbox();
    const foreign = foreignJson();
    await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', r));
    const port = (foreign.address() as { port: number }).port;
    try {
      const r = run(['--no-open', '--port', String(port)], sb.env);
      assert.equal(await r.exited, 1);
      assert.match(r.out(), /đang được chương trình khác dùng/);
    } finally { foreign.close(); }
  });
});

describe('review fixes', () => {
  test('start fails fast (no hang) when the port file cannot be written', async () => {
    const sb = sandbox();
    mkdirSync(path.join(sb.data, 'port'), { recursive: true }); // a directory where the file should go
    const r = run(['--no-open', '--port', String(await freePort())], sb.env);
    const code = await Promise.race([r.exited, new Promise<string>((res) => setTimeout(() => res('hang'), 10000))]);
    assert.equal(code, 1);
    assert.match(r.out(), /tệp port/);
  });

  test('buildHookCommand requires the ownership marker and quotes for the platform', () => {
    assert.equal(buildHookCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\My Tools\\crowsnest\\dist\\hooks\\hook-client.js', 'win32'),
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\My Tools\\crowsnest\\dist\\hooks\\hook-client.js"');
    assert.equal(buildHookCommand('/usr/bin/node', '/opt/my "app"/$HOME/`x`/crowsnest/dist/hooks/hook-client.js', 'linux'),
      '"/usr/bin/node" "/opt/my \\"app\\"/\\$HOME/\\`x\\`/crowsnest/dist/hooks/hook-client.js"');
    assert.throws(() => buildHookCommand('/usr/bin/node', '/opt/tool/dist/hooks/hook-client.js', 'linux'), /crowsnest/);
  });

  test('hooks install, status, uninstall end to end (client path with spaces)', async () => {
    const dir = mk();
    const settingsFile = path.join(dir, 'settings.json');
    writeFileSync(settingsFile, JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
    const lines: string[] = [];
    const deps: HooksDeps = {
      settingsFile, dataDir: dir, log: (m) => lines.push(m), err: (m) => lines.push(`ERR ${m}`),
      command: buildHookCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\My Tools\\crowsnest\\dist\\hooks\\hook-client.js', 'win32'),
    };
    assert.equal(await runHooks('status', deps), 0);
    assert.match(lines.join('\n'), /Hooks: chưa cài/);
    assert.equal(await runHooks('install', deps), 0);
    const installed = readFileSync(settingsFile, 'utf8');
    assert.ok(installed.includes('C:\\\\My Tools\\\\crowsnest\\\\dist\\\\hooks\\\\hook-client.js'));
    assert.ok(installed.includes('echo mine'));
    assert.match(lines.join('\n'), /Bản sao lưu: .*crowsnest-backup-/);
    lines.length = 0;
    assert.equal(await runHooks('status', deps), 0);
    assert.match(lines.join('\n'), /đã cài \(8\/8/);
    lines.length = 0;
    assert.equal(await runHooks('uninstall', deps), 0);
    assert.match(lines.join('\n'), /Đã gỡ 8 hook/);
    assert.ok(!readFileSync(settingsFile, 'utf8').includes('hook-client'));
    assert.ok(readFileSync(settingsFile, 'utf8').includes('echo mine'));
    lines.length = 0;
    await runHooks('status', deps);
    assert.match(lines.join('\n'), /Hooks: chưa cài/);
  });

  test('parseArgs --control only for hooks install', () => {
    const a = parseArgs(['hooks', 'install', '--control']);
    assert.deepEqual([a.cmd, a.sub, a.control], ['hooks', 'install', true]);
    assert.equal(parseArgs(['hooks', 'install']).control, false);
    assert.throws(() => parseArgs(['hooks', 'status', '--control']), /--control/);
    assert.throws(() => parseArgs(['--control']), /--control/);
  });

  test('hooks install --control, status, uninstall end to end', async () => {
    const dir = mk();
    const settingsFile = path.join(dir, 'settings.json');
    const user = { matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] };
    writeFileSync(settingsFile, JSON.stringify({ hooks: { Stop: [user] } }));
    const lines: string[] = [];
    const node = 'C:/Program Files/nodejs/node.exe';
    const deps: HooksDeps = {
      settingsFile, dataDir: dir, log: (m) => lines.push(m), err: (m) => lines.push('ERR ' + m),
      command: buildHookCommand(node, 'C:/My Tools/crowsnest/dist/hooks/hook-client.js', 'win32'),
      controlCommand: buildControlCommand(node, 'C:/My Tools/crowsnest/dist/hooks/control-client.js', 'win32'),
    };
    assert.equal(await runHooks('install', deps), 0);
    assert.ok(readFileSync(settingsFile, 'utf8').includes('control-client.js'));
    lines.length = 0;
    await runHooks('status', deps);
    assert.match(lines.join('\n'), /đã cài \(8\/8/);
    assert.match(lines.join('\n'), /Điều khiển: đã cài \(3\/3/);
    assert.equal(await runHooks('install', deps), 0);
    assert.match(lines.at(-1) ?? '', /không có thay đổi|Bản sao/);
    lines.length = 0;
    assert.equal(await runHooks('uninstall', deps), 0);
    assert.match(lines.join('\n'), /Đã gỡ 11 hook/);
    const after = readFileSync(settingsFile, 'utf8');
    assert.ok(!after.includes('control-client') && !after.includes('hook-client') && after.includes('echo mine'));
  });

  test('hooks install --control without a built control client fails and changes nothing', async () => {
    const dir = mk();
    const settingsFile = path.join(dir, 'settings.json');
    const lines: string[] = [];
    const deps: HooksDeps = {
      settingsFile, dataDir: dir, log: (m) => lines.push(m), err: (m) => lines.push('ERR ' + m),
      command: buildHookCommand('node', '/x/crowsnest/dist/hooks/hook-client.js', 'linux'), controlCommand: null,
    };
    assert.equal(await runHooks('install', deps), 1);
    assert.equal(existsSync(settingsFile), false);
  });

  test('buildControlCommand requires the control ownership marker', () => {
    assert.throws(() => buildControlCommand('/usr/bin/node', '/opt/tool/dist/hooks/control-client.js', 'linux'), /crowsnest/);
    assert.throws(() => buildControlCommand('/usr/bin/node', '/opt/crowsnest/dist/hooks/hook-client.js', 'linux'), /control-client/);
  });

  test('hooks status ignores a port file that is not an integer >= 1024', async () => {
    const dir = mk();
    writeFileSync(path.join(dir, 'port'), '80');
    const lines: string[] = [];
    await runHooks('status', { settingsFile: path.join(dir, 'none.json'), dataDir: dir, command: null, log: (m) => lines.push(m), err: () => {} });
    assert.match(lines.join('\n'), /không có tệp port/);
  });

  test('shutdown waits for the in-flight initial scan and refuses late pushes', async () => {
    const applied: CollectorRecord[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let startDone = false;
    let refused: unknown = null;
    const fake: Collector = {
      async start(sink) {
        await gate;
        try { sink.push([]); } catch (e) { refused = e; }
        startDone = true;
      },
      async stop() {},
      ingestHook() {},
      readJobOutput: async () => null,
      readEventDetail: async () => null,
    };
    const errors: unknown[] = [];
    const g = guardedCollector(fake, (recs) => { applied.push(recs); }, (e) => errors.push(e));
    let startDoneWhenStopped = false;
    const stopped = g.stop().then(() => { startDoneWhenStopped = startDone; });
    setTimeout(release, 30);
    await stopped;
    assert.equal(startDoneWhenStopped, true, 'stop resolved only after start settled');
    assert.equal(applied.length, 0, 'push after stopping is not applied');
    assert.ok(refused instanceof DeliveryRefused, 'push after stopping throws so the adapter keeps its records and cursors');
    assert.deepEqual(errors, [], 'a refusal while stopping is not reported');
  });
});
