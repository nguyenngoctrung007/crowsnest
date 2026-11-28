// Claude Code adapter: backfills transcripts/registry/task files, then watches them live.
// Read-only on ~/.claude and the temp dir. The cursor store holds tail offsets plus small per-session/job
// summaries so a restart resumes without re-reading (and without overwriting stored fields with partial data).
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

export interface CursorStore { get(key: string): string | null; set(key: string, v: string): void }

export interface ClaudeAdapterOptions {
  paths: ClaudePaths;
  cursors: CursorStore;
  now?: () => number;
  reconcileMs?: number; // default 5000
  isAlive?: (pid: number) => boolean; // default isPidAlive (injectable for tests)
}

const BATCH = 500;
const DEBOUNCE_MS = 150;
const DAY_MS = 24 * 60 * 60 * 1000;
const DETAIL_MAX = 64 * 1024;
const META_MAX = 64 * 1024;
const TASK_TAIL = 4096;
const MAX_ID = 200;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const minOf = (a: number | null, b: number | null | undefined): number | null =>
  b == null ? a : a === null ? b : Math.min(a, b);
const maxOf = (a: number | null, b: number | null | undefined): number | null =>
  b == null ? a : a === null ? b : Math.max(a, b);

interface FileCursor extends TailState { sid?: string; lastTs?: number }

// Persisted per-session accumulator (key claude:session:<id>).
interface SessAcc {
  id: string; name: string | null; pid: number | null; lastPid: number | null;
  startedAt: number | null; lastActivityAt: number | null; endedAt: number | null; model: string | null;
  reg: { kind: string; entrypoint: string | null; version: string | null; cwd: string } | null;
  tx: { entrypoint: string | null; version: string | null; cwd: string | null };
  hookCwd: string | null;
  st: StatusState;
  openJobs: string[]; // ids of jobs still 'running'
}
// In-memory parser state, per session (pruned after 24 h, dropped when the session ends).
interface Transient { pending: Set<string>; toolStarts: Map<string, number>; bg: Map<string, string> }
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

export class ClaudeCodeAdapter implements CollectorQueries {
  readonly #paths: ClaudePaths;
  readonly #cursors: CursorStore;
  readonly #now: () => number;
  readonly #reconcileMs: number;
  readonly #isAlive: (pid: number) => boolean;

  #sink: CollectorSink | null = null;
  #stopped = false;
  #backfilling = false;
  #queue: Promise<void> = Promise.resolve();
  #watchers = new Map<string, fs.FSWatcher>();
  #timers = new Map<string, NodeJS.Timeout>();
  #reconcileTimer: NodeJS.Timeout | null = null;

  #sessions = new Map<string, SessAcc>();
  #sessEmitted = new Map<string, string>();
  #transient = new Map<string, Transient>();
  #dirty = new Set<string>();
  #live = new Set<string>();
  #liveWritten = '';
  #registry = new Map<string, RegistryEntry>();
  #alive = new Map<string, boolean>();

  #files = new Map<string, FileCursor>();
  #jobs = new Map<string, JobBlob>();
  #jobEmitted = new Map<string, string>();
  #jobWritten = new Map<string, string>();
  #jobAux = new Map<string, JobAux>();
  #jobRefresh = new Set<string>();
  #agents = new Map<string, string | null>(); // agentId -> Agent tool_use id
  #tasks = new Map<string, TaskFile>(); // taskId -> latest task file

  #out: CollectorRecord[] = [];
  #writes = new Map<string, string>();

  constructor(opts: ClaudeAdapterOptions) {
    this.#paths = opts.paths;
    this.#cursors = opts.cursors;
    this.#now = opts.now ?? Date.now;
    this.#reconcileMs = opts.reconcileMs ?? 5000;
    this.#isAlive = opts.isAlive ?? isPidAlive;
  }

  // ---------------------------------------------------------------- lifecycle

  async start(sink: CollectorSink): Promise<void> {
    if (this.#sink) return;
    this.#sink = sink;
    this.#stopped = false;
    try {
      const live = JSON.parse(this.#cursors.get('claude:live') ?? '[]') as unknown;
      if (Array.isArray(live)) for (const id of live) if (typeof id === 'string') this.#live.add(id);
    } catch { /* corrupt list: start empty */ }
    this.#liveWritten = JSON.stringify([...this.#live].sort());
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

  // All state changes run one at a time on this chain; failures never break it.
  #enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(async () => {
      if (this.#sink === null) return; // stopped (or never started)
      try { await fn(); } catch { /* keep the adapter alive; the next event/reconcile retries */ }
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
    if (name.endsWith('.jsonl') && this.#classify(abs)) this.#debounce(abs, () => this.#processFile(abs));
    else if (name.endsWith('.meta.json')) this.#debounce(abs, () => this.#onMeta(abs));
  }

  #onTempEvent(name: string | null): void {
    if (!name || !name.endsWith('.output')) return;
    const abs = path.join(this.#paths.tempRoot, name);
    this.#debounce(abs, () => this.#onTaskFile(abs));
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
      message: optStr(payload.message), toolName: optStr(payload.tool_name), at: this.#now() };
    void this.#enqueue(async () => {
      const acc = this.#acc(sid);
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
        const len = Math.min(DETAIL_MAX + (offset - start), st.size - start);
        const buf = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
          const { bytesRead } = await fh.read(buf, got, len - got, start + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        if (offset > 0 && buf[0] !== 0x0a) return null;
        let body = buf.subarray(offset - start, got);
        const nl = body.indexOf(0x0a);
        if (nl !== -1) body = body.subarray(0, nl);
        else { let end = body.length; while (end > 0 && (body[end - 1] & 0xc0) === 0x80) end--; if (end > 0 && body[end - 1] >= 0xc0) end--; body = body.subarray(0, end); }
        let text = body.toString('utf8');
        if (text.endsWith('\r')) text = text.slice(0, -1);
        return redact(text);
      } finally { await fh.close(); }
    } catch { return null; }
  }

  // ---------------------------------------------------------------- backfill & reconcile

  async #backfill(): Promise<void> {
    this.#backfilling = true;
    try {
      await this.#refreshRegistry();
      for (const id of this.#live) this.#acc(id);
      const files = await this.#listTranscripts();
      for (const f of files) {
        if (this.#stopped) return;
        await this.#processFile(f);
      }
      await this.#refreshTasks();
      for (const acc of this.#sessions.values()) {
        if (!this.#registry.has(acc.id)) this.#applyStatus(acc, { source: 'registry', status: null, alive: false, at: this.#now() });
        for (const j of acc.openJobs) this.#jobRefresh.add(j);
      }
    } finally {
      this.#backfilling = false;
    }
    await this.#flush();
  }

  async #reconcile(): Promise<void> {
    if (this.#stopped) return;
    this.#ensureWatchers();
    await this.#refreshRegistry();
    // Stat transcripts of live sessions (catches missed watch events and new files).
    const liveIds = [...this.#registry.keys()].filter((id) => this.#alive.get(id) === true);
    if (liveIds.length) {
      let dirs: string[] = [];
      try {
        dirs = (await fsp.readdir(this.#paths.projectsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch { /* missing */ }
      for (const sid of liveIds) {
        if (sid.includes('/') || sid.includes('\\') || sid.includes('..')) continue;
        for (const d of dirs) {
          const dir = path.join(this.#paths.projectsDir, d);
          await this.#processFile(path.join(dir, `${sid}.jsonl`));
          let subs: string[] = [];
          try { subs = await fsp.readdir(path.join(dir, sid, 'subagents')); } catch { continue; }
          for (const n of subs) if (/^agent-[\w-]+\.jsonl$/.test(n)) await this.#processFile(path.join(dir, sid, 'subagents', n));
        }
      }
    }
    await this.#refreshTasks();
    for (const acc of this.#sessions.values()) for (const j of acc.openJobs) this.#jobRefresh.add(j);
    this.#prune();
    await this.#flush();
  }

  #prune(): void {
    const cutoff = this.#now() - DAY_MS;
    for (const [sid, t] of this.#transient) {
      if (this.#sessions.get(sid)?.st.status === 'ended') { this.#transient.delete(sid); continue; }
      for (const [id, at] of t.toolStarts) if (at < cutoff) { t.toolStarts.delete(id); t.pending.delete(id); }
      for (const id of t.bg.keys()) if (!t.toolStarts.has(id)) t.bg.delete(id);
    }
  }

  async #listTranscripts(): Promise<string[]> {
    const root = this.#paths.projectsDir;
    const found: { file: string; mtimeMs: number }[] = [];
    const add = async (file: string) => {
      try { const st = await fsp.stat(file); if (st.isFile()) found.push({ file, mtimeMs: st.mtimeMs }); } catch { /* vanished */ }
    };
    let dirs: fs.Dirent[] = [];
    try { dirs = await fsp.readdir(root, { withFileTypes: true }); } catch { return []; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, d.name);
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
    let entries: RegistryEntry[];
    try { entries = await readRegistry(this.#paths.sessionsDir); } catch { return; }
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
      }
      const reg = { kind: e.kind, entrypoint: e.entrypoint, version: e.version, cwd: e.cwd };
      if (acc.lastPid !== e.pid || acc.name !== (e.name ?? acc.name) || JSON.stringify(acc.reg) !== JSON.stringify(reg)) {
        acc.lastPid = e.pid; acc.pid = e.pid; acc.name = e.name ?? acc.name; acc.reg = reg;
        this.#dirty.add(id);
      }
      const started = minOf(acc.startedAt, e.startedAt);
      if (started !== acc.startedAt) { acc.startedAt = started; this.#dirty.add(id); }
      if (this.#alive.get(id) !== alive) for (const j of acc.openJobs) this.#jobRefresh.add(j);
      this.#registry.set(id, e);
      this.#alive.set(id, alive);
      this.#applyStatus(acc, { source: 'registry', status: e.status, alive, at });
    }
  }

  // ---------------------------------------------------------------- sessions

  #acc(id: string): SessAcc {
    let acc = this.#sessions.get(id);
    if (acc) return acc;
    const raw = this.#cursors.get(`claude:session:${id}`);
    if (raw) {
      try {
        const p = JSON.parse(raw) as SessAcc;
        if (p && p.id === id && p.st && p.tx && Array.isArray(p.openJobs)) acc = p;
      } catch { /* corrupt: rebuild */ }
    }
    if (acc) {
      this.#sessEmitted.set(id, JSON.stringify(this.#build(acc)));
    } else {
      acc = { id, name: null, pid: null, lastPid: null, startedAt: null, lastActivityAt: null, endedAt: null, model: null,
        reg: null, tx: { entrypoint: null, version: null, cwd: null }, hookCwd: null, st: initialStatus(), openJobs: [] };
      this.#dirty.add(id);
    }
    this.#sessions.set(id, acc);
    return acc;
  }

  #transientOf(id: string): Transient {
    let t = this.#transient.get(id);
    if (!t) { t = { pending: new Set(), toolStarts: new Map(), bg: new Map() }; this.#transient.set(id, t); }
    return t;
  }

  #applyStatus(acc: SessAcc, input: StatusInput): void {
    const prev = acc.st;
    const next = nextStatus(prev, input);
    if (next === prev) return;
    acc.st = next;
    if (next.status === 'ended' && prev.status !== 'ended') {
      acc.endedAt = this.#backfilling && input.source !== 'hook' ? (acc.lastActivityAt ?? this.#now()) : this.#now();
      for (const j of acc.openJobs) this.#jobRefresh.add(j);
    } else if (next.status !== 'ended') {
      acc.endedAt = null;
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
    const raw = this.#cursors.get(`claude:tail:${abs}`);
    if (raw) {
      try {
        const p = JSON.parse(raw) as FileCursor;
        if (p && Number.isSafeInteger(p.offset) && p.offset >= 0) c = p;
      } catch { /* corrupt: re-read from the start (store dedups) */ }
    }
    this.#files.set(abs, c);
    return c;
  }

  async #processFile(abs: string): Promise<void> {
    const kind = this.#classify(abs);
    if (!kind) return;
    let st: fs.Stats;
    try { st = await fsp.stat(abs); } catch { return; }
    if (!st.isFile()) return;
    let cur = this.#cursor(abs);
    const ino = st.ino || undefined;
    const sameFile = cur.ino === undefined || ino === undefined || cur.ino === ino;
    if (sameFile && st.size === cur.size && cur.offset >= st.size) return; // nothing new

    for (;;) {
      if (this.#stopped && !this.#backfilling) return;
      let r: Awaited<ReturnType<typeof readNewLines>>;
      try { r = await readNewLines(abs, cur); } catch { return; }
      const restarted = r.state.offset < cur.offset || (cur.ino !== undefined && r.state.ino !== undefined && r.state.ino !== cur.ino);
      let sid = restarted ? undefined : cur.sid;
      let lastTs = restarted ? undefined : cur.lastTs;
      if (!sid) sid = this.#findSessionId(r.lines) ?? this.#fallbackSessionId(abs, kind);
      if (r.lines.length) lastTs = await this.#handleLines(abs, kind, sid, r.lines, lastTs ?? st.mtimeMs);
      cur = { ...r.state, sid, ...(lastTs !== undefined ? { lastTs } : {}) };
      this.#files.set(abs, cur);
      this.#writes.set(`claude:tail:${abs}`, JSON.stringify(cur));
      await this.#flush();
      if (!r.more) return;
    }
  }

  #findSessionId(lines: { text: string }[]): string | undefined {
    for (const l of lines) {
      try {
        const o = JSON.parse(l.text) as unknown;
        if (isObj(o) && typeof o.sessionId === 'string' && o.sessionId && o.sessionId.length <= MAX_ID) return o.sessionId;
      } catch { /* not json */ }
    }
    return undefined;
  }

  // Only when no line carries a sessionId: the transcript file is named after its session.
  #fallbackSessionId(abs: string, kind: FileKind): string {
    return kind.kind === 'main' ? path.basename(abs, '.jsonl') : path.basename(path.dirname(path.dirname(abs)));
  }

  async #handleLines(abs: string, kind: FileKind, sid: string, lines: { text: string; offset: number }[], fallbackTs: number): Promise<number> {
    const acc = this.#acc(sid);
    const t = this.#transientOf(sid);
    let jobId: string | null = null;
    if (kind.kind === 'sub') jobId = await this.#subagentJobId(abs, kind.agentId, sid);
    const ctx = { sessionId: sid, jobId, sourceRef: abs, toolStarts: t.toolStarts, backgroundCommands: t.bg };
    let lastTs = fallbackTs;
    let newest: number | undefined;
    let parsedAny = false;
    let firstTs: number | null = null;

    for (const line of lines) {
      const p = parseTranscriptLine(line.text, line.offset, ctx);
      if (kind.kind === 'main' && line.text.includes('"agentId"')) this.#learnAgent(line.text, sid);
      if (!p) continue;
      parsedAny = true;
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
    if (kind.kind === 'main' && parsedAny) {
      this.#applyStatus(acc, { source: 'transcript', pendingToolUseIds: t.pending.size,
        lastActivityAt: acc.lastActivityAt ?? 0, at: this.#now(), ...(newest !== undefined ? { activityAt: newest } : {}) });
    }
    return lastTs;
  }

  // Main transcript tool_result lines carry toolUseResult.agentId for the Agent tool_use they answer.
  #learnAgent(text: string, sid: string): void {
    let o: unknown;
    try { o = JSON.parse(text); } catch { return; }
    if (!isObj(o) || !isObj(o.toolUseResult) || !isObj(o.message) || !Array.isArray(o.message.content)) return;
    const agentId = o.toolUseResult.agentId;
    if (typeof agentId !== 'string' || !/^[\w-]{1,100}$/.test(agentId)) return;
    const block = o.message.content.find((b: unknown) => isObj(b) && b.type === 'tool_result' && typeof b.tool_use_id === 'string') as Obj | undefined;
    if (!block) return;
    const toolUseId = block.tool_use_id as string;
    this.#setAgent(agentId, toolUseId);
    if (o.toolUseResult.status === 'completed') {
      const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
      const blob = this.#jobs.get(toolUseId) ?? this.#loadJob(toolUseId);
      if (blob && blob.job.sessionId === sid) {
        blob.syncDoneAt = Number.isNaN(ts) ? this.#now() : ts;
        this.#jobRefresh.add(toolUseId);
      }
    }
  }

  #setAgent(agentId: string, toolUseId: string): void {
    if (this.#agentOf(agentId) === toolUseId) return;
    this.#agents.set(agentId, toolUseId);
    this.#writes.set(`claude:agent:${agentId}`, toolUseId);
  }

  #agentOf(agentId: string): string | null {
    if (this.#agents.has(agentId)) return this.#agents.get(agentId)!;
    const v = this.#cursors.get(`claude:agent:${agentId}`);
    this.#agents.set(agentId, v);
    return v;
  }

  async #subagentJobId(abs: string, agentId: string, sid: string): Promise<string> {
    const metaPath = path.join(path.dirname(abs), `agent-${agentId}.meta.json`);
    let toolUseId = this.#agentOf(agentId);
    if (!toolUseId) {
      const meta = await this.#readMeta(metaPath);
      if (meta?.toolUseId) { toolUseId = meta.toolUseId; this.#setAgent(agentId, toolUseId); }
    }
    const jobId = toolUseId ?? `agent-${agentId}`;
    this.#attachMeta(jobId, metaPath, sid);
    return jobId;
  }

  #attachMeta(jobId: string, metaPath: string, sid: string): void {
    const blob = this.#jobs.get(jobId) ?? this.#loadJob(jobId);
    if (blob) {
      if (blob.metaPath !== metaPath && blob.job.sessionId === sid) { blob.metaPath = metaPath; this.#jobRefresh.add(jobId); }
    } else {
      this.#pendingMeta.set(jobId, metaPath);
    }
  }
  #pendingMeta = new Map<string, string>(); // job id -> meta path, for jobs not yet seen

  async #readMeta(file: string): Promise<{ toolUseId: string | null; finished: boolean; mtimeMs: number } | null> {
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > META_MAX) return null;
      const o = JSON.parse(await fsp.readFile(file, 'utf8')) as unknown;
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
      const blob = this.#jobs.get(id) ?? this.#loadJob(id);
      if (!blob) { this.#pendingMeta.set(id, abs); continue; }
      blob.metaPath = abs;
      this.#jobRefresh.add(id);
    }
  }

  // ---------------------------------------------------------------- jobs

  #loadJob(id: string): JobBlob | undefined {
    const raw = this.#cursors.get(`claude:job:${id}`);
    if (!raw) return undefined;
    try {
      const b = JSON.parse(raw) as JobBlob;
      if (!b || !isObj(b.job) || b.job.id !== id) return undefined;
      this.#jobs.set(id, b);
      this.#jobEmitted.set(id, JSON.stringify(b.job));
      this.#jobWritten.set(id, raw);
      return b;
    } catch { return undefined; }
  }

  #job(id: string): JobBlob | undefined { return this.#jobs.get(id) ?? this.#loadJob(id); }

  #upsertJob(inc: Job): void {
    const ex = this.#job(inc.id);
    const job: Job = ex
      ? { ...ex.job, description: ex.job.description ?? inc.description, startedAt: ex.job.startedAt ?? inc.startedAt,
        outputRef: ex.job.outputRef ?? inc.outputRef }
      : { ...inc };
    const blob: JobBlob = ex ? { ...ex, job } : { job };
    const meta = this.#pendingMeta.get(inc.id);
    if (meta && !blob.metaPath) { blob.metaPath = meta; this.#pendingMeta.delete(inc.id); }
    this.#jobs.set(inc.id, blob);
    this.#jobRefresh.add(inc.id);
  }

  async #refreshTasks(): Promise<void> {
    let list: TaskFile[];
    try { list = await listTaskFiles(this.#paths.tempRoot); } catch { return; }
    for (const tf of list) {
      const prev = this.#tasks.get(tf.taskId);
      this.#tasks.set(tf.taskId, tf);
      if (!prev || prev.mtimeMs !== tf.mtimeMs) if (this.#job(tf.taskId)) this.#jobRefresh.add(tf.taskId);
    }
  }

  async #onTaskFile(abs: string): Promise<void> {
    const rel = path.relative(this.#paths.tempRoot, abs);
    const parts = rel.split(path.sep);
    if (parts.length !== 4 || parts[2] !== 'tasks' || !parts[3].endsWith('.output')) return;
    let st: fs.Stats;
    try { st = await fsp.lstat(abs); } catch { return; }
    if (!st.isFile()) return;
    const taskId = parts[3].slice(0, -'.output'.length);
    this.#tasks.set(taskId, { taskId, sessionId: parts[1], file: abs, mtimeMs: st.mtimeMs });
    if (this.#job(taskId)) this.#jobRefresh.add(taskId);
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
      if (doneAt !== undefined) next = { ...next, status: 'succeeded', endedAt: Math.round(doneAt) };
      else if (!terminal) next = { ...next, status: alive ? 'running' : 'unknown', endedAt: null };
    }
    blob.job = next;
    const acc = this.#acc(job.sessionId);
    const open = acc.openJobs.includes(id);
    if (next.status === 'running' && !open) { acc.openJobs.push(id); this.#dirty.add(acc.id); }
    if (next.status !== 'running' && open) { acc.openJobs = acc.openJobs.filter((j) => j !== id); this.#dirty.add(acc.id); }
    const json = JSON.stringify(next);
    if (this.#jobEmitted.get(id) !== json) {
      this.#out.push({ kind: 'job', value: next });
      this.#jobEmitted.set(id, json);
    }
    const blobJson = JSON.stringify(blob);
    if (this.#jobWritten.get(id) !== blobJson) {
      this.#writes.set(`claude:job:${id}`, blobJson);
      this.#jobWritten.set(id, blobJson);
    }
  }

  // ---------------------------------------------------------------- emission

  // Pushes buffered records in batches of <= 500, then persists cursors/summaries (after the push, so a crash
  // re-reads rather than skips). During backfill only data records go out; sessions/jobs settle at the end.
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
        this.#writes.set(`claude:session:${id}`, JSON.stringify(acc));
        if (s.status === 'ended') this.#live.delete(id); else this.#live.add(id);
      }
      this.#dirty.clear();
      const live = JSON.stringify([...this.#live].sort());
      if (live !== this.#liveWritten) { this.#writes.set('claude:live', live); this.#liveWritten = live; }
    }
    const sink = this.#sink;
    if (!sink) return;
    const out = this.#out;
    this.#out = [];
    for (let i = 0; i < out.length; i += BATCH) sink.push(out.slice(i, i + BATCH));
    const writes = this.#writes;
    this.#writes = new Map();
    for (const [k, v] of writes) this.#cursors.set(k, v);
  }
}
