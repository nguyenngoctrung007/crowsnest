// Background command output files: <tempRoot>/<hashDir>/<sessionId>/tasks/<taskId>.output
import fs from 'node:fs/promises';
import path from 'node:path';
import type { JobStatus } from '../../core/model.ts';
import { redact } from '../../core/redact.ts';

export interface TaskFile { taskId: string; sessionId: string; file: string; mtimeMs: number }

async function subdirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name); // symlinks are not directories here
  } catch { return []; }
}

export async function listTaskFiles(tempRoot: string): Promise<TaskFile[]> {
  const out: TaskFile[] = [];
  for (const hash of await subdirs(tempRoot)) {
    for (const sessionId of await subdirs(path.join(tempRoot, hash))) {
      const tasksDir = path.join(tempRoot, hash, sessionId, 'tasks');
      let entries;
      try { entries = await fs.readdir(tasksDir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.output')) continue;
        const file = path.join(tasksDir, e.name);
        try {
          const st = await fs.lstat(file);
          out.push({ taskId: e.name.slice(0, -'.output'.length), sessionId, file, mtimeMs: st.mtimeMs });
        } catch { /* vanished */ }
      }
    }
  }
  return out;
}

export function parseExitTrailer(tail: string): number | null {
  const lines = tail.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const m = /^\[exited with code (-?\d+)\]$/.exec(lines[lines.length - 1]?.trim() ?? '');
  return m ? Number(m[1]) : null;
}

export function jobStatusFrom(exitCode: number | null, sessionAlive: boolean): JobStatus {
  if (exitCode === null) return sessionAlive ? 'running' : 'unknown';
  return exitCode === 0 ? 'succeeded' : 'failed';
}

const ANSI = new RegExp(
  [
    // OSC and DCS/SOS/PM/APC strings: body up to ST (ESC \) or BEL, or to the end of the text when unterminated.
    '\\u001b[\\]PX^_][\\s\\S]*?(?:\\u0007|\\u001b\\\\|$)',
    '\\u001b\\[[0-?]*[ -/]*[@-~]',                         // CSI
    '\\u001b[()*+][0-2AB]',                                // charset designation
    '\\u001b[0-9=>78DEHMNOPVWXZ^_\\\\c]',                  // other two-byte escapes
  ].join('|'),
  'g');
// Bare C0 controls except \t \n \r, plus DEL.
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function norm(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(norm(root), norm(target));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export async function readOutputTail(tempRoot: string, file: string, maxBytes: number):
  Promise<{ text: string; truncated: boolean } | null> {
  try {
    const root = await fs.realpath(tempRoot);
    const real = await fs.realpath(path.resolve(tempRoot, file));
    if (!isInside(root, real)) return null;
    if (!(await fs.lstat(real)).isFile()) return null;
    const fh = await fs.open(real, 'r');
    try {
      const st = await fh.stat();
      if (!st.isFile()) return null;
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const { bytesRead } = await fh.read(buf, got, len - got, st.size - len + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      let start = 0;
      if (st.size > maxBytes) while (start < got && (buf[start] & 0xc0) === 0x80) start++;
      const text = redact(buf.subarray(start, got).toString('utf8').replace(ANSI, '').replace(CONTROLS, ''));
      return { text, truncated: st.size > maxBytes };
    } finally { await fh.close(); }
  } catch { return null; }
}
