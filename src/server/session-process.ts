import { execFile, spawn } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Session } from '../core/model.ts';

// Stops a running session and resumes an ended one.
// Stop only kills a pid whose registry file (<pid>.json, never the secret-bearing *.key files) still names this exact
// session AND whose live process is node.exe/claude.exe created at the time the registry records (procStart), so a
// pid Windows has since given to another process is never touched. Resume never looks for a program in the session
// folder: cmd.exe and claude are both absolute paths (claude found only via drive-absolute PATH entries), the session
// id is shape-checked before it reaches a command line, and the folder only ever becomes the child's cwd.

export interface SessionProcess {
  stop(s: Session): Promise<'ok' | 'not_running' | 'not_supported' | 'failed'>;
  resume(s: Session, dir: string): 'ok' | 'app_not_found' | 'not_supported' | 'bad_id';
}
export interface ProcessInfo { name: string; startMs: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/;
// Anything cmd.exe could treat specially inside a quoted command line, plus control characters.
// eslint-disable-next-line no-control-regex
const CMD_UNSAFE = /["%^&|<>()!\u0000-\u001f\u007f]/;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const PROCESS_NAMES = new Set(['node.exe', 'claude.exe']);
const START_TOLERANCE_MS = 2000;
const FILETIME_UNIX_EPOCH_MS = 11_644_473_600_000n; // 1601-01-01 -> 1970-01-01

// Case-insensitive env lookup (an injected env is a plain object; Windows names are case-insensitive).
const envVar = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() === lower && typeof v === 'string') return v;
  return undefined;
};
const envDir = (env: NodeJS.ProcessEnv, name: string): string | null => {
  const v = envVar(env, name);
  return typeof v === 'string' && DRIVE_ABSOLUTE.test(v) ? v : null;
};

// Absolute path of `claude`, looked up like CreateProcess would but ONLY in drive-absolute PATH entries (never the
// current folder, never a relative entry), or null. A path cmd.exe could misread is refused as well.
// Without a CLI on PATH (Claude Code used only through the VS Code extension), fall back to the native binary
// bundled with the newest installed extension under %USERPROFILE%\.vscode\extensions.
export function resolveClaude(env: NodeJS.ProcessEnv, exists: (p: string) => boolean,
  listDir: (dir: string) => string[] = listOrEmpty): string | null {
  const exts = (envVar(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').map((e) => e.trim())
    .filter((e) => /^\.[A-Za-z0-9]+$/.test(e));
  const dirs = (envVar(env, 'PATH') ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => DRIVE_ABSOLUTE.test(d));
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = path.win32.join(dir, `claude${ext}`);
      if (exists(p)) return CMD_UNSAFE.test(p) ? null : p;
    }
  }
  const home = envDir(env, 'USERPROFILE');
  if (home === null) return null;
  const extDir = path.win32.join(home, '.vscode', 'extensions');
  const versions = listDir(extDir)
    .map((name) => ({ name, v: VSCODE_EXT.exec(name) }))
    .filter((e): e is { name: string; v: RegExpExecArray } => e.v !== null)
    .sort((a, b) => cmpVersion(b.v, a.v));
  for (const { name } of versions) {
    const p = path.win32.join(extDir, name, 'resources', 'native-binary', 'claude.exe');
    if (exists(p)) return CMD_UNSAFE.test(p) ? null : p;
  }
  return null;
}

const VSCODE_EXT = /^anthropic\.claude-code-(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-win32-[a-z0-9]+)?$/;
const cmpVersion = (a: RegExpExecArray, b: RegExpExecArray): number =>
  (Number(a[1]) - Number(b[1])) || (Number(a[2]) - Number(b[2])) || (Number(a[3]) - Number(b[3]));
const listOrEmpty = (dir: string): string[] => {
  try { return readdirSync(dir); } catch { return []; }
};

// The program + argv that open a terminal running `claude --resume <id>`.
// wt: the inner command goes as separate argv items. wt splits its own command line into argv (double quotes group,
// a lone `;` starts a new tab) and rebuilds the child's command line by joining them, quoting an item that contains
// a space, so cmd gets `/d /k "<claude>" --resume <id>` - the same line as the fallback, with no nested quotes for wt
// to mangle. None of the items can hold `;` or `"` (UUID; claude path checked by resolveClaude).
// cmd fallback: cmd receives that exact command line verbatim; `/k ""<claude>" --resume <id>"` strips the outer pair.
export function resumeLaunch(o: { wt: string | null; cmd: string; claude: string; id: string }):
  { file: string; args: string[]; verbatim: boolean } {
  if (o.wt !== null) return { file: o.wt, args: ['-d', '.', o.cmd, '/d', '/k', o.claude, '--resume', o.id], verbatim: false };
  return { file: o.cmd, args: ['/d', '/k', `""${o.claude}" --resume ${o.id}"`], verbatim: true };
}

// Registry procStart: Windows FILETIME (100 ns ticks since 1601) as a decimal string -> Unix ms, or null.
export function procStartMs(v: unknown): number | null {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
  if (typeof s !== 'string' || !/^\d{1,20}$/.test(s)) return null;
  const ms = Number(BigInt(s) / 10_000n - FILETIME_UNIX_EPOCH_MS);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

// lstat, not existsSync: wt.exe is an app execution alias (reparse point) that existsSync reports as missing.
const fileExists = (p: string): boolean => {
  try { lstatSync(p); return true; } catch { return false; }
};
const readOrNull = (p: string): string | null => {
  try { return readFileSync(p, 'utf8'); } catch { return null; }
};

// Fixed script; the pid only arrives through the environment and is cast to [int] again inside.
const PS_SCRIPT = "$ErrorActionPreference='Stop'; "
  + "$p = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + [int]$env:CN_PID); "
  + 'if ($p) { [pscustomobject]@{ name = [string]$p.Name; '
  + 'startMs = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress }';

// Image name and creation time of a live process, via PowerShell/CIM. Null on any doubt (gone, error, odd output).
export function queryProcessInfo(pid: number, o: { env?: NodeJS.ProcessEnv; execFileFn?: typeof execFile } = {}):
  Promise<ProcessInfo | null> {
  const env = o.env ?? process.env;
  const execFn = o.execFileFn ?? execFile;
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(null);
  const ps = path.win32.join(envDir(env, 'SystemRoot') ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve) => {
    try {
      execFn(ps, ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
        { env: { ...env, CN_PID: String(pid) }, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const raw: unknown = JSON.parse(String(stdout));
            if (typeof raw !== 'object' || raw === null) return resolve(null);
            const { name, startMs } = raw as { name?: unknown; startMs?: unknown };
            resolve(typeof name === 'string' && typeof startMs === 'number' && Number.isFinite(startMs) ? { name, startMs } : null);
          } catch { resolve(null); }
        });
    } catch { resolve(null); }
  });
}

export function createSessionProcess(o: { sessionsDir: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean; spawnFn?: typeof spawn; execFileFn?: typeof execFile;
  readFile?: (p: string) => string | null; processInfo?: (pid: number) => Promise<ProcessInfo | null> }): SessionProcess {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const exists = o.exists ?? fileExists;
  const spawnFn = o.spawnFn ?? spawn;
  const execFn = o.execFileFn ?? execFile;
  const readFile = o.readFile ?? readOrNull;
  const processInfo = o.processInfo ?? ((pid: number) => queryProcessInfo(pid, { env }));
  const join = path.win32.join;
  const systemRoot = envDir(env, 'SystemRoot') ?? 'C:\\Windows';

  // The registry's process start (Unix ms) when <pid>.json still names this session, else null.
  const registryStart = (pid: number, id: string): number | null => {
    const text = readFile(path.join(o.sessionsDir, `${pid}.json`));
    if (text === null) return null;
    try {
      const raw: unknown = JSON.parse(text);
      if (typeof raw !== 'object' || raw === null) return null;
      const r = raw as { sessionId?: unknown; pid?: unknown; procStart?: unknown };
      if (r.sessionId !== id || (r.pid !== undefined && r.pid !== pid)) return null;
      return procStartMs(r.procStart);
    } catch { return null; }
  };

  // The live process behind pid is the one the registry describes: right image, created at the recorded time.
  const sameProcess = async (pid: number, startMs: number): Promise<boolean> => {
    let info: ProcessInfo | null;
    try { info = await processInfo(pid); } catch { return false; }
    return info !== null && PROCESS_NAMES.has(info.name.toLowerCase())
      && Math.abs(info.startMs - startMs) <= START_TOLERANCE_MS;
  };

  return {
    async stop(s) {
      if (platform !== 'win32') return 'not_supported';
      const pid = s.pid;
      if (s.status === 'ended' || pid === null || !Number.isSafeInteger(pid) || pid <= 0) return 'not_running';
      const startMs = registryStart(pid, s.id);
      if (startMs === null || !(await sameProcess(pid, startMs))) return 'not_running';
      return new Promise((resolve) => {
        try {
          execFn(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
            { windowsHide: true, timeout: 5000 }, (err) => resolve(err ? 'failed' : 'ok'));
        } catch { resolve('failed'); }
      });
    },
    resume(s, dir) {
      if (platform !== 'win32') return 'not_supported';
      if (typeof s.id !== 'string' || !UUID.test(s.id)) return 'bad_id';
      const cmd = join(systemRoot, 'System32', 'cmd.exe');
      if (!exists(cmd)) return 'app_not_found';
      const claude = resolveClaude(env, exists); // per call: PATH may have changed since start
      if (claude === null) return 'app_not_found';
      const localAppData = envDir(env, 'LOCALAPPDATA');
      const wtPath = localAppData ? join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe') : null;
      const launch = resumeLaunch({ wt: wtPath !== null && exists(wtPath) ? wtPath : null, cmd, claude, id: s.id });
      try {
        const child = spawnFn(launch.file, launch.args, {
          cwd: dir, detached: true, stdio: 'ignore', windowsVerbatimArguments: launch.verbatim,
          // Defence in depth: cmd.exe must not look for programs in the (session) current folder.
          env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
        });
        child.on('error', () => { /* vanished between check and launch */ });
        child.unref();
        return 'ok';
      } catch { return 'app_not_found'; }
    },
  };
}
