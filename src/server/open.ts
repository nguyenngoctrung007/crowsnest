import { spawn } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

// Launches a local program in a session or workspace folder. The folder only ever becomes the child's cwd, never
// an argument, so no path needs quoting and nothing in it (`;` for wt, `,` for explorer) can be read as an option.

export type OpenTarget = 'vscode' | 'terminal' | 'explorer';
export interface Launch { file: string; args: string[] }
export type OpenResult = 'ok' | 'app_not_found' | 'not_supported';
export interface Opener { open(target: OpenTarget, dir: string): OpenResult }

const TARGETS: readonly string[] = ['vscode', 'terminal', 'explorer'];
export function isOpenTarget(v: unknown): v is OpenTarget {
  return typeof v === 'string' && TARGETS.includes(v);
}

const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/;
// Only a drive-absolute value is trusted, so a tampered variable cannot point us at a relative or network path.
const envDir = (env: NodeJS.ProcessEnv, name: string): string | null => {
  const v = env[name];
  return typeof v === 'string' && DRIVE_ABSOLUTE.test(v) ? v : null;
};

export function resolveLaunch(target: OpenTarget, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): Launch | null {
  const join = path.win32.join;
  const localAppData = envDir(env, 'LOCALAPPDATA');
  const programFiles = envDir(env, 'ProgramFiles');
  const systemRoot = envDir(env, 'SystemRoot') ?? 'C:\\Windows';
  const candidates: Launch[] = [];
  if (target === 'vscode') {
    if (localAppData) candidates.push({ file: join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'), args: ['.'] });
    if (programFiles) candidates.push({ file: join(programFiles, 'Microsoft VS Code', 'Code.exe'), args: ['.'] });
  } else if (target === 'terminal') {
    if (localAppData) candidates.push({ file: join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'), args: ['-d', '.'] });
    candidates.push({ file: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoExit'] });
  } else {
    candidates.push({ file: join(systemRoot, 'explorer.exe'), args: ['.'] });
  }
  return candidates.find((c) => exists(c.file)) ?? null;
}

const UNC = /^[\\/]{2}/;
const statOrNull = (p: string): { isDirectory(): boolean } | null => {
  try { return statSync(p); } catch { return null; }
};

// Absolute, not UNC (checked before any stat, so a network path is never touched), existing, and a directory.
export function usableDir(dir: string | null, stat: (p: string) => { isDirectory(): boolean } | null = statOrNull): boolean {
  if (typeof dir !== 'string' || dir === '' || dir.includes('\0') || UNC.test(dir)) return false;
  const absolute = process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(dir) : path.isAbsolute(dir);
  return absolute && stat(dir)?.isDirectory() === true;
}

// The folder with every link resolved, or null. Callers check the result with usableDir again.
export function realDir(dir: string): string | null {
  try { return realpathSync.native(dir); } catch { return null; }
}

// lstat, not existsSync: wt.exe is an app execution alias, a reparse point that existsSync reports as missing.
const fileExists = (p: string): boolean => {
  try { lstatSync(p); return true; } catch { return false; }
};

export function createOpener(o: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean;
  spawnFn?: typeof spawn } = {}): Opener {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const exists = o.exists ?? fileExists;
  const spawnFn = o.spawnFn ?? spawn;
  return {
    open(target, dir) {
      if (platform !== 'win32') return 'not_supported';
      const launch = resolveLaunch(target, env, exists);
      if (!launch) return 'app_not_found';
      try {
        const child = spawnFn(launch.file, launch.args, { cwd: dir, detached: true, stdio: 'ignore', windowsHide: false });
        child.on('error', () => { /* the program vanished between the check and the launch; nothing to report */ });
        child.unref();
        return 'ok';
      } catch {
        return 'app_not_found';
      }
    },
  };
}

// Sliding window: at most `max` successful take() calls within any `windowMs`. Refused calls are not counted.
export class RateLimiter {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  #stamps: number[] = [];

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.#max = max; this.#windowMs = windowMs; this.#now = now;
  }

  take(): boolean {
    const now = this.#now();
    this.#stamps = this.#stamps.filter((t) => now - t < this.#windowMs);
    if (this.#stamps.length >= this.#max) return false;
    this.#stamps.push(now);
    return true;
  }
}
