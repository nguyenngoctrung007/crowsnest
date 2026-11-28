import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '../core/model.ts';
import type { CollectorSink } from '../core/ports.ts';
import { workspaceIdFor } from '../core/conflicts.ts';

export type GitRunner = (args: string[], timeoutMs: number) => Promise<string | null>;

// Hardening for a read-only observer pointed at untrusted repositories:
// - GIT_OPTIONAL_LOCKS=0 / --no-optional-locks: status must not take index.lock or rewrite the index.
// - core.fsmonitor=false: repo config could otherwise name a command run during status.
// - core.untrackedCache=false: avoids writing the untracked cache.
// Residual risk (not feasible to neutralize generically): clean/smudge filter drivers (`filter.<n>.clean`
// selected by .gitattributes) can run while status re-hashes stat-dirty files. git's safe.directory
// ownership check is left enabled, which blocks repos owned by other users.
const HARDEN = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];

// Runs git with an argument array (never a shell). Returns stdout, or null on any failure.
const runGit: GitRunner = (args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile('git', [...HARDEN, ...args], {
        timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }, (err, stdout) => resolve(err ? null : String(stdout)));
    } catch {
      resolve(null);
    }
  });

// Removes userinfo from URL-style remotes: everything up to the LAST '@' of the authority
// (a password may itself contain '@'). scp-like "git@host:path" is left alone.
export function stripCredentials(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/is.exec(url);
  if (!m) return url;
  const at = m[2]!.lastIndexOf('@');
  return at < 0 ? url : m[1]! + m[2]!.slice(at + 1) + m[3]!;
}

export async function probeWorkspace(
  cwd: string, opts: { timeoutMs?: number; run?: GitRunner } = {},
): Promise<Workspace | null> {
  const t = opts.timeoutMs ?? 3000;
  const git = opts.run ?? runGit;
  try {
    const rp = await git(['-C', cwd, 'rev-parse', '--show-toplevel', '--git-common-dir', '--is-inside-work-tree',
      '--show-superproject-working-tree'], t);
    if (rp === null) return null;
    const [toplevel, commonDir, inside, superproject] = rp.split(/\r?\n/);
    if (!toplevel || !commonDir || inside?.trim() !== 'true') return null;
    const top = path.resolve(toplevel);
    const common = path.resolve(cwd, commonDir);
    const isSubmodule = !!superproject?.trim();
    // Normal repo or linked worktree: common dir is <main>/.git, so repoRoot is its parent.
    // Submodules and separated gitdirs (common dir not named ".git") use their own toplevel.
    const repoRoot = !isSubmodule && path.basename(common) === '.git' ? path.dirname(common) : top;
    let isWorktree = false;
    if (!isSubmodule) {
      try { isWorktree = (await lstat(path.join(top, '.git'))).isFile(); } catch { /* no .git entry */ }
    }

    let branch: string | null = null, dirty: boolean | null = null, ahead: number | null = null, behind: number | null = null;
    const st = await git(['-C', cwd, 'status', '--porcelain=v2', '--branch', '--ignore-submodules=all'], t);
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

interface Entry { cwd: string; active: boolean; lastAt: number; seenAt: number; inflight: boolean; queued: boolean }

const MAX_CONCURRENT = 3;
const EVICT_AFTER_MS = 10 * 60_000;

export class GitProbe {
  private readonly minIntervalMs: number;
  private readonly periodicMs: number;
  private readonly probe: (cwd: string) => Promise<Workspace | null>;
  private readonly entries = new Map<string, Entry>();
  private readonly queue: Entry[] = [];
  private readonly pending = new Set<Promise<void>>();
  private running = 0;
  private sink: CollectorSink | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: { minIntervalMs?: number; periodicMs?: number; probe?: (cwd: string) => Promise<Workspace | null> } = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? 10_000;
    this.periodicMs = opts.periodicMs ?? 60_000;
    this.probe = opts.probe ?? ((cwd) => probeWorkspace(cwd));
  }

  observe(cwd: string, active: boolean): void {
    const id = workspaceIdFor(cwd);
    let e = this.entries.get(id);
    if (!e) {
      e = { cwd, active, lastAt: -Infinity, seenAt: 0, inflight: false, queued: false };
      this.entries.set(id, e);
    }
    e.cwd = cwd;
    e.active = active;
    e.seenAt = Date.now();
    this.enqueue(e);
  }

  start(sink: CollectorSink): void {
    this.sink = sink;
    if (this.timer) return;
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const [id, e] of this.entries) {
        if (e.active) this.enqueue(e);
        else if (!e.inflight && !e.queued && now - e.seenAt > EVICT_AFTER_MS) this.entries.delete(id);
      }
    }, this.periodicMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sink = null;
    for (const e of this.queue) e.queued = false;
    this.queue.length = 0;
  }

  /** @internal test hook: resolves when all queued and in-flight probes have settled. */
  async idle(): Promise<void> {
    while (this.pending.size || this.queue.length) {
      if (this.pending.size) await Promise.all([...this.pending]);
      else await new Promise((r) => setImmediate(r));
    }
  }

  private enqueue(e: Entry): void {
    if (!this.sink || e.inflight || e.queued || Date.now() - e.lastAt < this.minIntervalMs) return;
    e.queued = true;
    e.lastAt = Date.now();
    this.queue.push(e);
    this.pump();
  }

  private pump(): void {
    while (this.running < MAX_CONCURRENT && this.queue.length) {
      const e = this.queue.shift()!;
      e.queued = false;
      e.inflight = true;
      this.running++;
      const p: Promise<void> = (async () => {
        const w = (await this.probe(e.cwd)) ?? cwdOnly(e.cwd);
        this.sink?.push([{ kind: 'workspace', value: w }]);
      })().catch(() => {}).finally(() => {
        e.inflight = false;
        this.running--;
        this.pending.delete(p);
        this.pump();
      });
      this.pending.add(p);
    }
  }
}
