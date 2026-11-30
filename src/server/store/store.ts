import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { Job, JobStatus, Session, SessionMode, SessionStatus, TimelineEvent, TimelineEventType, Usage, Workspace }
  from '../../core/model.ts';
import type { CollectorRecord } from '../../core/ports.ts';
import { MIGRATIONS } from './schema.ts';

type Row = Record<string, unknown>;

const bool = (v: unknown): boolean | null => (v === null || v === undefined ? null : v !== 0);
const sameRow = (a: Row | undefined, b: Row | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);
const marks = (n: number): string => Array.from({ length: n }, () => '?').join(',');

const toSession = (r: Row): Session => ({
  id: r.id as string, agentKind: r.agent_kind as string, agentVersion: r.agent_version as string | null,
  mode: r.mode as SessionMode, cwd: r.cwd as string | null, workspaceId: r.workspace_id as string | null,
  name: r.name as string | null, entrypoint: r.entrypoint as string | null, pid: r.pid as number | null,
  status: r.status as SessionStatus, statusSource: r.status_source as 'hook' | 'inferred',
  waitingReason: r.waiting_reason as string | null, startedAt: r.started_at as number | null,
  lastActivityAt: r.last_activity_at as number | null, endedAt: r.ended_at as number | null, model: r.model as string | null });
const toJob = (r: Row): Job => ({
  id: r.id as string, sessionId: r.session_id as string, kind: r.kind as Job['kind'],
  description: r.description as string | null, status: r.status as JobStatus, exitCode: r.exit_code as number | null,
  startedAt: r.started_at as number | null, endedAt: r.ended_at as number | null, outputRef: r.output_ref as string | null });
const toWorkspace = (r: Row): Workspace => ({
  id: r.id as string, path: r.path as string, repoRoot: r.repo_root as string | null,
  remoteUrl: r.remote_url as string | null, isWorktree: r.is_worktree !== 0, branch: r.branch as string | null,
  dirty: bool(r.dirty), ahead: r.ahead as number | null, behind: r.behind as number | null,
  lastCheckedAt: r.last_checked_at as number | null });
const toUsage = (r: Row): Usage => ({
  messageId: r.message_id as string, sessionId: r.session_id as string, jobId: r.job_id as string | null,
  model: r.model as string | null, timestamp: r.timestamp as number, inputTokens: r.input_tokens as number,
  outputTokens: r.output_tokens as number, cacheCreationTokens: r.cache_creation_tokens as number,
  cacheReadTokens: r.cache_read_tokens as number, thinkingTokens: r.thinking_tokens as number });
const toEvent = (r: Row): TimelineEvent => ({
  id: r.id as string, sessionId: r.session_id as string, jobId: r.job_id as string | null,
  timestamp: r.timestamp as number, type: r.type as TimelineEventType, toolName: r.tool_name as string | null,
  durationMs: r.duration_ms as number | null, snippet: r.snippet as string | null, detailRef: r.detail_ref as string | null });

export class Store {
  readonly #db: DatabaseSync;
  readonly #cache = new Map<string, StatementSync>();

  private constructor(db: DatabaseSync) { this.#db = db; }

  static open(file: string): Store {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const store = new Store(db);
    store.#migrate();
    return store;
  }

  #rollback(): void { try { this.#db.exec('ROLLBACK'); } catch { /* keep original error */ } }

  #migrate(): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.exec('CREATE TABLE IF NOT EXISTS meta (schema_version INTEGER NOT NULL)');
      const row = this.#db.prepare('SELECT schema_version AS v FROM meta').get() as { v: number } | undefined;
      if (!row) this.#db.prepare('INSERT INTO meta (schema_version) VALUES (0)').run();
      for (let i = row?.v ?? 0; i < MIGRATIONS.length; i++) {
        this.#db.exec(MIGRATIONS[i]!);
        this.#db.prepare('UPDATE meta SET schema_version = ?').run(i + 1);
      }
      this.#db.exec('COMMIT');
    } catch (e) { this.#rollback(); throw e; }
  }

  #stmt(sql: string): StatementSync {
    let s = this.#cache.get(sql);
    if (!s) { s = this.#db.prepare(sql); this.#cache.set(sql, s); }
    return s;
  }
  #all(sql: string, ...p: SQLInputValue[]): Row[] { return this.#stmt(sql).all(...p) as Row[]; }
  #get(sql: string, ...p: SQLInputValue[]): Row | undefined { return this.#stmt(sql).get(...p) as Row | undefined; }

  apply(records: CollectorRecord[]): CollectorRecord[] {
    const changed: CollectorRecord[] = [];
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of records) { const c = this.#applyOne(r); if (c) changed.push(c); }
      this.#db.exec('COMMIT');
    } catch (e) { this.#rollback(); throw e; }
    return changed;
  }

  #upsert(table: string, key: string, before: Row | undefined, cols: [string, SQLInputValue][], keepIfNull: string[]): Row | null {
    const names = cols.map(([n]) => n);
    const updates = names.filter((n) => n !== key).map((n) =>
      keepIfNull.includes(n) ? `${n} = COALESCE(excluded.${n}, ${table}.${n})` : `${n} = excluded.${n}`);
    this.#stmt(`INSERT INTO ${table} (${names.join(',')}) VALUES (${marks(names.length)}) ON CONFLICT(${key}) DO UPDATE SET ${updates.join(', ')}`)
      .run(...cols.map(([, v]) => v));
    const after = this.#get(`SELECT * FROM ${table} WHERE ${key} = ?`, cols.find(([n]) => n === key)![1])!;
    return before && sameRow(before, after) ? null : after;
  }

  #applyOne(r: CollectorRecord): CollectorRecord | null {
    switch (r.kind) {
      case 'session': {
        const v = r.value;
        const row = this.#upsert('sessions', 'id', this.#get('SELECT * FROM sessions WHERE id = ?', v.id), [
          ['id', v.id], ['agent_kind', v.agentKind], ['agent_version', v.agentVersion], ['mode', v.mode], ['cwd', v.cwd],
          ['workspace_id', v.workspaceId], ['name', v.name], ['entrypoint', v.entrypoint], ['pid', v.pid],
          ['status', v.status], ['status_source', v.statusSource], ['waiting_reason', v.waitingReason],
          ['started_at', v.startedAt], ['last_activity_at', v.lastActivityAt], ['ended_at', v.endedAt], ['model', v.model]],
        ['workspace_id']);
        return row && { kind: 'session', value: toSession(row) };
      }
      case 'job': {
        const v = r.value;
        const row = this.#upsert('jobs', 'id', this.#get('SELECT * FROM jobs WHERE id = ?', v.id), [
          ['id', v.id], ['session_id', v.sessionId], ['kind', v.kind], ['description', v.description],
          ['status', v.status], ['exit_code', v.exitCode], ['started_at', v.startedAt], ['ended_at', v.endedAt],
          ['output_ref', v.outputRef]], []);
        return row && { kind: 'job', value: toJob(row) };
      }
      case 'workspace': {
        const v = r.value;
        const row = this.#upsert('workspaces', 'id', this.#get('SELECT * FROM workspaces WHERE id = ?', v.id), [
          ['id', v.id], ['path', v.path], ['repo_root', v.repoRoot], ['remote_url', v.remoteUrl],
          ['is_worktree', v.isWorktree ? 1 : 0], ['branch', v.branch],
          ['dirty', v.dirty === null ? null : v.dirty ? 1 : 0], ['ahead', v.ahead], ['behind', v.behind],
          ['last_checked_at', v.lastCheckedAt]], ['repo_root', 'remote_url']);
        return row && { kind: 'workspace', value: toWorkspace(row) };
      }
      case 'event': {
        const v = r.value;
        const row = this.#upsert('events', 'id', this.#get('SELECT * FROM events WHERE id = ?', v.id), [
          ['id', v.id], ['session_id', v.sessionId], ['job_id', v.jobId], ['timestamp', v.timestamp], ['type', v.type],
          ['tool_name', v.toolName], ['duration_ms', v.durationMs], ['snippet', v.snippet], ['detail_ref', v.detailRef]], []);
        return row && { kind: 'event', value: toEvent(row) };
      }
      case 'usage': {
        // R19: the same message can be logged more than once with growing counts. Keep the max of each token
        // column and the earliest timestamp; report a change only when the row is new or a count increased.
        const v = r.value;
        const before = this.#get('SELECT * FROM usage WHERE message_id = ?', v.messageId);
        this.#stmt(`INSERT INTO usage (message_id, session_id, job_id, model, timestamp, input_tokens,
          output_tokens, cache_creation_tokens, cache_read_tokens, thinking_tokens) VALUES (${marks(10)})
          ON CONFLICT(message_id) DO UPDATE SET timestamp = MIN(usage.timestamp, excluded.timestamp),
          input_tokens = MAX(usage.input_tokens, excluded.input_tokens),
          output_tokens = MAX(usage.output_tokens, excluded.output_tokens),
          cache_creation_tokens = MAX(usage.cache_creation_tokens, excluded.cache_creation_tokens),
          cache_read_tokens = MAX(usage.cache_read_tokens, excluded.cache_read_tokens),
          thinking_tokens = MAX(usage.thinking_tokens, excluded.thinking_tokens)`).run(v.messageId, v.sessionId, v.jobId,
          v.model, v.timestamp, v.inputTokens, v.outputTokens, v.cacheCreationTokens, v.cacheReadTokens, v.thinkingTokens);
        if (!before) return r;
        const after = this.#get('SELECT * FROM usage WHERE message_id = ?', v.messageId)!;
        const tokens = ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens', 'thinking_tokens'];
        return tokens.some((c) => (after[c] as number) > (before[c] as number)) ? { kind: 'usage', value: toUsage(after) } : null;
      }
    }
  }

  listSessions(filter: { status?: SessionStatus[]; mode?: SessionMode } = {}): Session[] {
    const where: string[] = []; const p: SQLInputValue[] = [];
    if (filter.status?.length) { where.push(`status IN (${marks(filter.status.length)})`); p.push(...filter.status); }
    if (filter.mode) { where.push('mode = ?'); p.push(filter.mode); }
    return this.#all(`SELECT * FROM sessions${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
      ORDER BY last_activity_at DESC, id`, ...p).map(toSession);
  }
  getSession(id: string): Session | null {
    const r = this.#get('SELECT * FROM sessions WHERE id = ?', id);
    return r ? toSession(r) : null;
  }

  listJobs(filter: { sessionId?: string; status?: JobStatus[]; since?: number }): Job[] {
    const where: string[] = []; const p: SQLInputValue[] = [];
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); p.push(filter.sessionId); }
    if (filter.status?.length) { where.push(`status IN (${marks(filter.status.length)})`); p.push(...filter.status); }
    if (filter.since !== undefined) { where.push('started_at >= ?'); p.push(filter.since); }
    return this.#all(`SELECT * FROM jobs${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
      ORDER BY started_at DESC, id`, ...p).map(toJob);
  }
  // Jobs still running, or ended at or after `since`.
  listActiveJobs(since: number): Job[] {
    return this.#all("SELECT * FROM jobs WHERE status = 'running' OR ended_at >= ? ORDER BY started_at DESC, id", since)
      .map(toJob);
  }

  // Most frequent model per job among its usage rows; ties go to the model seen latest, then the alphabetically first.
  jobModels(jobIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const ids = [...new Set(jobIds)];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.#all(`SELECT job_id, model, COUNT(*) AS n, MAX(timestamp) AS last FROM usage
        WHERE job_id IN (${marks(chunk.length)}) AND model IS NOT NULL GROUP BY job_id, model
        ORDER BY job_id, n DESC, last DESC, model ASC`, ...chunk);
      for (const r of rows) if (!out.has(r.job_id as string)) out.set(r.job_id as string, r.model as string);
    }
    return out;
  }

  getJob(id: string): Job | null {
    const r = this.#get('SELECT * FROM jobs WHERE id = ?', id);
    return r ? toJob(r) : null;
  }

  listEvents(sessionId: string, opts: { before?: number; beforeId?: string; limit: number; types?: TimelineEventType[] }): TimelineEvent[] {
    if (opts.beforeId !== undefined && opts.before === undefined) throw new Error('listEvents: beforeId requires before');
    const where = ['session_id = ?']; const p: SQLInputValue[] = [sessionId];
    if (opts.before !== undefined && opts.beforeId !== undefined) {
      where.push('(timestamp < ? OR (timestamp = ? AND id < ?))'); p.push(opts.before, opts.before, opts.beforeId);
    } else if (opts.before !== undefined) { where.push('timestamp < ?'); p.push(opts.before); }
    if (opts.types?.length) { where.push(`type IN (${marks(opts.types.length)})`); p.push(...opts.types); }
    p.push(Math.min(500, Math.max(1, Math.trunc(opts.limit) || 1))); // limit clamped to 1..500
    return this.#all(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY timestamp DESC, id DESC LIMIT ?`, ...p)
      .map(toEvent);
  }
  // Newest tool_call / assistant_message per session (sessions without one are absent). One indexed lookup per
  // session on (session_id, timestamp): it walks back from the newest event and stops at the first match.
  lastActivityEvents(sessionIds: string[]): Map<string, TimelineEvent> {
    const out = new Map<string, TimelineEvent>();
    for (const id of new Set(sessionIds)) {
      const r = this.#get(`SELECT * FROM events WHERE session_id = ? AND type IN ('tool_call', 'assistant_message')
        ORDER BY timestamp DESC, id DESC LIMIT 1`, id);
      if (r) out.set(id, toEvent(r));
    }
    return out;
  }
  getEvent(id: string): TimelineEvent | null {
    const r = this.#get('SELECT * FROM events WHERE id = ?', id);
    return r ? toEvent(r) : null;
  }

  listWorkspaces(): Workspace[] { return this.#all('SELECT * FROM workspaces ORDER BY id').map(toWorkspace); }
  getWorkspace(id: string): Workspace | null {
    const r = this.#get('SELECT * FROM workspaces WHERE id = ?', id);
    return r ? toWorkspace(r) : null;
  }

  usageRows(range: { from: number; to: number }): (Usage & { workspaceId: string | null })[] {
    return this.#all(`SELECT u.*, s.workspace_id AS workspace_id FROM usage u LEFT JOIN sessions s ON s.id = u.session_id
      WHERE u.timestamp >= ? AND u.timestamp < ? ORDER BY u.timestamp, u.message_id`, range.from, range.to)
      .map((r) => ({ ...toUsage(r), workspaceId: r.workspace_id as string | null }));
  }

  usageForSession(sessionId: string): Usage[] {
    return this.#all('SELECT * FROM usage WHERE session_id = ? ORDER BY timestamp, message_id', sessionId).map(toUsage);
  }

  getCursor(key: string): string | null {
    const r = this.#get('SELECT value FROM cursors WHERE key = ?', key);
    return r ? (r.value as string) : null;
  }
  setCursor(key: string, value: string): void {
    this.#stmt('INSERT INTO cursors (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
  deleteCursor(key: string): void { this.#stmt('DELETE FROM cursors WHERE key = ?').run(key); }
  // Writes (value) or deletes (null) several cursors in one transaction.
  setCursors(entries: Iterable<readonly [string, string | null]>): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      for (const [k, v] of entries) {
        if (v === null) this.deleteCursor(k); else this.setCursor(k, v);
      }
      this.#db.exec('COMMIT');
    } catch (e) { this.#rollback(); throw e; }
  }
  // Cursors whose key starts with `prefix` (literal match), ordered by key.
  listCursors(prefix: string): [string, string][] {
    return this.#all('SELECT key, value FROM cursors WHERE substr(key, 1, ?) = ? ORDER BY key', prefix.length, prefix)
      .map((r) => [r.key as string, r.value as string]);
  }

  close(): void { this.#cache.clear(); this.#db.close(); }
}
