# Architecture

Crow's Nest is two halves joined by a small push interface. A **collector** reads agent files and git, and pushes records. A **server** stores them in SQLite and serves a read-only JSON API plus a live event stream to a browser UI. Only the collector knows about Claude Code; the server and UI work on an agent-agnostic model.

```mermaid
flowchart LR
  subgraph Files["Claude Code files"]
    S["~/.claude/sessions (registry)"]
    P["~/.claude/projects/*.jsonl (transcripts)"]
    T["Temp/claude/.../tasks (job output)"]
  end
  H["Claude Code hooks"] -->|"POST /api/hooks/claude-code + token"| API
  subgraph Collector
    A["ClaudeCodeAdapter"]
    G["GitProbe"]
  end
  S --> A
  P --> A
  T --> A
  A --> C["createCollector"]
  G --> C
  C -->|"CollectorRecord push"| ST["Store (SQLite)"]
  ST --> API["HTTP API + SSE"]
  API --> UI["Web UI (Preact)"]
  API -.->|"query: job output / event detail by id"| C
```

Solid arrows are the push path. The dotted arrow from the API to the collector is the query channel: the database stores only short snippets and references, so the server asks the collector to read the full job output or event detail from the source file when the UI requests it. Hook payloads are accepted by the HTTP server and handed to the collector (`ingestHook`) without the server interpreting them; the adapter turns them into status changes that flow back through the same push path.

## Core model

`src/core/model.ts`. All timestamps are epoch milliseconds, ids are strings.

- **Session**: one agent run. Has `agentKind` (`claude-code` today), `mode` (`interactive` or `automated`), `cwd`, `workspaceId`, `status` (`working`, `waiting_for_user`, `idle`, `ended`, `unknown`), `statusSource` (`hook` or `inferred`), `waitingReason`, pid, model and start, last-activity and end times.
- **Job**: something a session started, either a `background_command` or a `subagent`, with status (`running`, `succeeded`, `failed`, `unknown`), exit code and an `outputRef` for reading output later.
- **Workspace**: a directory or git worktree. Its id is the normalized absolute path (lowercase drive letter on Windows). Carries repo root, remote, `isWorktree`, branch, dirty flag and ahead/behind.
- **Usage**: token counts per message (input, output, cache creation, cache read, thinking) with session, optional job and model.
- **TimelineEvent**: one entry of a session timeline (`user_message`, `assistant_message`, `tool_call`, `tool_result`, `job_started`, `job_ended`, `status_changed`) with a redacted snippet of at most 150 characters and a `detailRef`.

`src/core/conflicts.ts` derives workspace conflicts from sessions and workspaces. `src/core/redact.ts` holds the secret redaction and the 150-character `snippet` helper. `src/core/paths.ts` resolves the data directory.

## Ports

`src/core/ports.ts` is the only contract between collector and server.

- **Push**: a collector calls `sink.push(records)` with `CollectorRecord`s, each one of `session`, `job`, `workspace`, `usage` or `event`.
- **Query**: `readJobOutput(outputRef, maxBytes)` and `readEventDetail(detailRef)` return text on demand.
- **Lifecycle**: `start(sink)` backfills history and then follows live; `stop()`; `ingestHook(agentKind, payload)` takes an opaque hook payload.

`createCollector` (`src/collector/collector.ts`) combines the adapters, keyed by agent kind, with the `GitProbe` (`src/collector/git-probe.ts`) that turns a session's cwd into a Workspace.

## The Claude Code adapter

`src/adapters/claude/`. It is read-only on Claude Code's files and is responsible for:

- `paths.ts`: locates `~/.claude` (or `CLAUDE_CONFIG_DIR`), `sessions`, `projects`, the temp root and `settings.json`.
- `sessions.ts`: reads the session registry and checks whether the pid is alive. The `*.key` files are never opened.
- `transcript.ts` and `tail.ts`: parse transcript `.jsonl` files incrementally from a stored byte offset, including `subagents/agent-*.jsonl` files, producing events, usage and jobs.
- `tasks.ts`: finds background task output files under the temp root and derives job status, including the exit-code trailer.
- `status.ts`: the status state machine (below).
- `adapter.ts`: backfills, watches, merges the sources, applies redaction, serves the two queries, and keeps tail offsets and small per-session summaries in the cursor store so a restart resumes where it stopped.

## Status state machine

`src/adapters/claude/status.ts` is a pure function, `nextStatus(prev, input)`. It has three kinds of input.

- **hook**: `Notification` (permission prompt or elicitation dialog gives waiting; idle prompt gives idle), `PreToolUse` (working, or waiting when the tool is `AskUserQuestion`), `PostToolUse` and `UserPromptSubmit` (working), `Stop` and `SessionStart` (idle), `SessionEnd` (ended).
- **registry**: Claude Code's own `busy`, `idle` or `waiting`, plus whether the pid is alive. A dead pid means ended. A `waiting` whose reason is "dialog open" (a settings or menu dialog) is not treated as waiting for you.
- **transcript**: pending tool-use count and newest activity time.

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> working: prompt, tool use, registry busy
  working --> waiting_for_user: permission prompt, question, registry waiting
  idle --> waiting_for_user: registry waiting
  waiting_for_user --> working: activity after the wait began
  working --> idle: Stop, registry idle
  idle --> ended: SessionEnd, pid gone
  working --> ended: SessionEnd, pid gone
  waiting_for_user --> ended: SessionEnd, pid gone
  ended --> working: new prompt or SessionStart (hook only)
```

Precedence rules, as implemented:

- A hook event beats registry and transcript guesses for 5 minutes after the last hook (`HOOK_WINS_MS`).
- A registry `waiting` written no later than the latest hook is stale and ignored.
- A wait that came from a hook is not flipped back by registry `busy`; a wait that came from the registry is cleared by registry `busy` or `idle`.
- User or assistant activity in the transcript newer than the start of the wait ends it.
- `ended` is terminal, except that a hook `SessionStart` or `UserPromptSubmit` revives the session.

## Store and cursors

`src/server/store/` wraps `node:sqlite`. Tables: `sessions`, `jobs`, `workspaces`, `usage`, `events` and `cursors` (a key/value table). `store.apply(records)` upserts a batch and returns the changed rows, which the HTTP layer broadcasts over SSE. The cursors table holds the adapter's tail offsets and summaries. Because the data is derived from Claude Code's files, the database can be deleted and rebuilt. `src/server/usage.ts` and `pricing.ts` aggregate usage and apply the price table; `views.ts` shapes rows for the API.

## Server and API

`src/server/http.ts` binds `127.0.0.1`, applies the checks in `security.ts` (Host, Origin, Sec-Fetch-Site, CSP headers, hook token) and routes. `routes.ts` holds the JSON handlers. All are GET except the hook endpoint and the open endpoints.

`src/server/open.ts` serves `POST /api/sessions/:id/open` and `POST /api/workspaces/:id/open` (body `{"target":"vscode"|"terminal"|"explorer"}`, 204 on launch). It is the only code that starts a program on the user's behalf, so it is kept narrow: the folder comes from the store (`session.cwd`, `workspace.path`), must be drive-absolute, not UNC, existing and a directory, and is passed only as the child's `cwd`, never in argv. The executable is a fixed path built from drive-absolute `LOCALAPPDATA` / `ProgramFiles` / `SystemRoot` (others are ignored), spawned detached without a shell. On top of `checkRequest`, the route requires an exact `Origin`, `Sec-Fetch-Site: same-origin` when present, `X-Crowsnest-Action: open` and `Content-Type: application/json` (body at most 1 KB), and a shared limit of 5 launches per 10 s. Errors are generic (`folder missing`, `app not found`, `not supported` off Windows). The `Opener` is injectable through `ServerOptions.opener` so tests never launch anything.

| Route | Returns |
| --- | --- |
| `GET /api/health` | `{ app: "crowsnest", version }`; the CLI uses it to tell a running Crow's Nest from another program on the port |
| `GET /api/overview` | Sessions (ended ones only if within the last hour), active jobs, today's usage totals, conflicts |
| `GET /api/sessions/:id` | Session, its jobs, usage totals, burn rate |
| `GET /api/sessions/:id/events` | Timeline page; `limit`, `before` + `beforeId` cursor, `types` filter |
| `GET /api/events/:id/detail` | Full event text, read on demand through the collector |
| `GET /api/jobs/:id/output` | Job output; `maxBytes` (default 64 KB, max 256 KB) |
| `GET /api/workspaces` | Workspaces, sessions by workspace, conflicts |
| `GET /api/usage` | Usage; `from`, `to`, `groupBy` (day, workspace, model, session), `split` (workspace or model, with `groupBy=day`) |
| `GET /api/stream` | Server-sent events with changed records (at most 32 clients) |
| `POST /api/hooks/:agent` | Hook ingestion; token required, 204 on success |
| `POST /api/sessions/:id/open`, `POST /api/workspaces/:id/open` | Open the folder in VS Code, a terminal or Explorer; 204 on launch |

Static files for the UI are served from `dist/web` by `static.ts`.

## Web UI

`web/` is a small Preact app built with Vite into `dist/web`. `web/src/views` has the four views (Overview, SessionDetail, Workspaces, Usage), `components` holds shared pieces such as the status badge and bar chart, `api.ts` is the fetch client and `live.ts` handles the live stream. The build fails if the gzipped output exceeds 150 KB.

## Hooks

`src/hooks/install.ts` edits `settings.json` (backup first, only touches entries it owns). `src/hooks/hook-client.ts` is the command Claude Code runs per event: it reads the payload from stdin and posts it to the local server with the token, silently and within a strict time budget.

## Control (away mode)

Control uses a second, opt-in hook client, `src/hooks/control-client.ts`, registered by `hooks install --control` for `PermissionRequest`, `PreToolUse` (matcher `AskUserQuestion`) and `Stop` with a 600 s timeout. It posts the payload to `/api/hooks/claude-code/control` and prints whatever decision object the server returns, or nothing.

`src/server/control.ts` (`ControlHub`) owns away mode and the held requests, in memory only. With away mode off, `hold()` returns at once; with it on, the request is kept as a `PendingView` until the dashboard resolves it (`/api/control/pending/<id>`), away mode ends, the hook disconnects, or 540 s pass. A resolution becomes exactly the JSON Claude Code expects for that event (allow/deny, a `PreToolUse` deny whose reason carries the answer, or a `Stop` block whose reason is the next instruction). State changes go out as the SSE event `control`, and `main.ts` turns each new request into a notice.

`src/server/session-process.ts` stops a session (registry check, then `taskkill`) and resumes one (`claude --resume <id>` in a new terminal). The server receives it from `main.ts`, so the server never imports an adapter.

## Notifications

`src/notify/notifier.ts` watches the records `store.apply` reports as changed and turns status transitions (a session entering `waiting_for_user`, a job entering `failed`) into notices. It records state silently until `arm()`, which `main.ts` calls once the collector's initial scan has finished, so nothing already true at startup is announced. Notices within a short window are batched and rate-limited. `src/notify/windows-toast.ts` shows them as Windows toasts through `powershell.exe` with a fixed encoded script; the notice text travels on stdin as JSON. Being agent-agnostic, it works for any adapter.

## Adding a new agent adapter

1. Implement the collector side for your agent in `src/adapters/<agent>/`: read its files or logs, map them to `Session`, `Job`, `Usage`, `TimelineEvent` and `Workspace` values, and emit them as `CollectorRecord`s through the sink. Use a distinct `agentKind` string.
2. Implement `CollectorQueries` (`readJobOutput`, `readEventDetail`) for the refs you produce, and `ingestHook` if your agent has hooks (it may ignore them).
3. Keep it read-only, redact text with `core/redact.ts`, and store only snippets in records.
4. Persist resume offsets through the cursor store, as the Claude adapter does.
5. Register it in the `adapters` map passed to `createCollector` in `buildCollector` (`src/cli/wire.ts`), keyed by its `Session.agentKind` (the Claude Code adapter is `'claude-code'`): that key is what the hook route passes to `ingestHook` and what prefixes its refs. The hook route already accepts `/api/hooks/<agentKind>` for any kind matching `[a-z0-9][a-z0-9-]*`.

The server, store, API and UI need no change for the data to appear, as long as it fits the model.

## Directory layout

```
bin/                 CLI shim that loads dist/cli/main.js
data/                pricing.json, the price table used for cost estimates
docs/                this file, design notes, specs and plans (docs/superpowers)
scripts/             build helpers (size-check.mjs)
src/
  core/              agent-agnostic model, ports, conflicts, redaction, data dir
  adapters/claude/   Claude Code adapter: registry, transcripts, tasks, status
  collector/         collector that combines adapters, and the git probe
  hooks/             hooks installer and the hook client Claude Code runs
  notify/            status-transition notifier and the Windows toast sender (control requests too)
  server/            HTTP server, security checks, routes, SSE, static files, usage
  server/store/      SQLite schema and store
  cli/               command-line entry: server start, hooks, autostart
web/                 Preact UI source (built to dist/web)
test/                node:test suites and fixtures
```
