# Crow's Nest Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local, read-only web portal that shows every Claude Code session, background job, worktree and token usage on this machine, live.

**Architecture:** One Node process with two separable halves. The **collector** (Claude Code adapter + GitProbe) reads `~/.claude`, `%TEMP%\claude` and hook events and emits agent-agnostic records through a two-channel port (push + query). The **server** stores those records in SQLite, serves a JSON API, a Server-Sent-Events live stream and a static Preact UI on `127.0.0.1`. Server and UI never import adapter code.

**Tech Stack:** Node ≥ 24 (built-ins only at runtime: `node:http`, `node:sqlite`, `node:fs` watch, `node:test`, `node:child_process`), TypeScript (type-stripping in dev, `tsc` emit for publish), Preact + Vite for the UI (build-time only).

**Spec:** [docs/superpowers/specs/2026-11-28-crowsnest-phase1-design.md](../specs/2026-11-28-crowsnest-phase1-design.md)

## Global Constraints

Security first, then lightness. Every task's requirements include these.

- **Zero runtime dependencies.** `dependencies` in `package.json` stays empty. Allowed devDependencies only: `typescript`, `@types/node`, `vite`, `preact`, `@preact/preset-vite`. Adding anything else requires a written justification in the PR/commit message.
- Node `>=24` (`engines`). TypeScript must use erasable syntax only (`erasableSyntaxOnly: true`: no `enum`, no namespaces, no parameter properties).
- Server binds **only `127.0.0.1`**. No auth in phase 1.
- **Read-only** on `~/.claude` and `%TEMP%\claude`. The only write outside Crow's Nest's own data dir is `crowsnest hooks install/uninstall` on `~/.claude/settings.json` (with backup).
- **Never open, read or stat-content `~/.claude/sessions/*.key`.** Session registry reader must filter by `*.json` before any read.
- Stored `snippet` ≤ **150** characters, **after** redaction. No full chat text in the database.
- External processes (`git`) are spawned with `execFile` (no shell), argument arrays only, with a timeout.
- Hook client: total runtime ≤ **1 s**, **always exits 0**, never writes to stdout (stdout of some hooks is interpreted by Claude Code).
- Primary key of a session is Claude's `sessionId`; never derive identity from folder names under `projects/` or `%TEMP%\claude/<hash>/`.
- Headline tokens = `input + output + cacheCreation`; `cacheRead` shown separately; `thinkingTokens` is a subset of `output` and never added.
- `waiting_for_user` = permission prompt or a question the agent asks. The "idle ~60 s" notification stays `idle`.
- No telemetry, no outbound network calls from the app.
- Paths: use `node:path` everywhere; tests must include a Windows-style path and a path with spaces and Vietnamese characters.
- Data dir: `%LOCALAPPDATA%\crowsnest` on Windows, `$XDG_DATA_HOME/crowsnest` or `~/.local/share/crowsnest` elsewhere; overridable by `CROWSNEST_DATA_DIR` (tests use a temp dir).

## Review Focus

Failure modes no happy-path test exercises, most likely first. Each has a pinned test in the owning task.

1. **Half-written JSONL line** (watcher fires mid-append) → the partial line is not parsed or lost; it is parsed once complete. *(Task 6: `tail keeps partial trailing line for next read`)*
2. **Hostile web page in the user's browser** (DNS rebinding, cross-site POST to the hook endpoint) → request rejected; no data read, no fake events injected. *(Task 12: `rejects foreign Host header`, `rejects hook without token`, `rejects hook with Origin header`)*
3. **Crow's Nest not running while hooks are installed** → Claude Code is unaffected; hook client exits 0 in < 1 s. *(Task 13: `hook client exits 0 fast when server is down`)*
4. **Stale session file after a crash** (pid dead) → session shows `ended`, not `working`. *(Task 7: `stale registry file with dead pid is ended`)*
5. **cwd that no longer exists / not a git repo / has spaces and Vietnamese characters** → session still listed, workspace falls back to cwd or remembered repo, GitProbe failure is non-fatal. *(Task 10: `probe of missing dir returns null without throwing`, `path with spaces and unicode`)*

---

## File Structure

```
package.json, tsconfig.json, tsconfig.build.json, .gitignore, README.md
bin/crowsnest.mjs                    # npm bin shim → dist/cli/main.js
src/core/model.ts                    # agent-agnostic types (Session, Job, Workspace, Usage, TimelineEvent)
src/core/ports.ts                    # CollectorSink (push), CollectorQueries (query), Collector
src/core/redact.ts                   # redact(), snippet()
src/core/conflicts.ts                # worktree/repo conflict computation
src/core/paths.ts                    # dataDir(), claude paths defaults (agent-agnostic helpers only)
src/adapters/claude/paths.ts         # ~/.claude + %TEMP%\claude locations
src/adapters/claude/tail.ts          # incremental JSONL reader with offsets
src/adapters/claude/transcript.ts    # JSONL record → normalized records
src/adapters/claude/sessions.ts      # sessions/*.json registry, pid liveness, mode
src/adapters/claude/status.ts        # status state machine (hooks + registry + transcript)
src/adapters/claude/tasks.ts         # background task files, trailer parsing, safe output read
src/adapters/claude/adapter.ts       # ClaudeCodeAdapter: watch, backfill, emit, answer queries
src/collector/git-probe.ts           # git facts per cwd, throttled
src/collector/collector.ts           # composes adapters + GitProbe into one Collector
src/server/store/schema.ts           # SQL DDL + migrations
src/server/store/store.ts            # Store class (node:sqlite)
src/server/usage.ts                  # aggregation, cost, burn rate
src/server/pricing.ts                # pricing table load (data/pricing.json)
src/server/security.ts               # host/origin checks, headers, body limit, token
src/server/sse.ts                    # SSE hub
src/server/http.ts                   # router, API, static serving, hook ingest
src/hooks/hook-client.ts             # the program Claude Code runs as a hook
src/hooks/install.ts                 # settings.json install/uninstall
src/cli/main.ts                      # `crowsnest` CLI
src/cli/autostart.ts                 # Windows login autostart
data/pricing.json                    # per-model prices (USD per 1M tokens)
web/                                 # Vite + Preact UI (built to dist/web)
test/**                              # node:test files mirroring src/, fixtures in test/fixtures
```

---

### Task 1: Project scaffold, tooling and boundary guard

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.build.json`, `.gitignore`, `bin/crowsnest.mjs`, `test/boundaries.test.ts`

**Interfaces:**
- Produces: npm scripts `test` (`node --test --experimental-test-coverage "test/**/*.test.ts"`), `typecheck` (`tsc --noEmit`), `build` (`tsc -p tsconfig.build.json && vite build web`), `dev` (`node --disable-warning=ExperimentalWarning src/cli/main.ts`).

- [ ] **Step 1:** Create `package.json`: `"name": "crowsnest"`, `"type": "module"`, `"engines": {"node": ">=24"}`, `"bin": {"crowsnest": "bin/crowsnest.mjs"}`, `"files": ["bin","dist","data"]`, empty `dependencies`, the five allowed devDependencies (pinned exact versions), the scripts above. `tsconfig.json`: `strict`, `noEmit`, `module/moduleResolution: "nodenext"`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`. `tsconfig.build.json` extends it with `noEmit: false`, `outDir: "dist"`, `rewriteRelativeImportExtensions: true`, includes `src` only. `.gitignore`: `node_modules`, `dist`, `*.db`, `coverage`. `bin/crowsnest.mjs` imports `../dist/cli/main.js` (Node cannot strip types under `node_modules`, hence the build).
- [ ] **Step 2: Write the failing test** `test/boundaries.test.ts`:
  - `core imports nothing outside core`: every `import` specifier in `src/core/**` resolves inside `src/core` or is a `node:` builtin.
  - `server and web never import adapters`: no file in `src/server/**` or `web/src/**` contains an import path matching `/adapters\//`.
  - `no runtime dependencies`: `package.json.dependencies` is absent or `{}`.
  - `never references session key files`: no file in `src/**` contains the string `.key'` or `".key"` except `src/adapters/claude/sessions.ts`, where it appears only in the exclusion filter.
- [ ] **Step 3:** Run `npm install && npm test` → PASS on the empty tree (the guard must tolerate missing folders), and it keeps guarding every later task. Sanity-check it by temporarily adding `src/server/x.ts` with `import '../adapters/claude/x.ts'` → FAIL, then delete it.
- [ ] **Step 4:** Run `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `chore: scaffold crowsnest with zero runtime deps and boundary guard`.

### Task 2: Core model and ports

**Files:**
- Create: `src/core/model.ts`, `src/core/ports.ts`, `src/core/paths.ts`
- Test: `test/core/ports.test.ts`

**Interfaces (Produces, used by every later task):**
```ts
// model.ts
export type AgentKind = 'claude-code' | (string & {});
export type SessionStatus = 'working' | 'waiting_for_user' | 'idle' | 'ended' | 'unknown';
export type SessionMode = 'interactive' | 'automated';
export interface Session { id: string; agentKind: AgentKind; agentVersion: string | null; mode: SessionMode;
  cwd: string | null; workspaceId: string | null; name: string | null; entrypoint: string | null; pid: number | null;
  status: SessionStatus; statusSource: 'hook' | 'inferred'; waitingReason: string | null;
  startedAt: number | null; lastActivityAt: number | null; endedAt: number | null; model: string | null; }
export type JobKind = 'background_command' | 'subagent';
export type JobStatus = 'running' | 'succeeded' | 'failed' | 'unknown';
export interface Job { id: string; sessionId: string; kind: JobKind; description: string | null; status: JobStatus;
  exitCode: number | null; startedAt: number | null; endedAt: number | null; outputRef: string | null; }
export interface Workspace { id: string; path: string; repoRoot: string | null; remoteUrl: string | null; isWorktree: boolean;
  branch: string | null; dirty: boolean | null; ahead: number | null; behind: number | null; lastCheckedAt: number | null; }
export interface Usage { messageId: string; sessionId: string; jobId: string | null; model: string | null; timestamp: number;
  inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number; thinkingTokens: number; }
export type TimelineEventType = 'user_message' | 'assistant_message' | 'tool_call' | 'tool_result'
  | 'job_started' | 'job_ended' | 'status_changed';
export interface TimelineEvent { id: string; sessionId: string; jobId: string | null; timestamp: number; type: TimelineEventType;
  toolName: string | null; durationMs: number | null; snippet: string | null; detailRef: string | null; }
// ports.ts
export type CollectorRecord =
  | { kind: 'session'; value: Session } | { kind: 'job'; value: Job } | { kind: 'workspace'; value: Workspace }
  | { kind: 'usage'; value: Usage } | { kind: 'event'; value: TimelineEvent };
export interface CollectorSink { push(records: CollectorRecord[]): void; }
export interface CollectorQueries {
  readJobOutput(outputRef: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null>;
  readEventDetail(detailRef: string): Promise<string | null>;
}
export interface Collector extends CollectorQueries {
  start(sink: CollectorSink): Promise<void>;   // backfill, then live
  stop(): Promise<void>;
  ingestHook(agentKind: string, payload: unknown): void;  // opaque to server
}
// paths.ts
export function dataDir(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string): string;
```
All timestamps are epoch milliseconds. IDs are strings; `Workspace.id` = normalized absolute path (lowercased drive letter on Windows).

- [ ] **Step 1: Failing tests** `test/core/ports.test.ts`: `dataDir honours CROWSNEST_DATA_DIR`; `dataDir on win32 uses LOCALAPPDATA\\crowsnest`; `dataDir on linux uses XDG_DATA_HOME then ~/.local/share`; plus a compile-only test that builds one of each `CollectorRecord` literal (catches type drift under `npm run typecheck`).
- [ ] **Step 2:** `npm test` → FAIL (module missing).
- [ ] **Step 3:** Implement the three files exactly as above.
- [ ] **Step 4:** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(core): agent-agnostic model and collector ports`.

### Task 3: Redaction and snippets

**Files:** Create `src/core/redact.ts`; Test `test/core/redact.test.ts`

**Interfaces:** Produces `redact(text: string): string` and `snippet(text: string | null | undefined, max = 150): string | null` (redacts first, collapses whitespace, truncates to `max` chars with a trailing `…` counted inside `max`).

- [ ] **Step 1: Failing tests:**
  - `redacts provider keys`: inputs containing `sk-ant-api03-AAAA…`, `sk-proj-…`, `ghp_` + 36 chars, `github_pat_…`, `AKIA` + 16 uppercase, `xoxb-…`, a JWT (`eyJ…​.eyJ…​.sig`) → each replaced by `[REDACTED]`, surrounding text kept.
  - `redacts key=value secrets`: `password=hunter2`, `TOKEN: abc123`, `--api-key abc`, `Authorization: Bearer xyz` → value replaced, key kept (case-insensitive; keys: password, passwd, pwd, secret, token, api[-_]?key, access[-_]?key, auth, authorization, bearer, private[-_]?key, client[-_]?secret).
  - `redacts PEM blocks`: `-----BEGIN … PRIVATE KEY----- … -----END …` → `[REDACTED]`.
  - `redacts long high-entropy strings`: a 40-char random base64 string → redacted; a 40-char English sentence, a git SHA (40 hex) and a UUID → kept.
  - `snippet truncates to 150 after redaction`: `snippet('a'.repeat(400)).length === 150` and ends with `…`; `snippet(null) === null`; `snippet('  a \n b ') === 'a b'`.
  - `secret straddling the cut is still redacted`: `'x'.repeat(140) + ' ghp_' + 36 chars` → result contains no `ghp_`.
- [ ] **Step 2:** Run `node --test test/core/redact.test.ts` → FAIL.
- [ ] **Step 3:** Implement with a fixed list of regexes plus a Shannon-entropy check (≥ 4.0 bits/char, length ≥ 32, not pure hex of length 40/64, not UUID).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(core): secret redaction and snippets`.

### Task 4: SQLite store

**Files:** Create `src/server/store/schema.ts`, `src/server/store/store.ts`; Test `test/server/store.test.ts`

**Interfaces:**
- Consumes: model types (Task 2).
- Produces:
```ts
export class Store {
  static open(file: string): Store;            // ':memory:' allowed; sets WAL, foreign_keys, busy_timeout
  apply(records: CollectorRecord[]): CollectorRecord[];  // one transaction; returns records that changed (for SSE)
  listSessions(filter?: { status?: SessionStatus[]; mode?: SessionMode }): Session[];
  getSession(id: string): Session | null;
  listJobs(filter: { sessionId?: string; status?: JobStatus[]; since?: number }): Job[];
  getJob(id: string): Job | null;
  listEvents(sessionId: string, opts: { before?: number; limit: number; types?: TimelineEventType[] }): TimelineEvent[];
  getEvent(id: string): TimelineEvent | null;
  listWorkspaces(): Workspace[];
  usageRows(range: { from: number; to: number }): (Usage & { workspaceId: string | null })[];
  getCursor(key: string): string | null;  setCursor(key: string, value: string): void;  // collector offsets
  close(): void;
}
```
- Schema: tables `sessions`, `jobs`, `workspaces`, `usage` (PK `message_id`, so duplicates are ignored), `events` (PK `id`), `cursors(key PK, value)`, `meta(schema_version)`. Indexes on `events(session_id, timestamp)`, `usage(timestamp)`, `jobs(session_id)`. **Session `workspace_id` is written once**: an upsert with `workspaceId: null` must not overwrite a stored non-null value (remembered repo for deleted/renamed folders). Same for `workspaces.repo_root` and `remote_url`.
- Suppress the `node:sqlite` ExperimentalWarning only via the `--disable-warning=ExperimentalWarning` flag in scripts/bin, not by patching `process.emitWarning`.

- [ ] **Step 1: Failing tests:** `apply upserts session and returns it as changed`; `apply returns nothing when record is identical`; `usage with same messageId is stored once`; `null workspaceId does not overwrite remembered workspace`; `listEvents pages by timestamp desc`; `cursors round-trip`; `opening an existing db re-runs no migrations` (schema_version unchanged); `all queries use bound parameters` (open with a session id `"'; DROP TABLE sessions;--"` → stored and read back verbatim).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `DatabaseSync` and prepared statements only (no string-built SQL with values).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(server): sqlite store`.

### Task 5: Claude transcript parser

**Files:** Create `src/adapters/claude/transcript.ts`; Fixtures `test/fixtures/claude/transcript-main.jsonl`, `transcript-subagent.jsonl`, `transcript-unknown.jsonl`; Test `test/adapters/claude/transcript.test.ts`

**Interfaces:**
- Consumes: `snippet` (Task 3), model types.
- Produces:
```ts
export interface ParseContext { sessionId: string; jobId: string | null; sourceRef: string }  // sourceRef = file path, collector-private
export interface ParsedLine {
  records: CollectorRecord[];               // usage + events (+ job for background/subagent starts)
  sessionPatch: Partial<Pick<Session, 'cwd' | 'model' | 'entrypoint' | 'agentVersion' | 'lastActivityAt' | 'startedAt'>>;
  pendingToolUseIds: { add: string[]; remove: string[] };   // for status inference (Task 7)
}
export function parseTranscriptLine(line: string, lineOffset: number, ctx: ParseContext): ParsedLine | null; // null = ignored/unknown
```
- Rules (verify each against real data when building fixtures; sanitize content by hand, keep structure):
  - `type: "assistant"` → one `Usage` per `message.id` (dedup key `messageId = message.id`), `thinkingTokens = usage.output_tokens_details?.thinking_tokens ?? 0`, `model = message.model`; one `assistant_message` event (snippet of first text block); one `tool_call` event per `tool_use` block (`toolName`, snippet of JSON-stringified input after redaction).
  - `type: "user"` with string/text content → `user_message` event; with `tool_result` blocks → `tool_result` events, `durationMs` computed by matching `tool_use_id` within the same session when available.
  - `tool_use` with `name === 'Bash'` and `input.run_in_background === true` → `Job{kind:'background_command', status:'running', description: snippet(input.command)}`; its `id` is the background task id found in the matching `tool_result` text (verify the exact phrasing on real data and pin it in the fixture).
  - `tool_use` with name `Agent` or `Task` → `Job{kind:'subagent', description: snippet(input.description ?? input.prompt)}`.
  - Event `id` = `${sessionId}:${lineOffset}:${blockIndex}`; `detailRef` = `${sourceRef}#${lineOffset}`.
  - Lines with `cwd`, `version`, `entrypoint`, `timestamp` fields fill `sessionPatch`.
  - Invalid JSON or unknown `type` → `null`, never throw.
- [ ] **Step 1: Failing tests:** `assistant line yields usage with thinking as subset`; `duplicate message id lines yield one usage` (parse two lines with same `message.id`, the caller dedups via Store, so assert identical `messageId`); `tool_use Bash background yields running job`; `Agent tool_use yields subagent job`; `user tool_result pairs with tool_use for duration`; `snippets are redacted` (fixture prompt contains `ghp_…`); `unknown type and broken json return null`; `cwd/version/entrypoint go to sessionPatch`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(claude): transcript parser`.

### Task 6: Incremental JSONL tailer

**Files:** Create `src/adapters/claude/tail.ts`; Test `test/adapters/claude/tail.test.ts`

**Interfaces:**
```ts
export interface TailState { offset: number; size: number; ino?: number }
export async function readNewLines(file: string, state: TailState, maxBytes = 4 * 1024 * 1024):
  Promise<{ lines: { text: string; offset: number }[]; state: TailState; more: boolean }>;
```
Reads from `state.offset` with a file handle in ≤ 64 KiB chunks, never the whole file; returns only complete `\n`-terminated lines (strip `\r`); `offset` of each line is its byte start; if file size < `state.offset` (truncated/replaced) restart at 0; stops after `maxBytes` and sets `more: true`.

- [ ] **Step 1: Failing tests:** `reads complete lines and advances offset`; **`tail keeps partial trailing line for next read`** (write `{"a":1}\n{"b":` → 1 line; append `2}\n` → next read yields `{"b":2}`); `handles CRLF`; `restarts when file shrinks`; `respects maxBytes and reports more`; `multi-byte UTF-8 split across chunk boundary decodes correctly` (Vietnamese text at a 64 KiB boundary).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(claude): incremental jsonl tailer`.

### Task 7: Session registry and status state machine

**Files:** Create `src/adapters/claude/paths.ts`, `src/adapters/claude/sessions.ts`, `src/adapters/claude/status.ts`; Fixtures `test/fixtures/claude-home/sessions/{111.json,111.<hash>.key,222.json}`, `test/fixtures/hooks/*.json`; Tests `test/adapters/claude/sessions.test.ts`, `status.test.ts`

**Interfaces:**
```ts
// paths.ts
export interface ClaudePaths { home: string; sessionsDir: string; projectsDir: string; tempRoot: string; settingsFile: string }
export function claudePaths(env?: NodeJS.ProcessEnv, homedir?: string, tmpdir?: string): ClaudePaths; // tempRoot = join(tmpdir,'claude'); env CLAUDE_CONFIG_DIR honoured
// sessions.ts
export interface RegistryEntry { pid: number; sessionId: string; cwd: string; kind: string; entrypoint: string | null;
  name: string | null; version: string | null; startedAt: number | null; status: string | null; statusUpdatedAt: number | null }
export async function readRegistry(sessionsDir: string): Promise<RegistryEntry[]>;  // *.json only
export function isPidAlive(pid: number): boolean;   // process.kill(pid, 0); EPERM → true, ESRCH → false
export function sessionMode(kind: string | null, entrypoint: string | null): SessionMode; // 'interactive' iff kind==='interactive' or entrypoint in {'cli','claude-vscode','claude-jetbrains','claude-desktop'}; else automated
// status.ts
export type StatusInput =
  | { source: 'hook'; event: string; notificationType?: string; message?: string; toolName?: string; at: number }
  | { source: 'registry'; status: string | null; alive: boolean; at: number }
  | { source: 'transcript'; pendingToolUseIds: number; lastActivityAt: number; at: number };
export interface StatusState { status: SessionStatus; source: 'hook' | 'inferred'; waitingReason: string | null; lastHookAt: number | null }
export function nextStatus(prev: StatusState, input: StatusInput): StatusState;
```
- State rules (spec §6.3):
  - Hook `Notification`: `notificationType === 'permission_prompt'` (or, if no type, message matches `/permission/i`) → `waiting_for_user`, reason = snippet(message). `idle_prompt` (or message matches `/waiting for your input/i`) → `idle`. Other types → no change.
  - Hook `PreToolUse` with `toolName === 'AskUserQuestion'` → `waiting_for_user`, reason `'question'`. Other `PreToolUse`/`PostToolUse`/`UserPromptSubmit` → `working`. `Stop` → `idle`. `SessionEnd` → `ended`. `SessionStart` → `idle`.
  - Hook-derived status wins for 5 minutes after `lastHookAt`; after that registry/transcript may override (covers lost hooks).
  - Registry: `alive === false` → `ended` (always wins). `busy` → `working`, `idle` → `idle`, source `inferred`.
  - Transcript (no hook in last 5 min): status `working` and `pendingToolUseIds > 0` and `at - lastActivityAt > 8000` → `waiting_for_user`, reason `'possibly awaiting permission'`, source `inferred`.
  - Verify `notification_type` field name and values against a real hook payload before finalizing fixtures.
- [ ] **Step 1: Failing tests:** `registry ignores .key files` (fixture `.key` contains a sentinel; spy on `fs.promises.readFile` and assert no path ending `.key` was ever read); **`stale registry file with dead pid is ended`** (pid `999999`); `isPidAlive true for process.pid`; `mode rules` (table test incl. `sdk-ts` → automated); status table tests: `permission notification → waiting`, `idle notification stays idle`, `AskUserQuestion → waiting`, `PreToolUse → working`, `Stop → idle`, `hook wins over registry within 5 min`, `registry dead pid beats hook`, `transcript inference marks inferred`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(claude): session registry and status state machine`.

### Task 8: Background task files

**Files:** Create `src/adapters/claude/tasks.ts`; Fixtures `test/fixtures/claude-temp/<hash>/<sessionId>/tasks/{ok.output,fail.output,running.output}`; Test `test/adapters/claude/tasks.test.ts`

**Interfaces:**
```ts
export interface TaskFile { taskId: string; sessionId: string; file: string; mtimeMs: number }
export async function listTaskFiles(tempRoot: string): Promise<TaskFile[]>;      // <tempRoot>/<any>/<sessionId>/tasks/*.output
export function parseExitTrailer(tail: string): number | null;                   // last line `[exited with code N]`
export function jobStatusFrom(exitCode: number | null, sessionAlive: boolean): JobStatus; // 0→succeeded, ≠0→failed, null&alive→running, null&dead→unknown
export async function readOutputTail(tempRoot: string, file: string, maxBytes: number):
  Promise<{ text: string; truncated: boolean } | null>;  // null if file resolves outside tempRoot (realpath check) or missing; strips ANSI; redact() applied
```
Subagent JSONL files (`projects/<x>/<sessionId>/subagents/agent-*.jsonl`) are handled in Task 9 via the tailer + parser with `jobId = agent id`.

- [ ] **Step 1: Failing tests:** `lists tasks keyed by sessionId regardless of hash dir`; `trailer parsing` (`[exited with code 0]`, `127`, none, trailer followed by blank line); `status mapping` table; `readOutputTail rejects path outside tempRoot` (`../../etc/hosts`, absolute path elsewhere, symlink pointing out where the OS allows creating one); `readOutputTail returns last maxBytes and truncated=true`; `output is ANSI-stripped and redacted`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(claude): background task files`.

### Task 9: ClaudeCodeAdapter (watch, backfill, queries)

**Files:** Create `src/adapters/claude/adapter.ts`; Test `test/adapters/claude/adapter.test.ts` (uses a temp copy of `test/fixtures/claude-home` and `claude-temp`)

**Interfaces:**
- Consumes: Tasks 5–8, `CollectorSink`, `Store.getCursor/setCursor` via
```ts
export interface CursorStore { get(key: string): string | null; set(key: string, v: string): void }
export class ClaudeCodeAdapter {
  constructor(opts: { paths: ClaudePaths; cursors: CursorStore; now?: () => number; reconcileMs?: number /*5000*/ });
  start(sink: CollectorSink): Promise<void>;  // backfill all transcripts/tasks/registry, then fs.watch(recursive) + reconcile timer
  stop(): Promise<void>;
  ingestHook(payload: unknown): void;         // validates shape: object with string session_id, string hook_event_name; else ignored
  readJobOutput(ref: string, maxBytes: number): ReturnType<CollectorQueries['readJobOutput']>;
  readEventDetail(ref: string): Promise<string | null>;  // ref `${file}#${offset}`: file must be under projectsDir; returns that one line, redacted, ≤ 64 KiB
}
```
- Behaviour: cursor key = `claude:tail:${absFile}`; value = JSON `TailState`. Backfill processes files in mtime order, emitting in batches of ≤ 500 records. `fs.watch(projectsDir, {recursive:true})`, `fs.watch(sessionsDir)`, `fs.watch(tempRoot, {recursive:true})`; every event is debounced 150 ms per file; a reconcile timer every `reconcileMs` re-reads the registry, re-checks pid liveness, and stats files of live sessions (catches missed watch events). Workspace records are **not** emitted here (GitProbe does that in Task 10); adapter emits `Session.cwd` only.
- [ ] **Step 1: Failing tests:** `backfill emits sessions, usage, events, jobs from fixtures`; `second start resumes from cursors and emits nothing new`; `appending a line emits within 1s`; `new registry file emits a working session`; `deleting registry file marks session ended`; `hook payload updates status with source hook`; `malformed hook payload is ignored`; `readEventDetail refuses file outside projectsDir`; `subagent file usage carries jobId`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(claude): adapter with backfill and live watching`.

### Task 10: GitProbe, conflicts and Collector composition

**Files:** Create `src/collector/git-probe.ts`, `src/core/conflicts.ts`, `src/collector/collector.ts`; Tests `test/collector/git-probe.test.ts`, `test/core/conflicts.test.ts`, `test/collector/collector.test.ts`

**Interfaces:**
```ts
// git-probe.ts
export async function probeWorkspace(cwd: string, opts?: { timeoutMs?: number /*3000*/ }): Promise<Workspace | null>;
  // execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel', '--git-common-dir', '--is-inside-work-tree']), then
  // ['status','--porcelain=v2','--branch'] and ['config','--get','remote.origin.url']; repoRoot = resolved common dir's parent;
  // isWorktree = toplevel's .git is a file; null if cwd missing or not a repo (then caller makes a cwd-only Workspace)
export class GitProbe { constructor(opts: { minIntervalMs?: number /*10000*/; periodicMs?: number /*60000*/ });
  observe(cwd: string, active: boolean): void; start(sink: CollectorSink): void; stop(): void; }
// conflicts.ts
export interface Conflict { level: 'high' | 'info'; workspaceIds: string[]; sessionIds: string[] }
export function findConflicts(sessions: Session[], workspaces: Workspace[]): Conflict[]; // active = working|waiting_for_user|idle (not ended), interactive only
// collector.ts
export interface AgentAdapter extends CollectorQueries {   // ClaudeCodeAdapter (Task 9) satisfies this structurally
  start(sink: CollectorSink): Promise<void>; stop(): Promise<void>; ingestHook(payload: unknown): void; }
export function createCollector(opts: { adapters: Record<string, AgentAdapter>; git: GitProbe }): Collector;
  // wraps the sink: on each session record, git.observe(session.cwd, status !== 'ended') and sets session.workspaceId = workspaceIdFor(cwd);
  // emits a cwd-only Workspace when probeWorkspace returns null;
  // outputRef/detailRef are stored prefixed `${agentKind}:` by the collector and the prefix routes queries back to the owning adapter;
  // ingestHook(kind, p) dispatches to adapters[kind] or ignores unknown kinds
```
- [ ] **Step 1: Failing tests:** git-probe (creates real temp repos with `git init`, a worktree via `git worktree add`): `main repo facts`, `worktree shares repoRoot with main`, `dirty and branch detection`, **`probe of missing dir returns null without throwing`**, **`path with spaces and unicode`** (`thư mục thử nghiệm`), `cwd containing shell metacharacters is safe` (dir name `a&b;c`); conflicts: `two sessions same worktree → high`, `two worktrees same repo → info`, `automated sessions ignored`, `ended sessions ignored`; collector: `session records get workspaceId and trigger probe`, `unknown hook kind ignored`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(collector): git probe, conflicts and collector composition`.

### Task 11: Usage aggregation and pricing

**Files:** Create `src/server/usage.ts`, `src/server/pricing.ts`, `data/pricing.json`; Test `test/server/usage.test.ts`

**Interfaces:**
```ts
export interface Price { input: number; output: number; cacheWrite: number; cacheRead: number } // USD per 1M tokens
export function loadPricing(file: string): Record<string, Price>;  // keys are model ids; prefix match allowed ("claude-opus-5")
export function priceFor(model: string | null, table: Record<string, Price>): Price | null;
export interface UsageTotals { headline: number; input: number; output: number; cacheWrite: number; cacheRead: number;
  thinking: number; costUsd: number | null; unpricedTokens: number }
export function totals(rows: Usage[], table: Record<string, Price>): UsageTotals;     // headline = input+output+cacheWrite
export function groupBy(rows: (Usage & { workspaceId: string | null })[], key: 'day' | 'workspace' | 'model' | 'session',
  table: Record<string, Price>, tz?: string): { key: string; totals: UsageTotals }[];  // day = local YYYY-MM-DD
export function burnRate(rows: Usage[], now: number, windowMs = 3_600_000): number;  // headline tokens per hour over window
```
- `data/pricing.json`: fill current Claude model prices from Anthropic's official pricing page at build time (use the `claude-api` skill); include a `"_source"` URL and `"_updated"` date field. Unknown model → cost contributes `null`-safe: `costUsd` sums only priced rows, `unpricedTokens` counts the rest. Never guess prices.
- [ ] **Step 1: Failing tests:** `headline excludes cacheRead and thinking`; `cost uses all four rates`; `unknown model counted as unpriced`; `group by day uses local timezone boundary` (`tz: 'Asia/Ho_Chi_Minh'`, row at 23:30 local vs 00:30); `burn rate over last hour`; `prefix price match`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(server): usage aggregation and pricing`.

### Task 12: HTTP server, security, API and SSE

**Files:** Create `src/server/security.ts`, `src/server/sse.ts`, `src/server/http.ts`; Test `test/server/http.test.ts`

**Interfaces:**
```ts
export interface ServerOptions { port: number; store: Store; collector: Collector; pricing: Record<string, Price>;
  webRoot: string | null; hookToken: string; tz?: string }
export async function startServer(opts: ServerOptions): Promise<{ url: string; close(): Promise<void> }>; // listens 127.0.0.1 only
```
- Routes (all GET JSON unless noted):
  - `/api/overview` → `{ sessions: Session[] (non-ended + ended in last 1h), jobs: Job[] (running or ended in last 1h), today: UsageTotals, conflicts: Conflict[] }`
  - `/api/sessions/:id` → `{ session, jobs, usage: UsageTotals, burnRate }`; `/api/sessions/:id/events?before=&limit=(≤500)&types=`
  - `/api/events/:id/detail` → `{ text }` via `collector.readEventDetail(event.detailRef)` (looked up by id; client never sends paths)
  - `/api/jobs/:id/output?maxBytes=(≤262144)` → via `collector.readJobOutput(job.outputRef)`
  - `/api/workspaces` → `{ workspaces, sessionsByWorkspace, conflicts }`
  - `/api/usage?from=&to=&groupBy=day|workspace|model|session`
  - `/api/stream` → SSE: event `records` with the changed records from `store.apply`; heartbeat comment every 15 s
  - `POST /api/hooks/:agentKind` → requires header `X-Crowsnest-Token` equal to `hookToken` (constant-time compare), **no `Origin` header**, `Content-Type: application/json`, body ≤ 64 KiB; responds `204` immediately, then `collector.ingestHook`.
  - Static: `webRoot` files; unknown non-API paths → `index.html`; resolved path must stay inside `webRoot`.
- Security (`security.ts`): reject (`421`/`403`) when `Host` is not `127.0.0.1:<port>` or `localhost:<port>`; for GET API also reject requests whose `Origin` is present and not the same host; response headers on every reply: `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` for `/api/*`. No CORS headers ever. Errors return generic messages (no stack traces, no paths).
- Hook token: 32 random bytes hex, stored at `<dataDir>/hook-token` (created with mode `0o600`), generated on first start.
- [ ] **Step 1: Failing tests** (real server on port 0, collector fake): `binds to 127.0.0.1 only` (address check); **`rejects foreign Host header`** (`Host: evil.example:PORT` → 421); **`rejects hook without token`** (401); **`rejects hook with Origin header`** (403); `rejects oversize hook body` (413); `accepts valid hook and forwards payload`; `security headers present on API and static`; `static path traversal blocked` (`/..%2f..%2fpackage.json` → 404); `job output looked up by id, not path`; `events paging limit capped at 500`; `sse delivers changed records after store.apply`; `errors do not leak paths`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement with `node:http` only. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(server): secure local http api with sse`.

### Task 13: Hook client and hooks install/uninstall

**Files:** Create `src/hooks/hook-client.ts`, `src/hooks/install.ts`; Tests `test/hooks/hook-client.test.ts`, `test/hooks/install.test.ts`

**Interfaces:**
```ts
// hook-client.ts: entry run by Claude Code: `node "<abs>/dist/hooks/hook-client.js"`
export async function runHook(stdin: NodeJS.ReadableStream, env: NodeJS.ProcessEnv): Promise<void>;
  // reads ≤ 64 KiB stdin, reads <dataDir>/hook-token and <dataDir>/port, POSTs to http://127.0.0.1:<port>/api/hooks/claude-code
  // with AbortSignal.timeout(800); swallows every error; never writes stdout; process exits 0
// install.ts
export const HOOK_EVENTS: readonly string[]; // SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, SubagentStop
export function installHooks(settingsFile: string, command: string, now?: () => Date): { backupFile: string; added: number };
export function uninstallHooks(settingsFile: string): { removed: number };
```
- Install: back up to `settings.json.crowsnest-backup-<yyyyMMddHHmmss>`; parse JSON (refuse and change nothing if invalid); for each event append `{ matcher: "", hooks: [{ type: "command", command, timeout: 2 }] }` unless an entry whose command contains the marker `crowsnest` hook-client path already exists (idempotent); preserve all other keys and the user's existing hooks; write atomically (temp file + rename). Uninstall removes only entries whose command contains the marker. The server writes `<dataDir>/port` on start.
- [ ] **Step 1: Failing tests:** **`hook client exits 0 fast when server is down`** (spawn the compiled client with stdin payload and no server; assert exit code 0, elapsed < 1000 ms, empty stdout); `hook client exits 0 when token file missing`; `hook client posts payload with token` (fake server); `install is idempotent`; `install preserves existing user hooks and other keys`; `install refuses invalid json and writes nothing`; `uninstall removes only crowsnest entries`; `backup file is created`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(hooks): fire-and-forget hook client and installer`.

### Task 14: CLI and autostart

**Files:** Create `src/cli/main.ts`, `src/cli/autostart.ts`; Test `test/cli/cli.test.ts`

**Interfaces:**
```
crowsnest [--port 4747] [--no-open]      start (store at <dataDir>/crowsnest.db, write <dataDir>/port, open browser via `explorer`/`open`/`xdg-open` with execFile)
crowsnest hooks install | uninstall | status
crowsnest autostart enable | disable | status
crowsnest --version | --help
```
```ts
export function parseArgs(argv: string[]): { cmd: 'start' | 'hooks' | 'autostart' | 'version' | 'help'; sub?: string; port: number; open: boolean };
export function autostartEntry(platform: NodeJS.Platform, appData: string, nodePath: string, mainPath: string): { file: string; content: string } | null;
  // win32: a .cmd in %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup that launches node hidden
  // (`powershell -NoProfile -WindowStyle Hidden -Command Start-Process ... -WindowStyle Hidden`), no admin; other platforms: null → "not supported yet"
```
- Startup flow: open store → load pricing → ensure hook token → create collector (ClaudeCodeAdapter + GitProbe) → `collector.start(sink)` where `sink.push = recs => sse.broadcast(store.apply(recs))` → `startServer`. If the port is taken by another Crow's Nest (GET `/api/overview` succeeds), just open the browser and exit 0. Graceful shutdown on SIGINT/SIGTERM.
- [ ] **Step 1: Failing tests:** `parseArgs defaults` (port 4747, open true); `parseArgs rejects port outside 1024-65535`; `autostart entry for win32 points to node and main with quoted paths` (paths with spaces); `autostart returns null on linux`; `start on busy port with running instance exits 0` (spawn twice with `--no-open`, `CROWSNEST_DATA_DIR` temp, fixture Claude dirs via `CLAUDE_CONFIG_DIR` and `TMP`).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(cli): crowsnest command and windows autostart`.

### Task 15: Web UI

**Files:** Create `web/index.html`, `web/vite.config.ts`, `web/src/main.tsx`, `web/src/api.ts`, `web/src/live.ts`, `web/src/views/{Overview,SessionDetail,Workspaces,Usage}.tsx`, `web/src/components/{StatusBadge,BarChart,JobOutput}.tsx`, `web/src/styles.css`; Test `test/web/format.test.ts` (pure helpers in `web/src/format.ts`)

**Interfaces:**
- Consumes: API of Task 12 only (types imported from `src/core/model.ts`, type-only imports, allowed by the boundary test).
- `live.ts`: one `EventSource('/api/stream')`, reconnect with backoff, merges `records` into an in-memory store keyed by kind+id; views subscribe.
- Hash router (`#/`, `#/session/:id`, `#/workspaces`, `#/usage`). No inline scripts or styles (CSP). Text rendered via JSX only (no `dangerouslySetInnerHTML`). `BarChart` is a hand-written SVG component (no chart library). Light/dark via `prefers-color-scheme`.
- Screens per spec §6.6: Overview groups interactive sessions `waiting_for_user` → `working` → `idle` → recently `ended`, collapsed "Tự động" group for `automated`, inferred status shows a `~` marker with tooltip "ước đoán", job strip (running + failed last hour), today tile (headline tokens, cache read separately, `~$x.xx ước tính` or `—`), conflict banner. Session detail: header, timeline with type filters and subagent nesting by `jobId`, jobs list with output viewer (fetches `/api/jobs/:id/output`), click event → detail. Workspaces: repo → worktree → sessions tree. Usage: bar chart by day stacked by workspace or model + top sessions table.
- `format.ts`: `formatTokens(n)` (`1234 → '1.2k'`, `1_200_000 → '1.2M'`), `formatCost(usd|null)` (`null → '—'`, `4.1 → '~$4.10'`), `relativeTime(ms, now)` (Vietnamese: `'2 phút'`, `'vừa xong'`).
- [ ] **Step 1: Failing tests** for `format.ts` (table tests for the three functions).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement helpers, then views.
- [ ] **Step 4:** `npm test` → PASS; `npm run build` → `dist/web/index.html` exists, total `dist/web` size < 150 KB gzip (`node -e` script prints size); open with `npm run dev`, against real `~/.claude`, and confirm manually: current sessions appear within 2 s, this session shows `working`, a permission prompt moves a session to the top within 2 s once hooks are installed.
- [ ] **Step 5: Commit** `feat(web): overview, session detail, workspaces and usage views`.

### Task 16: End-to-end smoke, README and release check

**Files:** Create `test/e2e/smoke.test.ts`, `README.md`

- [ ] **Step 1: Failing test** `smoke: fixtures to API`: builds (`npm run build`), spawns `node bin/crowsnest.mjs --no-open --port 0`-equivalent (use a free port) with fixture `CLAUDE_CONFIG_DIR`, `TMP`/`TEMP`, `CROWSNEST_DATA_DIR`; asserts `/api/overview` lists fixture sessions with correct statuses, today's usage matches the fixture sum, a background job with exit 127 is `failed`, `/api/stream` delivers a record after appending a line to a fixture transcript, and no file under the fixture `sessions/` ending `.key` had its atime changed (best-effort; skip assertion if the FS doesn't track atime).
- [ ] **Step 2:** Run → FAIL until wiring is right; fix wiring only (no new features).
- [ ] **Step 3:** Write `README.md`: what it is, install/run, hooks install/uninstall, autostart, data locations, **Security model** section (localhost-only, host/origin checks, hook token, read-only, `.key` never read, redaction and 150-char snippets, no telemetry, zero runtime deps), uninstall/cleanup steps.
- [ ] **Step 4:** Run full gate: `npm run typecheck && npm test && npm run build && npm audit --omit=dev` → all PASS, audit reports 0 vulnerabilities and 0 runtime deps.
- [ ] **Step 5: Commit** `test: end-to-end smoke and README with security model`.
