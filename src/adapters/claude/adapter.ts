// Claude Code adapter: backfills transcripts/registry/task files, then watches them live.
// Read-only on ~/.claude and the temp dir. The cursor store holds tail offsets plus small per-session/job
// summaries so a restart resumes without re-reading (and without overwriting stored fields with partial data).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Job, Session } from '../../core/model.ts';
import type { CollectorQueries, CollectorRecord, CollectorSink } from '../../core/ports.ts';
import { redact } from '../../core/redact.ts';
import type { ClaudePaths } from './paths.ts';
import { isPidAlive, readRegistry, sessionMode, type RegistryEntry } from './sessions.ts';
import { nextStatus, type StatusInput, type StatusState } from './status.ts';
import { readNewLines, type TailState } from './tail.ts';
import { jobStatusFrom, listTaskFiles, parseExitTrailer, readOutputTail, type TaskFile } from './tasks.ts';
import { parseTranscriptLine } from './transcript.ts';

// Key/value persistence (the Store's cursors table). setMany must be atomic; a null value deletes.
export interface CursorStore {
  get(key: string): string | null;
  set(key: string, v: string): void;
  delete(key: string): void;
  setMany(entries: [string, string | null][]): void;
  list(prefix: string): [string, string][];
}

export interface ClaudeAdapterOptions {
  paths: ClaudePaths;
  cursors: CursorStore;
  now?: () => number;
  reconcileMs?: number; // default 5000
  isAlive?: (pid: number) => boolean; // default isPidAlive (injectable for tests)
  onError?: (err: unknown) => void; // failures are retried on the next reconcile; this only reports them
}

const BATCH = 500;
const DEBOUNCE_MS = 150;
const DAY_MS = 24 * 60 * 60 * 1000;
const GC_AFTER_MS = 30 * DAY_MS;
const DETAIL_MAX = 64 * 1024;
const DETAIL_MARGIN = 8 * 1024; // read past the cap so a secret crossing it is redacted whole before truncation
const META_MAX = 64 * 1024;
const TASK_TAIL = 4096;
const HEAD_BYTES = 4096;
const MAX_ID = 200;
const K = { tail: 'claude:tail:', session: 'claude:session:', job: 'claude:job:', agent: 'claude:agent:', live: 'claude:live', rescan: 'claude:rescan:v1:' };
const RESCAN_AFTER_MS = 60 * 60 * 1000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const minOf = (a: number | null, b: number | null | undefined): number | null =>
  b == null ? a : a === null ? b : Math.min(a, b);
const maxOf = (a: number | null, b: number | null | undefined): number | null =>
  b == null ? a : a === null ? b : Math.max(a, b);
const parseJson = (raw: string | null): unknown => { if (raw === null) return null; try { return JSON.parse(raw); } catch { return null; } };

// TailState plus: session id of the file, last line timestamp, the job id used for a subagent file (fixed once
// chosen so a file's usage is never split), and a hash of the first bytes to detect truncate-and-regrow.
interface FileCursor extends TailState { sid?: string; lastTs?: number; job?: string; mtimeMs?: number; headLen?: number; head?: string }

// Persisted per-session accumulator (key claude:session:<id>).
interface SessAcc {
  id: string; name: string | null; pid: number | null; lastPid: number | null;
  startedAt: number | null; lastActivityAt: number | null; endedAt: number | null; model: string | null;
  reg: { kind: string; entrypoint: string | null; version: string | null; cwd: string } | null;
  tx: { entrypoint: string | null; version: string | null; cwd: string | null };
  hookCwd: string | null;
  st: StatusState;
  openJobs: string[]; // ids of jobs still 'running'
  unknownJobs?: string[]; // ids of jobs set to 'unknown' (session died): re-checked when the session lives again
}
// In-memory parser state, per session (pruned after 24 h, dropped when the session ends).
interface Transient { pending: Set<string>; toolStarts: Map<string, number>; bg: Map<string, string>; agents: Map<string, { description: string | null; startedAt: number | null }> }
// Persisted per-job record (key claude:job:<id>).
interface JobBlob { job: Job; metaPath?: string; syncDoneAt?: number }
interface JobAux { metaMtime?: number; finished?: boolean; taskMtime?: number; exitCode?: number | null }

type FileKind = { kind: 'main' } | { kind: 'sub'; agentId: string };

const initialStatus = (): StatusState => ({ status: 'unknown', source: 'inferred', waitingReason: null, lastHookAt: null });

function norm(p: string): string { return process.platform === 'win32' ? p.toLowerCase() : p; }
function isInside(root: string, target: string): boolean {
  const rel = path.relative(norm(root), norm(target));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
function utf8Prefix(buf: Buffer, max: number): Buffer {
  if (buf.length <= max) return buf;
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // never split a multi-byte character
  return buf.subarray(0, end);
}
async function readAt(fh: fsp.FileHandle, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}
async function headHash(file: string, len: number): Promise<string | null> {
  try {
    const fh = await fsp.open(file, 'r');
    try {
      const b = await readAt(fh, 0, len);
      return b.length === len ? createHash('sha1').update(b).digest('hex') : null;
    } finally { await fh.close(); }
  } catch { return null; }
}

export class ClaudeCodeAdapter implements CollectorQueries {
  readonly #paths: ClaudePaths;
  readonly #cursors: CursorStore;
  readonly #now: () => number;
  readonly #reconcileMs: number;
  readonly #isAlive: (pid: number) => boolean;
  readonly #onError: (err: unknown) => void;

  #sink: CollectorSink | null = null;
  #stopped = false;
  #backfilling = false;
  #backfillDone = false;
  #queue: Promise<void> = Promise.resolve();
  #watchers = new Map<string, fs.FSWatcher>();
  #timers = new Map<string, NodeJS.Timeout>();
  #reconcileTimer: NodeJS.Timeout | null = null;
  #generation = 0; // reconcile count

  #sessions = new Map<string, SessAcc>();
  #sessEmitted = new Map<string, string>();
  #transient = new Map<string, Transient>();
  #dirty = new Set<string>();
  #live = new Set<string>();
  #liveWritten = '';
  #registry = new Map<string, RegistryEntry>();
  #alive = new Map<string, boolean>();
  // In-memory only (never persisted): sessions this run saw alive, and the last registry timestamp per session.
  #seenAlive = new Set<string>();
  #regTs = new Map<string, number>();
  #estimatedEnd = new Set<string>(); // endedAt is an estimate: refined once the transcripts were read

  #files = new Map<string, FileCursor>();
  #sessFiles = new Map<string, Set<string>>(); // session id -> transcript files seen
  #retry = new Set<string>(); // files whose processing failed: retried on reconcile
  #deferred = new Map<string, number>(); // unmapped subagent file -> generation it was deferred in
  #jobs = new Map<string, JobBlob>();
  #jobEmitted = new Map<string, string>();
  #jobWritten = new Map<string, string>();
  #jobAux = new Map<string, JobAux>();
  #jobRefresh = new Set<string>();
  #pendingMeta = new Map<string, string>(); // job id -> meta path, for jobs not yet seen
  #agents = new Map<string, string | null>(); // agentId -> Agent tool_use id
  #tasks = new Map<string, TaskFile>(); // taskId -> latest task file
  #fresh = new Set<string>(); // sessions created without a persisted summary
  #rebuilt = new Set<string>(); // transcript files already re-read for such a session

  #out: CollectorRecord[] = [];
  #writes = new Map<string, string | null>();

  constructor(opts: ClaudeAdapterOptions) {
    this.#paths = opts.paths;
    this.#cursors = opts.cursors;
    this.#now = opts.now ?? Date.now;
    this.#reconcileMs = opts.reconcileMs ?? 5000;
    this.#isAlive = opts.isAlive ?? isPidAlive;
    this.#onError = opts.onError ?? (() => {});
  }

  // ---------------------------------------------------------------- lifecycle

  async start(sink: CollectorSink): Promise<void> {
    if (this.#sink) return;
    this.#sink = sink;
    this.#stopped = false;
    await this.#enqueue(async () => {
      await this.#gc();
      const live = parseJson(this.#cursors.get(K.live));
      if (Array.isArray(live)) for (const id of live) if (typeof id === 'string') this.#live.add(id);
      this.#liveWritten = JSON.stringify([...this.#live].sort());
      this.#scheduleRescans();
      this.#repairStaleJobs();
    });
    await this.#enqueue(() => this.#backfill());
    if (this.#stopped) return;
    this.#ensureWatchers();
    this.#reconcileTimer = setInterval(() => { void this.#enqueue(() => this.#reconcile()); }, this.#reconcileMs);
    this.#reconcileTimer.unref();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#reconcileTimer) clearInterval(this.#reconcileTimer);
    this.#reconcileTimer = null;
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    for (const w of this.#watchers.values()) { try { w.close(); } catch { /* already closed */ } }
    this.#watchers.clear();
    await this.#queue;
    this.#sink = null;
  }

  // All state changes run one at a time on this chain; failures are reported and never break it.
  #enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(async () => {
      if (this.#sink === null) return; // stopped (or never started)
      try { await fn(); } catch (err) { try { this.#onError(err); } catch { /* reporter failed */ } }
    });
    this.#queue = run;
    return run;
  }

  #debounce(key: string, fn: () => Promise<void>): void {
    if (this.#stopped) return;
    const prev = this.#timers.get(key);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.#timers.delete(key);
      if (!this.#stopped) void this.#enqueue(async () => { await fn(); await this.#flush(); });
    }, DEBOUNCE_MS);
    t.unref();
    this.#timers.set(key, t);
  }

  #ensureWatchers(): void {
    const { projectsDir, sessionsDir, tempRoot } = this.#paths;
    this.#watch('projects', projectsDir, true, (f) => this.#onProjectsEvent(f));
    this.#watch('sessions', sessionsDir, false, () => this.#debounce('registry', () => this.#refreshRegistry()));
    this.#watch('temp', tempRoot, true, (f) => this.#onTempEvent(f));
  }

  #watch(key: string, dir: string, recursive: boolean, onFile: (name: string | null) => void): void {
    if (this.#stopped || this.#watchers.has(key) || !fs.existsSync(dir)) return;
    try {
      const w = fs.watch(dir, { recursive, persistent: false }, (_ev, name) => onFile(typeof name === 'string' ? name : null));
      w.on('error', () => { try { w.close(); } catch { /* ignore */ } this.#watchers.delete(key); });
      this.#watchers.set(key, w);
    } catch { /* unsupported or vanished: reconcile retries */ }
  }

  #onProjectsEvent(name: string | null): void {
    if (!name) return;
    const abs = path.join(this.#paths.projectsDir, name);
    if (name.endsWith('.jsonl') && this.#classify(abs)) this.#debounce(abs, async () => { await this.#processFile(abs); });
    else if (name.endsWith('.meta.json')) this.#debounce(abs, () => this.#onMeta(abs));
  }

  #onTempEvent(name: string | null): void {
    if (!name || !name.endsWith('.output')) return;
    const abs = path.join(this.#paths.tempRoot, name);
    this.#debounce(abs, () => this.#onTaskFile(abs));
  }

  // Startup GC: tail cursors of vanished files; summaries of sessions ended more than 30 days ago whose
  // transcripts are all gone (a session with an existing file keeps its summary, so nothing is re-read).
  async #gc(): Promise<void> {
    const del: [string, string | null][] = [];
    const present = new Set<string>(); // session ids that still have a transcript file
    for (const [key] of this.#cursors.list(K.tail)) {
      try {
        await fsp.stat(key.slice(K.tail.length));
        const sid = (parseJson(this.#cursors.get(key)) as FileCursor | null)?.sid;
        if (sid) present.add(sid);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') del.push([key, null]);
      }
    }
    for (const [key] of this.#cursors.list(K.rescan)) {
      try { await fsp.stat(key.slice(K.rescan.length)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') del.push([key, null]); }
    }
    const cutoff = this.#now() - GC_AFTER_MS;
    const gone = new Set<string>();
    for (const [key, raw] of this.#cursors.list(K.session)) {
      const acc = parseJson(raw) as SessAcc | null;
      if (!acc || (acc.st?.status === 'ended' && acc.endedAt !== null && acc.endedAt < cutoff && !present.has(acc.id))) {
        del.push([key, null]);
        gone.add(key.slice(K.session.length));
      }
    }
    const goneJobs = new Set<string>();
    for (const [key, raw] of this.#cursors.list(K.job)) {
      const b = parseJson(raw) as JobBlob | null;
      if (!b || !isObj(b.job) || gone.has(b.job.sessionId)) { del.push([key, null]); goneJobs.add(key.slice(K.job.length)); }
    }
    for (const [key, v] of this.#cursors.list(K.agent)) if (goneJobs.has(v)) del.push([key, null]);
    if (gone.size) {
      const live = parseJson(this.#cursors.get(K.live));
      if (Array.isArray(live)) del.push([K.live, JSON.stringify(live.filter((id) => !gone.has(id)).sort())]);
    }
    if (del.length) this.#cursors.setMany(del);
  }

  // One-time-per-start repair of jobs stuck 'running' in the persisted state (e.g. failed Agent launches recorded
  // before failures were detected; their transcripts are read up to EOF so they are never re-parsed). A subagent or
  // background job that is still open, older than 24 h, and whose session process is not alive is set to 'unknown'
  // (not 'failed': the true outcome cannot be known) with endedAt null. If the session lives again the normal
  // recheck path re-evaluates it.
  #repairStaleJobs(): void {
    const cutoff = this.#now() - DAY_MS;
    const writes: [string, string][] = [];
    for (const [key, raw] of this.#cursors.list(K.session)) {
      const acc = parseJson(raw) as SessAcc | null;
      if (!acc || !Array.isArray(acc.openJobs) || !acc.openJobs.length) continue;
      if (acc.pid !== null && acc.pid !== undefined && this.#isAlive(acc.pid)) continue;
      const stale: string[] = [];
      for (const id of acc.openJobs) {
        const blob = this.#job(id);
        if (!blob || blob.job.status !== 'running' || blob.job.sessionId !== acc.id) continue;
        if ((blob.job.startedAt ?? acc.startedAt ?? 0) >= cutoff) continue;
        blob.job = { ...blob.job, status: 'unknown', endedAt: null };
        const json = JSON.stringify(blob);
        writes.push([K.job + id, json]);
        this.#jobWritten.set(id, json);
        this.#jobEmitted.set(id, JSON.stringify(blob.job));
        this.#out.push({ kind: 'job', value: blob.job });
        stale.push(id);
      }
      if (!stale.length) continue;
      acc.openJobs = acc.openJobs.filter((j) => !stale.includes(j));
      acc.unknownJobs = [...new Set([...(acc.unknownJobs ?? []), ...stale])];
      writes.push([key, JSON.stringify(acc)]);
    }
    if (writes.length) this.#cursors.setMany(writes);
  }

  /** @internal sizes of in-memory maps, for tests. */
  _debugSizes(): { tasksOf: (sid: string) => number } {
    return { tasksOf: (sid) => [...this.#tasks.values()].filter((t) => t.sessionId === sid).length };
  }

  // ---------------------------------------------------------------- hooks

  ingestHook(payload: unknown): void {
    if (!isObj(payload) || this.#stopped) return;
    const sid = payload.session_id;
    const event = payload.hook_event_name;
    if (typeof sid !== 'string' || sid.length === 0 || sid.length > MAX_ID) return;
    if (typeof event !== 'string' || event.length === 0 || event.length > MAX_ID) return;
    const cwd = optStr(payload.cwd);
    const input: StatusInput = { source: 'hook', event, notificationType: optStr(payload.notification_type),
      message: optStr(payload.message), toolName: optStr(payload.tool_name), toolUseId: optStr(payload.tool_use_id), at: this.#now() };
    void this.#enqueue(async () => {
      const acc = this.#acc(sid);
      if (event !== 'SessionEnd') this.#seenAlive.add(sid);
      if (cwd && !acc.hookCwd) { acc.hookCwd = cwd; this.#dirty.add(sid); }
      this.#applyStatus(acc, input);
      await this.#flush();
    });
  }

  // ---------------------------------------------------------------- queries

  async readJobOutput(ref: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null> {
    if (typeof ref !== 'string' || !ref || !Number.isFinite(maxBytes) || maxBytes <= 0) return null;
    return readOutputTail(this.#paths.tempRoot, ref, Math.floor(maxBytes));
  }

  async readEventDetail(ref: string): Promise<string | null> {
    if (typeof ref !== 'string') return null;
    const hash = ref.lastIndexOf('#');
    if (hash <= 0) return null;
    const file = ref.slice(0, hash);
    const offText = ref.slice(hash + 1);
    if (!/^\d{1,15}$/.test(offText) || !path.isAbsolute(file)) return null;
    const offset = Number(offText);
    try {
      const root = await fsp.realpath(this.#paths.projectsDir);
      const real = await fsp.realpath(file);
      if (!isInside(root, real) || !real.toLowerCase().endsWith('.jsonl')) return null;
      const fh = await fsp.open(real, 'r');
      try {
        const st = await fh.stat();
        if (!st.isFile() || offset >= st.size) return null;
        const start = offset > 0 ? offset - 1 : 0; // include the previous byte to prove a line start
        const buf = await readAt(fh, start, Math.min(DETAIL_MAX + DETAIL_MARGIN + (offset - start), st.size - start));
        if (offset > 0 && buf[0] !== 0x0a) return null;
        let body = buf.subarray(offset - start);
        const nl = body.indexOf(0x0a);
        if (nl !== -1) body = body.subarray(0, nl);
        let text = body.toString('utf8');
        if (text.endsWith('\r')) text = text.slice(0, -1);
        // Redact first (a secret crossing the cap is still matched whole), then cap at 64 KiB.
        return utf8Prefix(Buffer.from(redact(text), 'utf8'), DETAIL_MAX).toString('utf8');
      } finally { await fh.close(); }
    } catch { return null; }
  }

  // ---------------------------------------------------------------- backfill & reconcile

  // Tail cursors and summaries are persisted only when the whole backfill completed (a stop or crash midway
  // re-reads from the last persisted state; the store dedups). Data records are pushed as they are read.
  async #backfill(): Promise<void> {
    this.#backfilling = true;
    try {
      await this.#refreshRegistry();
      for (const id of this.#live) this.#acc(id);
      const deferred: string[] = [];
      for (const f of await this.#listTranscripts()) {
        if (this.#stopped) return;
        if (!(await this.#processFile(f))) deferred.push(f);
      }
      // Subagent files without a mapping wait until every main transcript was read, then fall back.
      for (const f of deferred) {
        if (this.#stopped) return;
        await this.#processFile(f, true);
      }
      try { for (const tf of await listTaskFiles(this.#paths.tempRoot)) this.#noteTask(tf); } catch { /* temp unreadable */ }
      for (const acc of this.#sessions.values()) {
        if (acc.st.status === 'ended' && this.#estimatedEnd.has(acc.id)) {
          const est = maxOf(acc.lastActivityAt, this.#regTs.get(acc.id) ?? null);
          if (est !== null && est !== acc.endedAt) { acc.endedAt = est; this.#dirty.add(acc.id); }
        }
        if (!this.#registry.has(acc.id)) this.#applyStatus(acc, { source: 'registry', status: null, alive: false, at: this.#now() });
        this.#recheckJobs(acc);
      }
    } finally {
      this.#backfilling = false;
    }
    if (this.#stopped) return;
    await this.#flush();
    this.#backfillDone = true;
  }

  async #reconcile(): Promise<void> {
    if (this.#stopped) return;
    this.#generation++;
    if (!this.#backfillDone) { await this.#backfill(); return; } // an earlier backfill failed midway: resume it
    this.#ensureWatchers();
    await this.#refreshRegistry();
    const liveIds = [...this.#registry.keys()].filter((id) => this.#alive.get(id) === true);
    // Stat the known transcripts of live sessions (catches missed watch events). Discovery: a live session
    // without a known main file is looked up by name; subagent dirs of known main files are listed.
    let projectDirs: string[] | null = null;
    for (const sid of liveIds) {
      if (sid.includes('/') || sid.includes('\\') || sid.includes('..')) continue;
      const files = this.#sessFiles.get(sid) ?? new Set<string>();
      let mains = [...files].filter((f) => this.#classify(f)?.kind === 'main');
      if (!mains.length) {
        projectDirs ??= await this.#subdirs(this.#paths.projectsDir);
        mains = projectDirs.map((d) => path.join(this.#paths.projectsDir, d, `${sid}.jsonl`)).filter((f) => fs.existsSync(f));
      }
      const candidates = new Set([...files, ...mains]);
      for (const m of mains) {
        const subDir = path.join(path.dirname(m), sid, 'subagents');
        let names: string[] = [];
        try { names = await fsp.readdir(subDir); } catch { /* none */ }
        for (const n of names) if (/^agent-[\w-]+\.jsonl$/.test(n)) candidates.add(path.join(subDir, n));
      }
      for (const f of candidates) await this.#processFile(f);
    }
    for (const f of [...this.#retry]) { this.#retry.delete(f); await this.#processFile(f); }
    for (const [f, gen] of [...this.#deferred]) {
      if (gen < this.#generation) { this.#deferred.delete(f); await this.#processFile(f, true); }
    }
    await this.#refreshTasksFor(liveIds);
    for (const sid of liveIds) { const a = this.#sessions.get(sid); if (a) this.#recheckJobs(a); }
    this.#prune();
    await this.#flush();
  }

  async #subdirs(dir: string): Promise<string[]> {
    try { return (await fsp.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); }
    catch { return []; }
  }

  #prune(): void {
    const cutoff = this.#now() - DAY_MS;
    for (const [sid, t] of this.#transient) {
      if (this.#sessions.get(sid)?.st.status === 'ended') { this.#transient.delete(sid); continue; }
      for (const [id, at] of t.toolStarts) if (at < cutoff) { t.toolStarts.delete(id); t.pending.delete(id); }
      for (const id of t.bg.keys()) if (!t.toolStarts.has(id)) t.bg.delete(id);
      for (const id of t.agents.keys()) if (!t.toolStarts.has(id)) t.agents.delete(id);
    }
  }

  async #listTranscripts(): Promise<string[]> {
    const root = this.#paths.projectsDir;
    const found: { file: string; mtimeMs: number }[] = [];
    const add = async (file: string) => {
      try { const st = await fsp.stat(file); if (st.isFile()) found.push({ file, mtimeMs: st.mtimeMs }); } catch { /* vanished */ }
    };
    for (const d of await this.#subdirs(root)) {
      const dir = path.join(root, d);
      let entries: fs.Dirent[] = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl')) await add(path.join(dir, e.name));
        else if (e.isDirectory()) {
          let subs: string[] = [];
          try { subs = await fsp.readdir(path.join(dir, e.name, 'subagents')); } catch { continue; }
          for (const n of subs) if (/^agent-[\w-]+\.jsonl$/.test(n)) await add(path.join(dir, e.name, 'subagents', n));
        }
      }
    }
    return found.sort((a, b) => a.mtimeMs - b.mtimeMs).map((f) => f.file);
  }

  // ---------------------------------------------------------------- registry

  async #refreshRegistry(): Promise<void> {
    const entries = await readRegistry(this.#paths.sessionsDir);
    const at = this.#now();
    const byId = new Map<string, { e: RegistryEntry; alive: boolean }>();
    for (const e of entries) {
      if (!e.sessionId || e.sessionId.length > MAX_ID) continue;
      const alive = this.#isAlive(e.pid);
      const prev = byId.get(e.sessionId);
      if (!prev || (alive && !prev.alive) || (alive === prev.alive && (e.startedAt ?? 0) > (prev.e.startedAt ?? 0))) {
        byId.set(e.sessionId, { e, alive });
      }
    }
    for (const id of [...this.#registry.keys()]) {
      if (byId.has(id)) continue;
      this.#registry.delete(id);
      this.#alive.set(id, false);
      this.#applyStatus(this.#acc(id), { source: 'registry', status: null, alive: false, at });
    }
    for (const [id, { e, alive }] of byId) {
      const acc = this.#acc(id);
      if (acc.lastPid !== e.pid && (acc.lastPid !== null || acc.st.status === 'ended')) {
        // R16b: a different process now owns this session (resume): start its status afresh.
        acc.st = initialStatus();
        acc.endedAt = null;
        this.#dirty.add(id);
      } else if (acc.st.status === 'ended' && alive && acc.endedAt !== null && e.statusUpdatedAt != null
        && e.statusUpdatedAt > acc.endedAt && (e.status === 'busy' || e.status === 'idle' || e.status === 'waiting')) {
        // Ended (e.g. /clear) and later resumed by the same process: the registry reports it again after the end.
        acc.st = initialStatus();
        acc.endedAt = null;
        this.#dirty.add(id);
      }
      const reg = { kind: e.kind, entrypoint: e.entrypoint, version: e.version, cwd: e.cwd };
      if (acc.lastPid !== e.pid || acc.name !== (e.name ?? acc.name) || JSON.stringify(acc.reg) !== JSON.stringify(reg)) {
        acc.lastPid = e.pid; acc.pid = e.pid; acc.name = e.name ?? acc.name; acc.reg = reg;
        this.#dirty.add(id);
      }
      const started = minOf(acc.startedAt, e.startedAt);
      if (started !== acc.startedAt) { acc.startedAt = started; this.#dirty.add(id); }
      if (this.#alive.get(id) !== alive) this.#recheckJobs(acc);
      this.#registry.set(id, e);
      this.#alive.set(id, alive);
      if (alive) this.#seenAlive.add(id);
      if (e.statusUpdatedAt != null) this.#regTs.set(id, e.statusUpdatedAt);
      this.#applyStatus(acc, { source: 'registry', status: e.status, alive, at, waitingFor: e.waitingFor, updatedAt: e.statusUpdatedAt });
    }
  }

  // ---------------------------------------------------------------- sessions

  #recheckJobs(acc: SessAcc): void {
    for (const j of acc.openJobs) this.#jobRefresh.add(j);
    for (const j of acc.unknownJobs ?? []) this.#jobRefresh.add(j);
  }

  #acc(id: string): SessAcc {
    let acc = this.#sessions.get(id);
    if (acc) return acc;
    const p = parseJson(this.#cursors.get(K.session + id)) as SessAcc | null;
    if (p && p.id === id && isObj(p.st) && isObj(p.tx) && Array.isArray(p.openJobs)) {
      acc = p;
      this.#sessEmitted.set(id, JSON.stringify(this.#build(acc)));
    } else {
      acc = { id, name: null, pid: null, lastPid: null, startedAt: null, lastActivityAt: null, endedAt: null, model: null,
        reg: null, tx: { entrypoint: null, version: null, cwd: null }, hookCwd: null, st: initialStatus(), openJobs: [] };
      this.#dirty.add(id);
      this.#fresh.add(id);
    }
    this.#sessions.set(id, acc);
    return acc;
  }

  #transientOf(id: string): Transient {
    let t = this.#transient.get(id);
    if (!t) { t = { pending: new Set(), toolStarts: new Map(), bg: new Map(), agents: new Map() }; this.#transient.set(id, t); }
    return t;
  }

  #applyStatus(acc: SessAcc, input: StatusInput): void {
    const prev = acc.st;
    const next = nextStatus(prev, input);
    if (next === prev) return;
    acc.st = next;
    if (next.status === 'ended' && prev.status !== 'ended') {
      if (input.source === 'hook' || (!this.#backfilling && this.#seenAlive.has(acc.id))) acc.endedAt = this.#now();
      else {
        // Never seen alive by this run (backfill, or a stale registry file after a crash/reboot): the end time is
        // unknown, so use the best estimate rather than "now".
        acc.endedAt = maxOf(acc.lastActivityAt, this.#regTs.get(acc.id) ?? null) ?? this.#now();
        this.#estimatedEnd.add(acc.id);
      }
      for (const j of acc.openJobs) this.#jobRefresh.add(j);
    } else if (next.status !== 'ended') {
      acc.endedAt = null;
      this.#estimatedEnd.delete(acc.id);
    }
    this.#dirty.add(acc.id);
  }

  #build(acc: SessAcc): Session {
    const entrypoint = acc.reg?.entrypoint ?? acc.tx.entrypoint;
    return {
      id: acc.id, agentKind: 'claude-code', agentVersion: acc.reg?.version ?? acc.tx.version,
      mode: sessionMode(acc.reg?.kind || null, entrypoint), cwd: acc.reg?.cwd || acc.tx.cwd || acc.hookCwd || null,
      workspaceId: null, name: acc.name, entrypoint, pid: acc.pid,
      status: acc.st.status, statusSource: acc.st.source, waitingReason: acc.st.waitingReason,
      startedAt: acc.startedAt, lastActivityAt: acc.lastActivityAt, endedAt: acc.endedAt, model: acc.model,
    };
  }

  // ---------------------------------------------------------------- transcripts

  #classify(abs: string): FileKind | null {
    const rel = path.relative(this.#paths.projectsDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const parts = rel.split(path.sep);
    if (parts.length === 2 && parts[1].endsWith('.jsonl')) return { kind: 'main' };
    const m = parts.length === 4 && parts[2] === 'subagents' ? /^agent-([\w-]+)\.jsonl$/.exec(parts[3]) : null;
    return m ? { kind: 'sub', agentId: m[1] } : null;
  }

  #cursor(abs: string): FileCursor {
    let c = this.#files.get(abs);
    if (c) return c;
    c = { offset: 0, size: 0 };
    const p = parseJson(this.#cursors.get(K.tail + abs)) as FileCursor | null;
    if (p && Number.isSafeInteger(p.offset) && p.offset >= 0) c = p; // corrupt: re-read from the start (store dedups)
    this.#files.set(abs, c);
    if (c.sid) this.#noteFile(c.sid, abs);
    return c;
  }

  #noteFile(sid: string, abs: string): void {
    let s = this.#sessFiles.get(sid);
    if (!s) { s = new Set(); this.#sessFiles.set(sid, s); }
    s.add(abs);
  }

  // Returns false when a subagent file was deferred because its Agent tool_use id is not known yet.
  async #processFile(abs: string, allowFallback = false): Promise<boolean> {
    const kind = this.#classify(abs);
    if (!kind) return true;
    try {
      return await this.#readFile(abs, kind, allowFallback);
    } catch (err) {
      this.#retry.add(abs);
      throw err;
    }
  }

  async #readFile(abs: string, kind: FileKind, allowFallback: boolean): Promise<boolean> {
    let st: fs.Stats;
    try { st = await fsp.stat(abs); } catch { return true; }
    if (!st.isFile()) return true;
    let cur = this.#cursor(abs);
    // R26: a transcript with a tail cursor but no summary for its session (resumed old session): re-read it from
    // the start so the session is rebuilt from the whole transcript, not from the new lines only.
    if (cur.offset > 0 && cur.sid && !this.#rebuilt.has(abs)
      && (this.#fresh.has(cur.sid) || (!this.#sessions.has(cur.sid) && this.#cursors.get(K.session + cur.sid) === null))) {
      this.#rebuilt.add(abs);
      cur = { offset: 0, size: 0 };
    }
    const ino = st.ino || undefined;
    const sameFile = cur.ino === undefined || ino === undefined || cur.ino === ino;
    if (sameFile && st.size === cur.size && cur.offset >= st.size && cur.mtimeMs === st.mtimeMs) return true;
    // Truncated and regrown past the old offset (same inode): the head no longer matches, start over.
    if (cur.offset > 0 && cur.headLen && cur.head && (await headHash(abs, cur.headLen)) !== cur.head) {
      cur = { offset: 0, size: 0 };
    }

    // A main transcript read in full by this version needs no later rescan: record the marker.
    if (kind.kind === 'main' && cur.offset === 0 && this.#cursors.get(K.rescan + abs) === null) this.#writes.set(K.rescan + abs, String(st.size));

    let jobId: string | null = null;
    if (kind.kind === 'sub') {
      const resolved = cur.job ?? (await this.#subagentJobId(abs, kind.agentId));
      if (!resolved) {
        if (!allowFallback) {
          if (!this.#deferred.has(abs)) this.#deferred.set(abs, this.#generation);
          return false;
        }
        jobId = `agent-${kind.agentId}`;
      } else {
        jobId = resolved;
      }
      this.#deferred.delete(abs);
    }

    for (;;) {
      if (this.#stopped) return true;
      const r = await readNewLines(abs, cur);
      const restarted = r.state.offset < cur.offset || cur.offset === 0
        || (cur.ino !== undefined && r.state.ino !== undefined && r.state.ino !== cur.ino);
      let sid = restarted ? undefined : cur.sid;
      let lastTs = restarted ? undefined : cur.lastTs;
      if (!sid) sid = this.#findSessionId(r.lines) ?? this.#fallbackSessionId(abs, kind);
      this.#noteFile(sid, abs);
      if (r.lines.length) lastTs = await this.#handleLines(abs, kind, sid, jobId, r.lines, lastTs ?? st.mtimeMs);
      const next: FileCursor = { ...r.state, sid, mtimeMs: st.mtimeMs };
      if (lastTs !== undefined) next.lastTs = lastTs;
      if (jobId) next.job = jobId;
      const headLen = Math.min(HEAD_BYTES, next.offset);
      if (!restarted && cur.headLen === headLen && cur.head) { next.headLen = headLen; next.head = cur.head; }
      else if (headLen > 0) { const h = await headHash(abs, headLen); if (h) { next.headLen = headLen; next.head = h; } }
      cur = next;
      this.#files.set(abs, cur);
      this.#rebuilt.add(abs); // only the first read of a file in this process may trigger the R26 reset
      this.#writes.set(K.tail + abs, JSON.stringify(cur));
      await this.#flush();
      if (!r.more) break;
    }
    if (kind.kind === 'main') await this.#processMappedDeferred();
    return true;
  }

  // Deferred subagent files whose mapping became known (from a main transcript or a meta file).
  async #processMappedDeferred(): Promise<void> {
    for (const f of [...this.#deferred.keys()]) {
      const k = this.#classify(f);
      if (k?.kind === 'sub' && this.#agentOf(k.agentId)) { this.#deferred.delete(f); await this.#processFile(f); }
    }
  }

  #findSessionId(lines: { text: string }[]): string | undefined {
    for (const l of lines) {
      const o = parseJson(l.text);
      if (isObj(o) && typeof o.sessionId === 'string' && o.sessionId && o.sessionId.length <= MAX_ID) return o.sessionId;
    }
    return undefined;
  }

  // Only when no line carries a sessionId: the transcript file is named after its session.
  #fallbackSessionId(abs: string, kind: FileKind): string {
    return kind.kind === 'main' ? path.basename(abs, '.jsonl') : path.basename(path.dirname(path.dirname(abs)));
  }

  async #handleLines(abs: string, kind: FileKind, sid: string, jobId: string | null,
    lines: { text: string; offset: number }[], fallbackTs: number): Promise<number> {
    const acc = this.#acc(sid);
    const t = this.#transientOf(sid);
    if (kind.kind === 'sub' && jobId) this.#attachMeta(jobId, path.join(path.dirname(abs), `agent-${kind.agentId}.meta.json`), sid);
    const ctx = { sessionId: sid, jobId, sourceRef: abs, toolStarts: t.toolStarts, backgroundCommands: t.bg, subagentJobs: t.agents };
    let lastTs = fallbackTs;
    let newest: number | undefined;
    let parsedAny = false;
    let firstTs: number | null = null;
    const misses = new Set<string>(); // ids already known not to be jobs in this pass (no store lookup per repeat)

    for (const line of lines) {
      const p = parseTranscriptLine(line.text, line.offset, ctx);
      if (kind.kind === 'main' && line.text.includes('"agentId"')) this.#learnAgent(line.text, sid);
      if (!p) continue;
      parsedAny = true;
      for (const e of p.toolErrors) this.#failJob(e.id, e.ts, sid, misses);
      const patch = p.sessionPatch;
      const ts = patch.lastActivityAt ?? undefined;
      const recTs = ts ?? lastTs;
      if (ts !== undefined) { lastTs = ts; newest = newest === undefined ? ts : Math.max(newest, ts); firstTs ??= ts; }
      for (const rec of p.records) {
        if (rec.kind === 'job') { this.#upsertJob(rec.value); continue; }
        if (rec.kind === 'event') {
          const v = { ...rec.value };
          if (ts === undefined) v.timestamp = recTs;
          if (kind.kind === 'sub') v.id = `${sid}:agent-${kind.agentId}:${v.id.slice(sid.length + 1)}`;
          this.#out.push({ kind: 'event', value: v });
        } else if (rec.kind === 'usage') {
          this.#out.push({ kind: 'usage', value: ts === undefined ? { ...rec.value, timestamp: recTs } : rec.value });
        } else {
          this.#out.push(rec);
        }
      }
      // R14: per-line patch, min-wins startedAt, max-wins lastActivityAt.
      const s0 = acc.startedAt, l0 = acc.lastActivityAt;
      acc.startedAt = minOf(acc.startedAt, patch.startedAt);
      acc.lastActivityAt = maxOf(acc.lastActivityAt, patch.lastActivityAt);
      if (s0 !== acc.startedAt || l0 !== acc.lastActivityAt) this.#dirty.add(sid);
      const tx = acc.tx;
      const main = kind.kind === 'main';
      const setTx = (k: 'cwd' | 'version' | 'entrypoint', v: string | null | undefined) => {
        if (v && (main || tx[k] === null) && tx[k] !== v) { tx[k] = v; this.#dirty.add(sid); }
      };
      setTx('cwd', patch.cwd); setTx('version', patch.agentVersion); setTx('entrypoint', patch.entrypoint);
      if (main) {
        if (patch.model && !patch.model.startsWith('<') && acc.model !== patch.model) { acc.model = patch.model; this.#dirty.add(sid); }
        for (const id of p.pendingToolUseIds.add) t.pending.add(id);
        for (const id of p.pendingToolUseIds.remove) t.pending.delete(id);
      }
    }

    if (kind.kind === 'sub' && jobId === `agent-${kind.agentId}` && !this.#job(jobId)) {
      this.#upsertJob({ id: jobId, sessionId: sid, kind: 'subagent', description: null, status: 'running', exitCode: null,
        startedAt: firstTs, endedAt: null, outputRef: null });
    }
    // R18d: transcript status input only for live reads (history says nothing about the current state).
    if (kind.kind === 'main' && parsedAny && !this.#backfilling) {
      this.#seenAlive.add(sid);
      this.#applyStatus(acc, { source: 'transcript', pendingToolUseIds: t.pending.size,
        lastActivityAt: acc.lastActivityAt ?? 0, at: this.#now(), ...(newest !== undefined ? { activityAt: newest } : {}) });
    }
    return lastTs;
  }

  // Main transcript tool_result lines carry toolUseResult.agentId for the Agent tool_use they answer.
  #learnAgent(text: string, sid: string): void {
    const o = parseJson(text);
    if (!isObj(o) || !isObj(o.toolUseResult) || !isObj(o.message) || !Array.isArray(o.message.content)) return;
    const agentId = o.toolUseResult.agentId;
    if (typeof agentId !== 'string' || !/^[\w-]{1,100}$/.test(agentId)) return;
    const block = o.message.content.find((b: unknown) => isObj(b) && b.type === 'tool_result' && typeof b.tool_use_id === 'string') as Obj | undefined;
    if (!block) return;
    const toolUseId = block.tool_use_id as string;
    if (toolUseId.length > MAX_ID) return;
    this.#setAgent(agentId, toolUseId);
    if (o.toolUseResult.status === 'completed') {
      const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
      const blob = this.#job(toolUseId);
      if (blob && blob.job.sessionId === sid) {
        blob.syncDoneAt = Number.isNaN(ts) ? this.#now() : ts;
        this.#jobRefresh.add(toolUseId);
      }
    }
  }

  #setAgent(agentId: string, toolUseId: string): void {
    if (this.#agentOf(agentId) === toolUseId) return;
    this.#agents.set(agentId, toolUseId);
    this.#writes.set(K.agent + agentId, toolUseId);
  }

  #agentOf(agentId: string): string | null {
    if (this.#agents.has(agentId)) return this.#agents.get(agentId)!;
    const v = this.#cursors.get(K.agent + agentId);
    this.#agents.set(agentId, v);
    return v;
  }

  // Agent tool_use id for a subagent file: known mapping, else the sibling meta file. null = not known yet.
  async #subagentJobId(abs: string, agentId: string): Promise<string | null> {
    const known = this.#agentOf(agentId);
    if (known) return known;
    const meta = await this.#readMeta(path.join(path.dirname(abs), `agent-${agentId}.meta.json`));
    if (!meta?.toolUseId) return null;
    this.#setAgent(agentId, meta.toolUseId);
    return meta.toolUseId;
  }

  #attachMeta(jobId: string, metaPath: string, sid: string): void {
    const blob = this.#job(jobId);
    if (blob) {
      if (blob.metaPath !== metaPath && blob.job.sessionId === sid) { blob.metaPath = metaPath; this.#jobRefresh.add(jobId); }
    } else {
      this.#pendingMeta.set(jobId, metaPath);
    }
  }

  async #readMeta(file: string): Promise<{ toolUseId: string | null; finished: boolean; mtimeMs: number } | null> {
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > META_MAX) return null;
      const o = parseJson(await fsp.readFile(file, 'utf8'));
      if (!isObj(o)) return null;
      const id = typeof o.toolUseId === 'string' && o.toolUseId.length <= MAX_ID ? o.toolUseId : null;
      return { toolUseId: id, finished: o.finished === true, mtimeMs: st.mtimeMs };
    } catch { return null; }
  }

  async #onMeta(abs: string): Promise<void> {
    const rel = path.relative(this.#paths.projectsDir, abs);
    const parts = rel.split(path.sep);
    const m = parts.length === 4 && parts[2] === 'subagents' ? /^agent-([\w-]+)\.meta\.json$/.exec(parts[3]) : null;
    if (!m) return;
    const meta = await this.#readMeta(abs);
    if (!meta) return;
    if (meta.toolUseId) this.#setAgent(m[1], meta.toolUseId);
    for (const id of [meta.toolUseId, `agent-${m[1]}`]) {
      if (!id) continue;
      const blob = this.#job(id);
      if (!blob) { this.#pendingMeta.set(id, abs); continue; }
      blob.metaPath = abs;
      this.#jobRefresh.add(id);
    }
    await this.#processMappedDeferred();
  }

  // ---------------------------------------------------------------- jobs

  #job(id: string): JobBlob | undefined {
    const mem = this.#jobs.get(id);
    if (mem) return mem;
    const raw = this.#cursors.get(K.job + id);
    const b = parseJson(raw) as JobBlob | null;
    if (!raw || !b || !isObj(b.job) || b.job.id !== id) return undefined;
    this.#jobs.set(id, b);
    this.#jobEmitted.set(id, JSON.stringify(b.job));
    this.#jobWritten.set(id, raw);
    return b;
  }

  #upsertJob(inc: Job): void {
    const ex = this.#job(inc.id);
    let job: Job = ex
      ? { ...ex.job, description: ex.job.description ?? inc.description, startedAt: ex.job.startedAt ?? inc.startedAt,
        outputRef: ex.job.outputRef ?? inc.outputRef }
      : { ...inc };
    // A terminal status from the transcript (failed launch) wins over a running/unknown one; it never undoes a success.
    if (ex && inc.status === 'failed' && ex.job.status !== 'succeeded') {
      job = { ...job, status: 'failed', exitCode: inc.exitCode, endedAt: inc.endedAt };
    }
    const blob: JobBlob = ex ? { ...ex, job } : { job };
    const meta = this.#pendingMeta.get(inc.id);
    if (meta && !blob.metaPath) { blob.metaPath = meta; this.#pendingMeta.delete(inc.id); }
    this.#jobs.set(inc.id, blob);
    this.#jobRefresh.add(inc.id);
  }

  // A tool_result error for an id that is a known, non-terminal job of this session fails it (restart-safe: the
  // job may come from persisted state). Any other id is an ordinary tool error and changes nothing.
  #failJob(id: string, ts: number | null, sid: string, misses: Set<string>): void {
    if (misses.has(id)) return;
    const ex = this.#job(id);
    if (!ex || ex.job.sessionId !== sid) { misses.add(id); return; }
    if (ex.job.status === 'succeeded' || ex.job.status === 'failed') return;
    this.#upsertJob({ ...ex.job, status: 'failed', exitCode: null, endedAt: ts });
  }

  // One-time (per file and marker version) re-read of main transcripts whose session has a job that has been open
  // for over an hour: earlier versions consumed the lines carrying its failure/completion without recording it.
  // Upserts and usage merging are idempotent, so the re-read is harmless.
  #scheduleRescans(): void {
    const cutoff = this.#now() - RESCAN_AFTER_MS;
    const stale = new Set<string>();
    for (const [, raw] of this.#cursors.list(K.session)) {
      const acc = parseJson(raw) as SessAcc | null;
      if (!acc || !Array.isArray(acc.openJobs)) continue;
      for (const id of [...acc.openJobs, ...(acc.unknownJobs ?? [])]) {
        const blob = this.#job(id);
        if (blob && (blob.job.status === 'running' || blob.job.status === 'unknown') && blob.job.sessionId === acc.id
          && (blob.job.startedAt ?? acc.startedAt ?? 0) < cutoff) { stale.add(acc.id); break; }
      }
    }
    if (!stale.size) return;
    const writes: [string, string][] = [];
    for (const [key, raw] of this.#cursors.list(K.tail)) {
      const cur = parseJson(raw) as FileCursor | null;
      const file = key.slice(K.tail.length);
      if (!cur?.sid || !stale.has(cur.sid) || this.#classify(file)?.kind !== 'main') continue;
      if (this.#cursors.get(K.rescan + file) !== null) continue;
      writes.push([K.rescan + file, String(cur.size ?? 0)], [key, JSON.stringify({ offset: 0, size: 0 })]);
    }
    if (writes.length) this.#cursors.setMany(writes);
  }

  #noteTask(tf: TaskFile): void {
    const prev = this.#tasks.get(tf.taskId);
    this.#tasks.set(tf.taskId, tf);
    if ((!prev || prev.mtimeMs !== tf.mtimeMs) && this.#job(tf.taskId)) this.#jobRefresh.add(tf.taskId);
  }

  // Task files of the given sessions only: <tempRoot>/<hash>/<sessionId>/tasks/*.output.
  async #refreshTasksFor(sids: string[]): Promise<void> {
    if (!sids.length) return;
    for (const hash of await this.#subdirs(this.#paths.tempRoot)) {
      for (const sid of sids) {
        if (sid.includes('/') || sid.includes('\\') || sid.includes('..')) continue;
        const dir = path.join(this.#paths.tempRoot, hash, sid, 'tasks');
        let names: string[];
        try { names = await fsp.readdir(dir); } catch { continue; }
        for (const n of names) {
          if (!n.endsWith('.output')) continue;
          const file = path.join(dir, n);
          try {
            const st = await fsp.lstat(file);
            if (st.isFile()) this.#noteTask({ taskId: n.slice(0, -'.output'.length), sessionId: sid, file, mtimeMs: st.mtimeMs });
          } catch { /* vanished */ }
        }
      }
    }
  }

  async #onTaskFile(abs: string): Promise<void> {
    const rel = path.relative(this.#paths.tempRoot, abs);
    const parts = rel.split(path.sep);
    if (parts.length !== 4 || parts[2] !== 'tasks' || !parts[3].endsWith('.output')) return;
    let st: fs.Stats;
    try { st = await fsp.lstat(abs); } catch { return; }
    if (!st.isFile()) return;
    this.#noteTask({ taskId: parts[3].slice(0, -'.output'.length), sessionId: parts[1], file: abs, mtimeMs: st.mtimeMs });
  }

  async #refreshJob(id: string): Promise<void> {
    const blob = this.#job(id);
    if (!blob) return;
    const job = blob.job;
    const aux = this.#jobAux.get(id) ?? {};
    this.#jobAux.set(id, aux);
    const alive = this.#alive.get(job.sessionId) === true;
    const terminal = job.status === 'succeeded' || job.status === 'failed';
    let next: Job = { ...job };
    if (job.kind === 'background_command') {
      const tf = this.#tasks.get(job.id);
      if (tf && tf.sessionId === job.sessionId) {
        if (aux.taskMtime !== tf.mtimeMs) {
          const r = await readOutputTail(this.#paths.tempRoot, tf.file, TASK_TAIL);
          aux.exitCode = r ? parseExitTrailer(r.text) : null;
          aux.taskMtime = tf.mtimeMs;
        }
        const exit = aux.exitCode ?? null;
        next = { ...next, outputRef: tf.file, exitCode: exit, endedAt: exit === null ? null : Math.round(tf.mtimeMs),
          status: jobStatusFrom(exit, alive) };
      } else if (!terminal) {
        next.status = jobStatusFrom(null, alive);
      }
    } else {
      if (blob.metaPath) {
        try {
          const st = await fsp.stat(blob.metaPath);
          if (aux.metaMtime !== st.mtimeMs) {
            const meta = await this.#readMeta(blob.metaPath);
            aux.finished = meta?.finished === true;
            aux.metaMtime = st.mtimeMs;
          }
        } catch { /* meta gone */ }
      }
      const doneAt = aux.finished ? aux.metaMtime : blob.syncDoneAt;
      if (job.status === 'failed') { /* a failed launch is final */ }
      else if (doneAt !== undefined) next = { ...next, status: 'succeeded', endedAt: Math.round(doneAt) };
      else if (!terminal) next = { ...next, status: alive ? 'running' : 'unknown', endedAt: null };
    }
    blob.job = next;
    const acc = this.#acc(job.sessionId);
    const open = acc.openJobs.includes(id);
    if (next.status === 'running' && !open) { acc.openJobs.push(id); this.#dirty.add(acc.id); }
    if (next.status !== 'running' && open) { acc.openJobs = acc.openJobs.filter((j) => j !== id); this.#dirty.add(acc.id); }
    const unk = acc.unknownJobs?.includes(id) ?? false;
    if (next.status === 'unknown' && !unk) { acc.unknownJobs = [...(acc.unknownJobs ?? []), id]; this.#dirty.add(acc.id); }
    if (next.status !== 'unknown' && unk) { acc.unknownJobs = acc.unknownJobs!.filter((j) => j !== id); this.#dirty.add(acc.id); }
    const json = JSON.stringify(next);
    if (this.#jobEmitted.get(id) !== json) {
      this.#out.push({ kind: 'job', value: next });
      this.#jobEmitted.set(id, json);
    }
    const blobJson = JSON.stringify(blob);
    if (this.#jobWritten.get(id) !== blobJson) {
      this.#writes.set(K.job + id, blobJson);
      this.#jobWritten.set(id, blobJson);
    }
  }

  // ---------------------------------------------------------------- emission

  // Pushes buffered records in batches of <= 500, then writes cursors/summaries in one atomic setMany (after the
  // push, so a crash re-reads rather than skips). A failing push or write keeps everything not yet delivered
  // for the next flush. During backfill only data records go out; the rest settles when backfill completes.
  async #flush(): Promise<void> {
    if (!this.#backfilling) {
      const ids = [...this.#jobRefresh];
      this.#jobRefresh.clear();
      for (const id of ids) await this.#refreshJob(id);
      for (const id of this.#dirty) {
        const acc = this.#sessions.get(id);
        if (!acc) continue;
        const s = this.#build(acc);
        const json = JSON.stringify(s);
        if (this.#sessEmitted.get(id) !== json) {
          this.#out.push({ kind: 'session', value: s });
          this.#sessEmitted.set(id, json);
        }
        this.#writes.set(K.session + id, JSON.stringify(acc));
        if (s.status === 'ended') this.#live.delete(id); else this.#live.add(id);
      }
      this.#dirty.clear();
      const live = JSON.stringify([...this.#live].sort());
      if (live !== this.#liveWritten) { this.#writes.set(K.live, live); this.#liveWritten = live; }
    }
    const sink = this.#sink;
    if (!sink) return;
    while (this.#out.length) {
      sink.push(this.#out.slice(0, BATCH)); // throws: the undelivered rest stays in #out
      this.#out.splice(0, BATCH);
    }
    if (this.#backfilling || !this.#writes.size) return;
    this.#cursors.setMany([...this.#writes]);
    this.#writes.clear();
    this.#evict();
  }

  // Drops settled state (persisted above) from memory; it is reloaded from the cursor store when touched again.
  #evict(): void {
    for (const [id, acc] of this.#sessions) {
      if (acc.st.status !== 'ended' || this.#dirty.has(id) || this.#registry.has(id) || acc.openJobs.length) continue;
      this.#sessions.delete(id);
      this.#sessEmitted.delete(id);
      this.#transient.delete(id);
      for (const f of this.#sessFiles.get(id) ?? []) if (!this.#retry.has(f) && !this.#deferred.has(f)) this.#files.delete(f);
      for (const f of this.#sessFiles.get(id) ?? []) this.#rebuilt.delete(f);
      this.#fresh.delete(id);
      this.#sessFiles.delete(id);
      for (const [tid, tf] of this.#tasks) if (tf.sessionId === id) this.#tasks.delete(tid);
      for (const [jid, meta] of this.#pendingMeta) {
        const parts = path.relative(this.#paths.projectsDir, meta).split(path.sep);
        if (parts.length === 4 && parts[1] === id) this.#pendingMeta.delete(jid);
      }
    }
    for (const [id, b] of this.#jobs) {
      if (b.job.status === 'running' || this.#jobRefresh.has(id)) continue;
      this.#jobs.delete(id);
      this.#jobEmitted.delete(id);
      this.#jobWritten.delete(id);
      this.#jobAux.delete(id);
      for (const [aid, jid] of this.#agents) if (jid === id) this.#agents.delete(aid);
    }
  }
}
