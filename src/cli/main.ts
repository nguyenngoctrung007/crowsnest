import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CursorStore } from '../adapters/claude/adapter.ts';
import { claudePaths } from '../adapters/claude/paths.ts';
import { dataDir } from '../core/paths.ts';
import { CONTROL_HOOKS, HOOK_EVENTS, installHooks, isOurs, isOursControl, uninstallHooks } from '../hooks/install.ts';
import { interactiveIn, startServer, type RunningServer } from '../server/http.ts';
import { loadPricing } from '../server/pricing.ts';
import { loadOrCreateHookToken } from '../server/security.ts';
import { Store } from '../server/store/store.ts';
import { Notifier } from '../notify/notifier.ts';
import { ControlHub } from '../server/control.ts';
import { createSessionProcess } from '../server/session-process.ts';
import { createWindowsToastSender } from '../notify/windows-toast.ts';
import { buildCollector, guardedCollector } from './wire.ts';
import { autostartDisable, autostartEnable, autostartStatus, type AutostartResult } from './autostart.ts';

export interface CliArgs {
  cmd: 'start' | 'hooks' | 'autostart' | 'version' | 'help';
  sub?: string;
  port: number;
  open: boolean;
  exitOnStdinClose: boolean; // hidden, for tests: shut down when stdin closes (signals are unreliable on Windows)
  notify: boolean; // desktop notifications (Windows only)
  control: boolean; // `hooks install --control`: also install the control hooks
}

const DEFAULT_PORT = 4747;
const SUBS: Record<string, readonly string[]> = {
  hooks: ['install', 'uninstall', 'status'],
  autostart: ['enable', 'disable', 'status'],
};

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    cmd: 'start', port: DEFAULT_PORT, open: true, exitOnStdinClose: false, notify: process.platform === 'win32', control: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--version' || a === '-v') out.cmd = 'version';
    else if (a === '--help' || a === '-h') out.cmd = 'help';
    else if (a === '--no-open') out.open = false;
    else if (a === '--no-notify') out.notify = false;
    else if (a === '--control') out.control = true;
    else if (a === '--exit-on-stdin-close') out.exitOnStdinClose = true;
    else if (a === '--port' || a.startsWith('--port=')) {
      const raw = a === '--port' ? argv[++i] : a.slice('--port='.length);
      const n = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('--port phải là số nguyên trong khoảng 1024-65535');
      out.port = n;
    } else if (a.startsWith('-')) throw new Error(`Tùy chọn không hợp lệ: ${a}`);
    else positional.push(a);
  }
  if (out.cmd === 'version' || out.cmd === 'help') return out;
  if (positional.length > 0) {
    const c = positional[0]!;
    if (!Object.hasOwn(SUBS, c)) throw new Error(`Lệnh không hợp lệ: ${c}`);
    out.cmd = c as 'hooks' | 'autostart';
    const sub = positional[1];
    if (sub === undefined || !SUBS[c]!.includes(sub) || positional.length > 2) {
      throw new Error(`Cách dùng: crowsnest ${c} ${SUBS[c]!.join(' | ')}`);
    }
    out.sub = sub;
  }
  if (out.control && !(out.cmd === 'hooks' && out.sub === 'install')) throw new Error('--control chỉ dùng với `crowsnest hooks install`');
  return out;
}

const HELP = `Crow's Nest - cổng web chỉ-đọc theo dõi các phiên Claude Code

Cách dùng:
  crowsnest [--port 4747] [--no-open] [--no-notify]
                                        chạy máy chủ và mở trình duyệt
                                        (--no-notify: tắt thông báo Windows)
  crowsnest hooks install               cài hooks vào settings.json của Claude Code
  crowsnest hooks install --control     cài thêm hooks điều khiển (trả lời cấp quyền/câu hỏi/lượt kết thúc từ dashboard)
  crowsnest hooks uninstall             gỡ hooks của Crow's Nest
  crowsnest hooks status                xem trạng thái hooks và máy chủ
  crowsnest autostart enable            tự chạy khi đăng nhập Windows
  crowsnest autostart disable           tắt tự chạy
  crowsnest autostart status            xem trạng thái tự chạy
  crowsnest --version | --help
`;

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const packageVersion = (): string =>
  (JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version;

function openBrowser(url: string): void {
  const [cmd, args]: [string, string[]] = process.platform === 'win32' ? ['explorer.exe', [url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { execFile(cmd, args, () => {}).on('error', () => {}); } catch { /* ignore */ }
}

const HEALTH_MAX = 4096;

// True when a Crow's Nest answers on this port: GET /api/health (valid Host header) returns JSON 200 with
// app "crowsnest". Any other server, even one answering JSON 200 everywhere, is foreign.
export function isCrowsnest(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpGet({
      host: '127.0.0.1', port, path: '/api/health', headers: { Host: `127.0.0.1:${port}` }, timeout: 2000,
    }, (res) => {
      if (res.statusCode !== 200 || !String(res.headers['content-type'] ?? '').includes('application/json')) {
        res.resume();
        resolve(false);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; if (body.length > HEALTH_MAX) { res.destroy(); resolve(false); } });
      res.on('end', () => {
        try { resolve((JSON.parse(body) as { app?: unknown } | null)?.app === 'crowsnest'); } catch { resolve(false); }
      });
      res.on('error', () => resolve(false));
      res.on('close', () => resolve(false)); // no-op once resolved
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

// One short token only: never a message or stack, which could carry paths.
const errTag = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : err instanceof Error ? err.name : 'lỗi';
};

const distFile = (rel: string): string | null => {
  const f = path.join(packageRoot, 'dist', rel);
  return existsSync(f) ? f : null;
};

async function runStart(args: CliArgs): Promise<number> {
  if (await isCrowsnest(args.port)) {
    const url = `http://127.0.0.1:${args.port}`;
    console.log(`Crow's Nest đã chạy tại ${url}`);
    if (args.open) openBrowser(url);
    return 0;
  }
  const dir = dataDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = Store.open(path.join(dir, 'crowsnest.db'));
  const closeStore = (): void => { try { store.close(); } catch { /* already closed */ } };
  const pricing = loadPricing(path.join(packageRoot, 'data', 'pricing.json'));
  const hookToken = loadOrCreateHookToken(dir);
  const cursors: CursorStore = {
    get: (k) => store.getCursor(k),
    set: (k, v) => store.setCursor(k, v),
    delete: (k) => store.deleteCursor(k),
    setMany: (entries) => store.setCursors(entries),
    list: (prefix) => store.listCursors(prefix),
  };
  const collector = buildCollector({
    paths: claudePaths(),
    cursors,
    onError: (err) => console.error(`[crowsnest] cảnh báo collector: ${errTag(err)}`),
  });

  const webRootDir = path.join(packageRoot, 'dist', 'web');
  const webRoot = existsSync(webRootDir) ? webRootDir : null;
  if (webRoot === null) console.warn('Chưa có giao diện web (dist/web). Chạy `npm run build` để dựng.');

  // Away-mode requests held by the control hook. Each new one also becomes a desktop notice.
  let notifier: Notifier | null = null;
  const control = new ControlHub({
    isInteractive: interactiveIn(store),
    onPending: (p) => notifier?.noteControl({
      id: p.id, sessionId: p.sessionId, kind: p.kind, toolName: p.toolName,
      toolInput: p.kind === 'question' ? { questions: p.questions } : p.toolInput,
    }),
  });
  const sessionProcess = createSessionProcess({ sessionsDir: claudePaths().sessionsDir });

  let server: RunningServer;
  try {
    server = await startServer({
      port: args.port, store, collector, pricing, webRoot, hookToken, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      version: packageVersion(), control, sessionProcess,
    });
  } catch (err) {
    control.close();
    closeStore();
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      // Lost a race with another Crow's Nest starting at the same time: look once more.
      await new Promise((r) => setTimeout(r, 500));
      if (await isCrowsnest(args.port)) {
        const url = `http://127.0.0.1:${args.port}`;
        console.log(`Crow's Nest đã chạy tại ${url}`);
        if (args.open) openBrowser(url);
        return 0;
      }
      console.error(`Cổng ${args.port} đang được chương trình khác dùng. Hãy thử --port <số khác>.`);
    } else console.error(`Không khởi động được máy chủ: ${errTag(err)}`);
    return 1;
  }
  const portFile = path.join(dir, 'port');
  try {
    writeFileSync(portFile, String(server.port));
  } catch (err) {
    console.error(`Không ghi được tệp port trong thư mục dữ liệu: ${errTag(err)}`);
    try { await server.close(); } catch { /* best effort */ }
    control.close();
    closeStore();
    return 1;
  }
  console.log(`Crow's Nest chạy tại ${server.url}`);
  if (args.open) openBrowser(server.url);

  notifier = args.notify && process.platform === 'win32'
    ? new Notifier({ send: createWindowsToastSender({ baseUrl: () => server.url }).send })
    : null;
  const guard = guardedCollector(
    collector,
    (recs) => {
      const changed = store.apply(recs);
      server.publish(changed);
      notifier?.observe(changed);
    },
    (err) => console.error(`[crowsnest] collector: ${errTag(err)}`),
  );
  // Only changes after the initial scan are news; what was already waiting at startup is not announced.
  void guard.started.then(() => notifier?.arm());
  let stopping = false;
  const finished = new Promise<number>((resolve) => {
    const shutdown = (): void => {
      if (stopping) process.exit(1); // second signal: force
      stopping = true;
      void (async () => {
        notifier?.dispose();
        control.close(); // releases held hooks at once, so Claude Code carries on as usual
        try { await guard.stop(); } catch { /* best effort */ }
        try { await server.close(); } catch { /* best effort */ }
        closeStore();
        try { unlinkSync(portFile); } catch { /* already gone */ }
        resolve(0);
      })();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    if (process.platform === 'win32') process.on('SIGBREAK', shutdown);
    if (args.exitOnStdinClose) {
      process.stdin.on('end', shutdown);
      process.stdin.on('error', shutdown);
      process.stdin.resume();
    }
  });

  return finished;
}

// POSIX hook commands run through a shell, so " $ ` and \ are escaped inside double quotes. On Windows paths cannot
// contain `"` and the command keeps the plain "<exe>" "<script>" form from the brief.
function shellQuote(s: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `"${s}"` : `"${s.replace(/["$`\\]/g, '\\$&')}"`;
}

// Throws (Vietnamese message) when the result would not be recognised as ours by install/uninstall.
export function buildHookCommand(execPath: string, clientPath: string, platform: NodeJS.Platform = process.platform): string {
  const command = `${shellQuote(execPath, platform)} ${shellQuote(clientPath, platform)}`;
  if (!isOurs(command)) {
    throw new Error('Đường dẫn cài đặt phải chứa "crowsnest" và "hooks/hook-client" để cài/gỡ hooks an toàn. Hãy chạy từ thư mục crowsnest.');
  }
  return command;
}

function hookCommand(): string | null {
  const client = distFile(path.join('hooks', 'hook-client.js'));
  return client === null ? null : buildHookCommand(process.execPath, client);
}

// Same quoting as hookCommand; must carry the control ownership marker or install/uninstall could not find it again.
export function buildControlCommand(execPath: string, clientPath: string, platform: NodeJS.Platform = process.platform): string {
  const command = `${shellQuote(execPath, platform)} ${shellQuote(clientPath, platform)}`;
  if (!isOursControl(command)) {
    throw new Error('Đường dẫn cài đặt phải chứa "crowsnest" và "hooks/control-client" để cài/gỡ hooks điều khiển an toàn. Hãy chạy từ thư mục crowsnest.');
  }
  return command;
}

function controlCommand(): string | null {
  const client = distFile(path.join('hooks', 'control-client.js'));
  return client === null ? null : buildControlCommand(process.execPath, client);
}

type HookGroup = { hooks?: { command?: unknown }[] };

// Read-only. Same ownership marker as src/hooks/install.ts.
function countOurHooks(settingsFile: string): { state: 'missing' | 'invalid' | 'ok'; events: number; control: number } {
  if (!existsSync(settingsFile)) return { state: 'missing', events: 0, control: 0 };
  try {
    const s = JSON.parse(readFileSync(settingsFile, 'utf8').replace(/^﻿/, '')) as { hooks?: Record<string, unknown> };
    let events = 0;
    for (const ev of HOOK_EVENTS) {
      const list = s.hooks?.[ev];
      if (Array.isArray(list) && list.some((g: HookGroup) => Array.isArray(g?.hooks) && g.hooks.some((h) => isOurs(h?.command)))) events++;
    }
    let control = 0;
    for (const c of CONTROL_HOOKS) {
      const list = s.hooks?.[c.event];
      if (Array.isArray(list) && list.some((g: HookGroup & { matcher?: unknown }) => g?.matcher === c.matcher && Array.isArray(g?.hooks) && g.hooks.some((h) => isOursControl(h?.command)))) control++;
    }
    return { state: 'ok', events, control };
  } catch { return { state: 'invalid', events: 0, control: 0 }; }
}

export interface HooksDeps {
  settingsFile: string;
  dataDir: string;
  command: string | null; // null: dist not built
  controlCommand?: string | null; // undefined: --control not requested; null: requested but dist not built
  log(msg: string): void;
  err(msg: string): void;
}

export async function runHooks(sub: string, d: HooksDeps): Promise<number> {
  const { settingsFile, log } = d;
  if (sub === 'install') {
    if (d.command === null) { d.err('Chưa có dist/hooks/hook-client.js. Chạy `npm run build` trước.'); return 1; }
    if (d.controlCommand === null) { d.err('Chưa có dist/hooks/control-client.js. Chạy `npm run build` trước.'); return 1; }
    const r = installHooks(settingsFile, d.command, undefined, d.controlCommand === undefined ? {} : { controlCommand: d.controlCommand });
    log(r.added === 0 ? 'Hooks đã được cài sẵn, không có thay đổi.' : `Đã cài hooks cho ${r.added} sự kiện vào ${settingsFile}`);
    if (r.backupFile) log(`Bản sao lưu: ${r.backupFile}`);
    return 0;
  }
  if (sub === 'uninstall') {
    const r = uninstallHooks(settingsFile);
    log(r.removed === 0
      ? "Không có hooks của Crow's Nest để gỡ."
      : `Đã gỡ ${r.removed} hook khỏi ${settingsFile} (bản sao lưu *.crowsnest-backup-* nằm cùng thư mục).`);
    return 0;
  }
  const h = countOurHooks(settingsFile);
  if (h.state === 'missing') log(`Hooks: chưa cài (không có ${settingsFile})`);
  else if (h.state === 'invalid') log(`Hooks: không đọc được ${settingsFile}`);
  else log(h.events === 0 ? 'Hooks: chưa cài' : `Hooks: đã cài (${h.events}/${HOOK_EVENTS.length} sự kiện)`);
  if (h.state === 'ok') log(h.control === 0 ? 'Điều khiển: chưa cài (crowsnest hooks install --control)' : `Điều khiển: đã cài (${h.control}/${CONTROL_HOOKS.length} hook)`);
  let port = NaN;
  try { port = Number(readFileSync(path.join(d.dataDir, 'port'), 'utf8').trim()); } catch { /* no file */ }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) log('Máy chủ: không có tệp port');
  else log(`Máy chủ: tệp port = ${port}, ${(await isCrowsnest(port)) ? 'đang chạy' : 'không phản hồi'}`);
  return 0;
}

function runAutostart(sub: string): number {
  if (process.platform !== 'win32') { console.log('Tự chạy khi đăng nhập: chưa hỗ trợ trên hệ điều hành này.'); return 0; }
  const appData = process.env.APPDATA;
  if (!appData) { console.error('Không xác định được %APPDATA%.'); return 1; }
  const msg: Record<AutostartResult, string> = {
    enabled: 'Đã bật tự chạy khi đăng nhập.', 'already-enabled': 'Tự chạy đã được bật sẵn.',
    disabled: 'Đã tắt tự chạy.', 'not-enabled': 'Tự chạy chưa được bật.', unsupported: 'Chưa hỗ trợ.',
  };
  if (sub === 'enable') {
    const main = distFile(path.join('cli', 'main.js'));
    if (main === null) { console.error('Chưa có dist/cli/main.js. Chạy `npm run build` trước.'); return 1; }
    console.log(msg[autostartEnable('win32', appData, process.execPath, main)]);
  } else if (sub === 'disable') console.log(msg[autostartDisable('win32', appData)]);
  else console.log(autostartStatus('win32', appData) === 'enabled' ? 'Tự chạy: đã bật.' : 'Tự chạy: chưa bật.');
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let args: CliArgs;
  try { args = parseArgs(argv); } catch (e) {
    console.error((e as Error).message);
    console.error('Dùng `crowsnest --help` để xem hướng dẫn.');
    return 1;
  }
  switch (args.cmd) {
    case 'help': console.log(HELP); return 0;
    case 'version':
      console.log(packageVersion());
      return 0;
    case 'hooks':
      try {
        return await runHooks(args.sub!, {
          settingsFile: claudePaths().settingsFile, dataDir: dataDir(), command: args.sub === 'install' ? hookCommand() : null,
          ...(args.control ? { controlCommand: controlCommand() } : {}),
          log: (m) => console.log(m), err: (m) => console.error(m),
        });
      } catch (e) { console.error(`Lỗi: ${(e as Error).message}`); return 1; }
    case 'autostart': return runAutostart(args.sub!);
    default: return runStart(args);
  }
}

// Runs when executed directly (src/cli/main.ts, dist/cli/main.js) or via bin/crowsnest.mjs; importing it (tests) does nothing.
function isEntry(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const real = realpathSync(argv1);
    return real === realpathSync(fileURLToPath(import.meta.url)) || real === realpathSync(path.join(packageRoot, 'bin', 'crowsnest.mjs'));
  } catch { return false; }
}

if (isEntry()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e: unknown) => {
    console.error(`Lỗi: ${errTag(e)}`);
    process.exitCode = 1;
  });
}
