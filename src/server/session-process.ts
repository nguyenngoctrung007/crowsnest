import { execFile, spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Session } from '../core/model.ts';

// Stops a running session and resumes an ended one. Stop only kills a pid whose registry file (<pid>.json, never
// the secret-bearing *.key files) still names this exact session, so a reused pid is never touched. The session id
// is shape-checked before it reaches an argv, and the folder only ever becomes the child's cwd.

export interface SessionProcess {
  stop(s: Session): Promise<'ok' | 'not_running' | 'not_supported' | 'failed'>;
  resume(s: Session, dir: string): 'ok' | 'app_not_found' | 'not_supported' | 'bad_id';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/;
const envDir = (env: NodeJS.ProcessEnv, name: string): string | null => {
  const v = env[name];
  return typeof v === 'string' && DRIVE_ABSOLUTE.test(v) ? v : null;
};

// lstat, not existsSync: wt.exe is an app execution alias (reparse point) that existsSync reports as missing.
const fileExists = (p: string): boolean => {
  try { lstatSync(p); return true; } catch { return false; }
};
// Signal 0 only probes; EPERM means the process exists but belongs to someone else.
const isPidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};
const readOrNull = (p: string): string | null => {
  try { return readFileSync(p, 'utf8'); } catch { return null; }
};

export function createSessionProcess(o: { sessionsDir: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean; spawnFn?: typeof spawn; execFileFn?: typeof execFile;
  readFile?: (p: string) => string | null; isAlive?: (pid: number) => boolean }): SessionProcess {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const exists = o.exists ?? fileExists;
  const spawnFn = o.spawnFn ?? spawn;
  const execFn = o.execFileFn ?? execFile;
  const readFile = o.readFile ?? readOrNull;
  const isAlive = o.isAlive ?? isPidAlive;
  const join = path.win32.join;
  const systemRoot = envDir(env, 'SystemRoot') ?? 'C:\\Windows';

  const registryMatches = (pid: number, id: string): boolean => {
    const text = readFile(path.join(o.sessionsDir, `${pid}.json`));
    if (text === null) return false;
    try {
      const raw: unknown = JSON.parse(text);
      return typeof raw === 'object' && raw !== null && (raw as { sessionId?: unknown }).sessionId === id;
    } catch { return false; }
  };

  return {
    async stop(s) {
      if (platform !== 'win32') return 'not_supported';
      const pid = s.pid;
      if (s.status === 'ended' || pid === null || !Number.isInteger(pid) || pid <= 0) return 'not_running';
      if (!registryMatches(pid, s.id) || !isAlive(pid)) return 'not_running';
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
      const localAppData = envDir(env, 'LOCALAPPDATA');
      const wt = localAppData ? join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe') : null;
      const cmd = join(systemRoot, 'System32', 'cmd.exe');
      let file: string; let args: string[];
      if (wt && exists(wt)) { file = wt; args = ['-d', '.', 'cmd.exe', '/k', 'claude', '--resume', s.id]; }
      else if (exists(cmd)) { file = cmd; args = ['/k', 'claude', '--resume', s.id]; }
      else return 'app_not_found';
      try {
        const child = spawnFn(file, args, { cwd: dir, detached: true, stdio: 'ignore' });
        child.on('error', () => { /* vanished between check and launch */ });
        child.unref();
        return 'ok';
      } catch { return 'app_not_found'; }
    },
  };
}
