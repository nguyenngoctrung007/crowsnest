import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, get as httpGet } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { autostartDisable, autostartEnable, autostartEntry, autostartStatus } from '../../src/cli/autostart.ts';
import { parseArgs } from '../../src/cli/main.ts';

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

  test('autostart entry for win32 points to node and main with quoted paths', () => {
    const e = autostartEntry('win32', appData, nodePath, mainPath)!;
    assert.equal(e.file, path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'crowsnest.cmd'));
    assert.match(e.content, /powershell -NoProfile -WindowStyle Hidden -Command/);
    assert.match(e.content, /Start-Process -WindowStyle Hidden/);
    assert.ok(e.content.includes(`-FilePath '${nodePath}'`));
    assert.ok(e.content.includes('\\"C:\\My Tools\\crow\'\'s nest\\dist\\cli\\main.js\\" --no-open'));
  });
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
