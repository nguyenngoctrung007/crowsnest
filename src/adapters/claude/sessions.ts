import fs from 'node:fs/promises';
import path from 'node:path';
import type { SessionMode } from '../../core/model.ts';

export interface RegistryEntry { pid: number; sessionId: string; cwd: string; kind: string; entrypoint: string | null;
  name: string | null; version: string | null; startedAt: number | null; status: string | null; statusUpdatedAt: number | null;
  waitingFor: string | null }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Reads <pid>.json registry files. Names are filtered by `.json` BEFORE any read, so the
// secret-bearing <pid>.<hash>.key files are never opened. Unreadable/malformed files are skipped.
export async function readRegistry(sessionsDir: string): Promise<RegistryEntry[]> {
  let names: string[];
  try {
    names = await fs.readdir(sessionsDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: RegistryEntry[] = [];
  for (const name of names.filter((n) => /^\d+\.json$/.test(n))) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(sessionsDir, name), 'utf8')) as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object') continue;
      const pid = num(raw.pid);
      const sessionId = str(raw.sessionId);
      if (pid === null || !sessionId) continue;
      out.push({
        pid, sessionId, cwd: str(raw.cwd) ?? '', kind: str(raw.kind) ?? '', entrypoint: str(raw.entrypoint),
        name: str(raw.name), version: str(raw.version), startedAt: num(raw.startedAt),
        status: str(raw.status), statusUpdatedAt: num(raw.statusUpdatedAt), waitingFor: str(raw.waitingFor),
      });
    } catch {
      continue;
    }
  }
  return out;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const INTERACTIVE_ENTRYPOINTS = new Set(['cli', 'claude-vscode', 'claude-jetbrains', 'claude-desktop']);

export function sessionMode(kind: string | null, entrypoint: string | null): SessionMode {
  return kind === 'interactive' || (entrypoint !== null && INTERACTIVE_ENTRYPOINTS.has(entrypoint))
    ? 'interactive' : 'automated';
}
