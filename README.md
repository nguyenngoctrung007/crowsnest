# Crow's Nest

[![CI](https://github.com/nguyenngoctrung007/crowsnest/actions/workflows/ci.yml/badge.svg)](https://github.com/nguyenngoctrung007/crowsnest/actions/workflows/ci.yml)

Crow's Nest is a local web portal for Claude Code on one machine: it observes sessions, background jobs, subagents, git worktrees and token usage across all your repos, and, when you opt in, lets you answer what an agent needs from you while you are away from the terminal.

If you run several Claude Code sessions at once, in different repos and worktrees, with background commands and subagents on top, it is hard to tell what is running, what is stuck waiting for your answer, and how many tokens it all costs. Crow's Nest reads the files Claude Code already writes and shows them in one page in your browser. It does not change anything in your Claude Code setup, apart from two optional actions listed under [Security model](#security-model).

## Quick start (Windows)

One time, from the folder where you cloned this repository (the folder name must contain "crowsnest", which the hook installer checks):

```
npm install
npm run build
npm link
```

`npm link` creates the global `crowsnest` command and points it at this clone, so keep the clone where it is.

Daily use, pick one:

- Run `crowsnest`. It opens http://127.0.0.1:4747. If Crow's Nest is already running, it only opens the browser.
- Or run `crowsnest autostart enable` once. Crow's Nest then starts hidden at every Windows login, and you just bookmark http://127.0.0.1:4747.

Optional, for instant "waiting for you" status: `crowsnest hooks install`. To also answer agents from the dashboard while you are away: `crowsnest hooks install --control` (see [Away mode](#away-mode-and-session-control-windows)).

To stop: press Ctrl+C in the terminal where it runs. A hidden autostart instance has no window, so end the `node` process in Task Manager (or sign out). To stop it starting at login: `crowsnest autostart disable`. To remove the hooks: `crowsnest hooks uninstall`. Full cleanup is under [Data and cleanup](#data-and-cleanup).

Why it runs on your machine and not in Docker: it needs the host's process ids (to tell which sessions are alive), your `~/.claude` folder and the Windows temp folder, and a container would not see them.

## What you see

- **Overview.** Sessions grouped by state: waiting for you first, then working, idle, recently ended, and a separate group for automated sessions. Active background jobs and today's token totals sit alongside. Updates arrive live.
- **Session detail.** A timeline of messages, tool calls and results, background jobs and status changes, with subagents and the models used. Job output and full event detail are loaded on demand.
- **Workspaces.** Every directory and git worktree where a session ran, with branch, dirty state and ahead/behind counts. Two active interactive sessions in the same worktree are flagged as a high conflict; active sessions in different worktrees of the same repo are flagged as informational.
- **Usage.** Tokens by day, repo (workspace), model and session, with an API-equivalent cost estimate. The estimate is computed from `data/pricing.json` (USD per 1M tokens); a model that is not in that table gets no estimate. The shipped table covers current Claude models at Anthropic's published first-party API rates (see its `_source` and `_updated` fields); update it when prices change. It is not what you are billed, especially on a subscription.

## Requirements

- Node.js 24 or newer (uses the built-in `node:sqlite`).
- git, on `PATH`.
- Windows 11 is the primary platform. macOS and Linux paths are supported, but `autostart` is Windows-only.

## Install and run

From a clone of this repository:

```
npm install
npm run build
node bin/crowsnest.mjs
```

(or use `npm link` as in the Quick start to get the `crowsnest` command).

Once published to npm, `npx crowsnest` will do the same.

The server starts on `http://127.0.0.1:4747` and opens your browser. If a Crow's Nest is already answering on that port, it just prints the URL (and opens the browser) instead of starting a second one. Stop it with Ctrl+C.

Note: the CLI's own messages and `--help` text are currently in Vietnamese.

### Commands

```
crowsnest [--port N] [--no-open]
crowsnest hooks install | uninstall | status
crowsnest autostart enable | disable | status
crowsnest --version
crowsnest --help
```

| Command | What it does |
| --- | --- |
| `crowsnest` | Starts the server and opens the browser. `--port` takes 1024-65535 (default 4747). `--no-open` skips opening the browser. |
| `crowsnest hooks install` | Adds Crow's Nest hooks to Claude Code's `settings.json`. Needs `npm run build` first. |
| `crowsnest hooks uninstall` | Removes only Crow's Nest hooks. |
| `crowsnest hooks status` | Shows how many of the hook events are installed, and whether the server answers on the port recorded in the data directory. |
| `crowsnest autostart enable` | Windows only: starts Crow's Nest (hidden, with `--no-open`) when you log in. `disable` and `status` do what they say. On other systems it prints that this is not supported. |

## Hooks (optional)

Crow's Nest works without hooks. Hooks add precise, immediate status: a permission prompt or a question to you shows up as "waiting for you" the moment it happens, and prompt, tool and stop events update the working and idle state without delay.

`crowsnest hooks install`:

- Backs up `~/.claude/settings.json` next to it (`*.crowsnest-backup-*`) before changing it. If `CLAUDE_CONFIG_DIR` is set, that directory is used instead of `~/.claude`.
- Adds one hook command for these events: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `SubagentStop`.
- Is idempotent, and never touches hooks that are not its own (it recognises its own by the path of the hook client).

The hook client is fire-and-forget: it writes nothing to stdout or stderr, always exits 0, gives up within 900 ms, and posts only to `127.0.0.1` with the token. If Crow's Nest is not running, the hook does nothing and Claude Code is neither slowed nor blocked.

To remove: `crowsnest hooks uninstall`. The backup file stays in the same folder.

## Notifications (Windows)

While Crow's Nest runs, Windows shows a notification when a session starts waiting for you (a permission prompt or a question) or when a background job fails. Clicking it opens that session in the dashboard.

- Only changes after startup are announced: sessions that were already waiting when Crow's Nest started do not trigger a burst of notifications.
- Several events within a few seconds are combined into one ("3 session đang chờ bạn"), and at most 6 notifications are shown per minute.
- Windows Focus Assist / Do Not Disturb applies as usual.
- Turn it off with `crowsnest --no-notify`. On macOS and Linux nothing is shown.

## Away mode and session control (Windows)

Away mode lets you deal with an agent from the dashboard (or after a notification) instead of its terminal. It needs the control hooks, which are separate from the observing hooks and opt-in:

```
crowsnest hooks install --control
```

Then turn on **Vắng mặt** in the top bar (for 1, 4, 8 or 24 hours). While it is on, Crow's Nest holds these moments for you and shows each one under **Cần bạn xử lý**, with a desktop notification:

- **Permission request** (`PermissionRequest` hook): allow once, deny (with an optional message to Claude), or leave it to the terminal.
- **Question** (`AskUserQuestion`, via `PreToolUse`): pick the options or type an answer; Claude receives it as your answer.
- **End of turn** (`Stop` hook): type what Claude should do next, or finish.

Each request waits up to 9 minutes. If you do nothing, turn away mode off, or stop Crow's Nest, the request is released and Claude Code carries on exactly as it would without Crow's Nest (the normal terminal prompt). With away mode off, the control hooks return at once and change nothing. Only interactive sessions are held: requests from headless/SDK runs, or from a session Crow's Nest does not know, pass straight through. Only one-off decisions are possible: there is no "always allow" and permission rules are never edited.

On a session's page you can also **stop** a running session (two-step confirm) and **resume** an ended one in a new terminal (`claude --resume <id>` in the session's folder). `claude` is taken from your `PATH` or, if it is not there, from the newest installed Claude Code extension for VS Code.

## Status accuracy

Without hooks, "waiting for you" comes from Claude Code's own session registry (`~/.claude/sessions`), which records a `waiting` state, combined with what the transcript shows. This is good but can lag. With hooks installed the status is immediate, and a hook event takes priority over a registry or transcript guess for a few minutes. Details are in [docs/architecture.md](docs/architecture.md#status-state-machine).

## Security model

Crow's Nest sees your prompts and tool calls, so the design is conservative.

- **Localhost only.** The server binds to `127.0.0.1`, never to another interface.
- **DNS rebinding and cross-site requests.** Every request must carry a `Host` of `127.0.0.1:<port>` or `localhost:<port>`. An `Origin`, when present, must be that same origin. Requests marked `Sec-Fetch-Site: cross-site` or `same-site` (which includes another local port) are refused. No CORS headers are ever sent.
- **Strict CSP.** `default-src 'self'`, no inline scripts or styles, `frame-ancestors 'none'`, `form-action 'none'`, `base-uri 'none'`, plus `nosniff`, `no-referrer` and `Cross-Origin-Resource-Policy: same-origin`.
- **Hook endpoint is authenticated.** `POST /api/hooks/<agent>` requires a random 256-bit token (`X-Crowsnest-Token`), compared in constant time. The token is generated on first start and stored in `hook-token` in the data directory (mode 0600 where the OS supports it). Hook requests may not carry an `Origin`, must be JSON, and are capped at 64 KB.
- **Read-only on Claude Code's files.** It only reads `~/.claude` (the sessions registry and project transcripts) and the Claude temp directory (background task output). Apart from `hooks install` / `hooks uninstall` (below), it never writes to them. Exactly two actions write outside Crow's Nest's own data directory: `hooks install` / `hooks uninstall` modify `settings.json` (with a backup), and `autostart enable` writes one file (`crowsnest.cmd`) into the Windows Startup folder (`autostart disable` removes it).
- **Session keys are never read.** The `~/.claude/sessions/*.key` files are skipped and never opened.
- **Secrets are redacted.** Text that is stored or shown is passed through a redactor (provider key formats, tokens, JWTs, PEM private keys, URL passwords, `password=`-style pairs, secret-looking CLI flags), and only snippets of at most 150 characters are stored. Full event detail and job output are read from Claude Code's files on request, not copied into the database.
- **git without a shell.** git is started with `execFile` (no shell), with `--no-optional-locks`, `core.fsmonitor=false`, `core.untrackedCache=false` and `GIT_OPTIONAL_LOCKS=0`, so a status check does not take locks or rewrite the index. It only runs `rev-parse`, `status` and `config --get`.
- **Opening a folder is guarded separately.** `POST /api/sessions/<id>/open` and `POST /api/workspaces/<id>/open` start VS Code, Windows Terminal (or PowerShell) or Explorer in the session's or workspace's folder (Windows only). The browser only names the program; the folder is looked up by the server and must be a local, absolute, existing directory (network `\\server\share` paths are refused). It becomes the program's working directory, never a command-line argument, and the program is a fixed executable started without a shell. The request must come from Crow's Nest's own page: an exact `Origin`, `Sec-Fetch-Site: same-origin` when sent, an `X-Crowsnest-Action: open` header, a JSON body of at most 1 KB. At most 5 launches per 10 seconds. Errors never include the path.
- **Control is opt-in and fails safe.** The control hooks are only installed by `hooks install --control`. Away mode is off by default, expires on its own, and is off again after every restart. The control hook client authenticates with the hook token, prints a decision only when the local server returns one, never prints anything else, and exits within 580 s (Claude Code's limit is 600 s); any error means no decision. Only interactive sessions are held, and held requests live only in memory. The dashboard shows the full tool input so you see exactly what you approve (the whole Bash command; the content a Write/Edit/MultiEdit/NotebookEdit would write), flags invisible, bidi and control characters, and never writes it to the database or a log. A tool input over 32 KB is not sent to the browser and cannot be allowed there: deny it or leave it to the terminal. Every control request from the browser has the same guards as opening a folder (exact `Origin`, `Sec-Fetch-Site: same-origin` when sent, `X-Crowsnest-Action: control`, small JSON body), checked before anything is looked up, and is rate-limited.
- **Stopping and resuming are narrow.** Stop only ends a process whose registry file (`~/.claude/sessions/<pid>.json`) still names that exact session and whose live process is `node.exe` or `claude.exe` created within 2 s of the start time recorded there (read with a fixed PowerShell/CIM query, the pid passed only as an integer), using `%SystemRoot%\System32\taskkill.exe` without a shell; on any doubt nothing is killed, so a reused process id is never touched. Resume only accepts a session id in UUID form, looks `claude` up itself on the absolute `PATH` entries only (never the session folder; a path with characters special to `cmd.exe` is refused), and starts it by absolute path through `%SystemRoot%\System32\cmd.exe` in a new terminal whose working directory is the session's folder, checked like an open request. A `claude.cmd` or `cmd.exe` planted in a repository is never run.
- **Notifications without a shell.** A notification starts `powershell.exe` with a fixed, built-in script (`-EncodedCommand`); the text is passed as JSON on stdin and XML-escaped by the script, never placed on a command line. Text is redacted first, and the click-through link may only point to `http://127.0.0.1:<port>`.
- **Zero runtime dependencies.** The package has only dev dependencies (TypeScript, Vite, Preact for the web build). The server uses Node's built-in modules, including `node:sqlite`.
- **No telemetry, no outbound network.** Nothing is sent anywhere. The only network traffic is local, between your browser (and the hook client) and `127.0.0.1`.

The API is GET-only apart from the hook endpoints, the open endpoints and the control endpoints. Crow's Nest never types into a terminal: it acts on a session only through Claude Code's own hooks (in away mode), by ending a verified process, or by starting `claude --resume` in a new terminal.

## Data and cleanup

Crow's Nest keeps its own data in:

| OS | Location |
| --- | --- |
| Windows | `%LOCALAPPDATA%\crowsnest` |
| macOS / Linux | `$XDG_DATA_HOME/crowsnest`, or `~/.local/share/crowsnest` |

Set `CROWSNEST_DATA_DIR` to use another directory. It contains `crowsnest.db` (SQLite), `hook-token`, and `port` (present while the server runs).

The database is derived data, rebuilt from Claude Code's files, so it is safe to delete. Only history that Claude Code itself has already removed is lost.

To uninstall completely:

1. `crowsnest hooks uninstall`
2. `crowsnest autostart disable` (Windows)
3. Delete the data directory.
4. Delete the clone (or `npm uninstall` the package).

## Development

```
npm test            # node:test, no extra runner; run `npm run build` first or the end-to-end smoke test (test/e2e) is skipped
npm run typecheck   # tsc --noEmit
npm run build       # tsc, vite build of the web UI, then a gzip size check of dist/web (budget 150 KB)
npm run dev         # run the CLI straight from TypeScript
```

Node runs the TypeScript sources directly (type stripping), so tests and `npm run dev` need no transpile step.

For the big picture of the code see [docs/architecture.md](docs/architecture.md). The phase 1 design spec and implementation plan are in `docs/superpowers/specs` and `docs/superpowers/plans`.

## Roadmap

- Adapters for other agents (Codex, Gemini CLI, Cursor). The core model and ports are agent-agnostic; see [Adding a new agent adapter](docs/architecture.md#adding-a-new-agent-adapter).
- Multi-machine.
