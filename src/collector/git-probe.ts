import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '../core/model.ts';
import type { CollectorSink } from '../core/ports.ts';
import { workspaceIdFor } from '../core/conflicts.ts';

// Runs git with an argument array (never a shell). Returns stdout, or null on any failure.
function git(args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile('git', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
        resolve(err ? null : String(stdout));
      });
    } catch {
      resolve(null);
    }
  });
}

// Removes userinfo credentials from URL-style remotes (scp-like "git@host:path" is left alone).
export function stripCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1');
}

export async function probeWorkspace(cwd: string, opts: { timeoutMs?: number } = {}): Promise<Workspace | null> {
  const t = opts.timeoutMs ?? 3000;
  try {
    const rp = await git(['-C', cwd, 'rev-parse', '--show-toplevel', '--git-common-dir', '--is-inside-work-tree'], t);
    if (rp === null) return null;
    const [toplevel, commonDir, inside] = rp.split(/\r?\n/);
    if (!toplevel || !commonDir || inside?.trim() !== 'true') return null;
    const top = path.resolve(toplevel);
    const repoRoot = path.dirname(path.resolve(cwd, commonDir));
    let isWorktree = false;
    try { isWorktree = (await lstat(path.join(top, '.git'))).isFile(); } catch { /* no .git entry */ }

    let branch: string | null = null, dirty: boolean | null = null, ahead: number | null = null, behind: number | null = null;
    const st = await git(['-C', cwd, 'status', '--porcelain=v2', '--branch'], t);
    if (st !== null) {
      dirty = false;
      for (const line of st.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith('# branch.head ')) {
          const h = line.slice('# branch.head '.length).trim();
          branch = h === '(detached)' ? null : h;
        } else if (line.startsWith('# branch.ab ')) {
          const m = /\+(\d+) -(\d+)/.exec(line);
          if (m) { ahead = Number(m[1]); behind = Number(m[2]); }
        } else if (!line.startsWith('#')) {
          dirty = true;
        }
      }
    }
    const remote = (await git(['-C', cwd, 'config', '--get', 'remote.origin.url'], t))?.trim();
    return {
      id: workspaceIdFor(cwd), path: top, repoRoot, remoteUrl: remote ? stripCredentials(remote) : null,
      isWorktree, branch, dirty, ahead, behind, lastCheckedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

function cwdOnly(cwd: string): Workspace {
  return { id: workspaceIdFor(cwd), path: cwd, repoRoot: null, remoteUrl: null, isWorktree: false,
    branch: null, dirty: null, ahead: null, behind: null, lastCheckedAt: Date.now() };
}

interface Entry { cwd: string; active: boolean; lastAt: number; inflight: boolean }

export class GitProbe {
  private readonly minIntervalMs: number;
  private readonly periodicMs: number;
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Set<Promise<void>>();
  private sink: CollectorSink | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: { minIntervalMs?: number; periodicMs?: number } = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? 10_000;
    this.periodicMs = opts.periodicMs ?? 60_000;
  }

  observe(cwd: string, active: boolean): void {
    const id = workspaceIdFor(cwd);
    let e = this.entries.get(id);
    if (!e) {
      e = { cwd, active, lastAt: -Infinity, inflight: false };
      this.entries.set(id, e);
    }
    e.cwd = cwd;
    e.active = active;
    this.maybeProbe(e);
  }

  start(sink: CollectorSink): void {
    this.sink = sink;
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const e of this.entries.values()) if (e.active) this.maybeProbe(e);
    }, this.periodicMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sink = null;
  }

  // Resolves when all in-flight probes have settled (used by tests).
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  private maybeProbe(e: Entry): void {
    if (!this.sink || e.inflight || Date.now() - e.lastAt < this.minIntervalMs) return;
    e.inflight = true;
    e.lastAt = Date.now();
    const p = (async () => {
      const w = (await probeWorkspace(e.cwd)) ?? cwdOnly(e.cwd);
      this.sink?.push([{ kind: 'workspace', value: w }]);
    })().catch(() => {}).finally(() => { e.inflight = false; this.pending.delete(p); });
    this.pending.add(p);
  }
}
