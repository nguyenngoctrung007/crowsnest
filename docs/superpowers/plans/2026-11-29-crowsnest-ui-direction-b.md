# Crow's Nest UI Direction B Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the whole web UI in direction B (light, clean, Vercel/Stripe-like) and add per-session activity data for sparklines.

**Architecture:** Same Preact app. A token-based design system in `web/src/styles/` (base + components), small reusable components (Card, Kpi, ModelBadge, Sparkline, Banner, Segmented), then each view re-laid-out using them. Each view owns its own CSS file imported from the view (`import './overview.css'`) so parallel tasks don't collide. One server addition: `activity` in `/api/overview`.

**Tech Stack:** Preact + Vite (build-time), node:test, no new dependencies.

**Spec:** [docs/superpowers/specs/2026-11-29-crowsnest-ui-direction-b-design.md](../specs/2026-11-29-crowsnest-ui-direction-b-design.md)

## Global Constraints

- No new dependencies (runtime or dev). No external fonts/CDNs.
- Strict CSP stays: no `style=` attributes, no inline scripts, no `dangerouslySetInnerHTML`; chart geometry only via SVG attributes (x, y, width, height, points, d).
- `dist/web` < 150 KB gzip (checked by `scripts/size-check.mjs` in `npm run build`).
- Light theme default; dark via `@media (prefers-color-scheme: dark)` overriding the same CSS variables.
- Model colors: opus = violet, sonnet = green, haiku = amber, fable = rose, other = slate. Status colors: waiting = amber, working = blue, idle = slate, ended = light slate, failed = red, succeeded = green.
- UI copy Vietnamese, short. Keep all existing data/functions (no feature removal), keep hash routes and existing tests green.
- Accessibility: status/model conveyed by text too (not color only), visible focus, semantic headings, buttons are `<button>`.
- Commits: plain conventional messages, NO Co-Authored-By / AI attribution.

## Review Focus

1. **Empty and huge states:** no sessions at all; 30+ working sessions; very long session/repo names → layout must not overflow horizontally (cards wrap, names ellipsize with full name in `title`). *(Task 3 test via `format`/layout helper + manual screenshot check in Task 6)*
2. **Dark mode:** every new color defined as a variable with a dark override; no hard-coded light-only colors. *(Task 2 test: CSS lint script asserts no hex colors outside `:root`/dark blocks)*
3. **CSP:** no inline style sneaks in (e.g. dynamic widths). *(Task 2 test: grep test over `web/src/**/*.tsx` for `style=` → none)*
4. **Sparkline with zero/one/negative data** renders a flat baseline, no NaN in SVG. *(Task 2 Sparkline helper tests)*
5. **Activity API cost:** computing buckets must not scan unbounded history. *(Task 1 test: only last 60 min rows queried)*

---

### Task 1: Activity data in `/api/overview`

**Files:** Modify `src/server/usage.ts`, `src/server/routes.ts`, `web/src/api.ts` (type only); Test `test/server/usage.test.ts`, `test/server/http.test.ts`

**Interfaces:**
- Produces: `export function activityBuckets(rows: Usage[], now: number, buckets = 12, bucketMs = 300_000): number[]` (oldest→newest, headline tokens = input+output+cacheCreation; rows outside the window ignored; future rows ignored).
- `/api/overview` response gains `activity: Record<string, { burnRate: number; buckets: number[] }>` for every non-ended session in the response; computed from ONE `store.usageRows({ from: now - 3_600_000, to: now + 1 })` call grouped by sessionId.
- `web/src/api.ts`: `OverviewResp` gains `activity: Record<string, { burnRate: number; buckets: number[] }>`.

- [ ] **Step 1: Failing tests:** `activityBuckets places rows into 5-minute buckets` (rows at now-1m, now-7m, now-59m → buckets[11], [10], [0]); `activityBuckets ignores rows older than the window and in the future`; `activityBuckets excludes cacheRead`; `activityBuckets returns zeros for no rows` (length 12); route test `overview includes activity for live sessions only` (ended session absent; buckets length 12; burnRate number).
- [ ] **Step 2:** Run `node --test test/server/usage.test.ts test/server/http.test.ts` → FAIL.
- [ ] **Step 3:** Implement; reuse `burnRate` from usage.ts.
- [ ] **Step 4:** Run → PASS; `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(server): per-session activity buckets in overview`.

### Task 2: Design system and shared components

**Files:** Create `web/src/styles/tokens.css`, `web/src/styles/base.css`, `web/src/styles/components.css`, `web/src/components/{Card,Kpi,ModelBadge,Sparkline,Banner,Segmented}.tsx`; Modify `web/src/main.tsx` (import the three CSS files instead of `styles.css`), `web/src/components/{StatusBadge,Meta,JobItem,SessionRow}.tsx` (restyle to new classes; `ModelTag` re-exported as `ModelBadge` alias for compatibility), `web/src/format.ts`; Delete `web/src/styles.css`; Test `test/web/format.test.ts`, new `test/web/sparkline.test.ts`, new `test/web/csp-style.test.ts`

**Interfaces (Produces):**
```ts
// format.ts
export type ModelFamily = 'opus' | 'sonnet' | 'haiku' | 'fable' | 'other';
export function modelFamily(id: string | null): ModelFamily;          // 'claude-opus-5-5' → 'opus', 'claude-mythos-5-2' → 'fable', null → 'other'
// Sparkline.tsx
export function sparkPoints(values: number[], width: number, height: number): string; // SVG polyline points, flat baseline at height-1 when max<=0, never NaN
export function Sparkline(p: { values: number[]; label: string; width?: number; height?: number }): JSX.Element; // <svg role="img" aria-label={label}> with area + line
// Card.tsx
export function Card(p: { title?: ComponentChildren; actions?: ComponentChildren; children: ComponentChildren; tone?: 'default' | 'warning' | 'danger'; class?: string }): JSX.Element;
// Kpi.tsx
export function Kpi(p: { label: string; value: ComponentChildren; sub?: ComponentChildren }): JSX.Element;
// ModelBadge.tsx
export function ModelBadge(p: { model: string | null }): JSX.Element;  // class `badge model-${family}`, text modelLabel(), title = full id
// Banner.tsx
export function Banner(p: { tone: 'warning' | 'danger' | 'info'; children: ComponentChildren }): JSX.Element; // role="status"
// Segmented.tsx
export function Segmented<T extends string>(p: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }): JSX.Element; // role="group", buttons with aria-pressed
```
- Tokens: `--bg #f6f7f9`, `--surface #fff`, `--border #e5e7eb`, `--text #0f172a`, `--muted #64748b`, `--accent #2563eb`, radius `--r 10px`, shadow `--shadow 0 1px 2px rgb(0 0 0 / .05)`, spacing `--s1..--s6` (4,8,12,16,24,32), status and model colors as `--c-waiting`, `--c-working`, ..., `--m-opus-bg/--m-opus-fg` etc.; dark overrides for all.
- Topbar style (brand, tabs as underline, live dot), `.card`, `.kpi-row` (grid auto-fit min 180px), `.badge`, `.pill.status-*`, `.banner.tone-*`, `.table` (zebra-free, row borders, sticky header), `.chip`, `.segmented`, `.ellipsis` (with `min-width:0`), `.grid-cards` (auto-fill min 280px), `main` max-width 1200px.

- [ ] **Step 1: Failing tests:** `modelFamily maps ids` (table incl. mythos→fable, unknown→other, null→other); `sparkPoints flat baseline for zeros/empty/negatives, no NaN`; `sparkPoints scales max to top`; `csp: no style= attribute in web/src tsx` (reads files, asserts none contain `style=`); `css: hex colors only inside :root or dark-scheme blocks` (parse `web/src/styles/*.css` + view css files: every `#[0-9a-f]{3,8}` appears inside a block whose selector is `:root` or within the dark media query).
- [ ] **Step 2:** Run `node --test test/web` → FAIL.
- [ ] **Step 3:** Implement tokens/base/components CSS and components; restyle existing shared components; delete styles.css; keep current views compiling (they may look partially restyled until Tasks 3–5).
- [ ] **Step 4:** `npm test && npm run typecheck && npm run build` → PASS, size within budget.
- [ ] **Step 5: Commit** `feat(web): design tokens and shared components for direction B`.

### Task 3: App shell and Overview

**Files:** Modify `web/src/main.tsx` (topbar), `web/src/views/Overview.tsx`; Create `web/src/views/overview.css`; Test `test/web/format.test.ts` (any new pure helpers)

**Interfaces:** Consumes Task 1 `activity` and Task 2 components.
- Topbar: `⛵ Crow's Nest` brand, tabs (Tổng quan / Workspaces / Usage), live dot from `useConnection().connected` with text ("Live"/"Mất kết nối"), today headline tokens at right (from overview store data when available).
- Overview order: Banner per `waiting_for_user` session (name link, `waitingReason`, "chờ X phút", ModelBadge) → Kpi row (Token hôm nay + ~cost, Cache đọc, Job đang chạy, Session rảnh) → "Đang làm" `.grid-cards` of session cards (title link + SessionStamp, ModelBadge, status pill + `formatTokens(burnRate)`/giờ, Sparkline of `activity[id].buckets` with aria-label "Hoạt động 60 phút", counts "N subagent · M job" from running jobs of that session) → conflicts Banner(s) (tone warning) → "Rảnh & vừa dừng" compact list (row: status pill, name, stamp, dir, model, relative time) → collapsible "Tự động" group → "Job nền" Card (running + failed last hour via JobItem). Empty state: friendly message "Chưa có session nào đang chạy" with a hint about `crowsnest hooks install`.
- Long names: `.ellipsis` with `title`.

- [ ] **Step 1: Failing test** for any new pure helper (e.g. `countRunningBySession(jobs)` → map sessionId → {subagents, commands}) in `web/src/format.ts`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement helper + views.
- [ ] **Step 4:** `npm test && npm run typecheck && npm run build`.
- [ ] **Step 5: Commit** `feat(web): direction B shell and overview`.

### Task 4: Session detail

**Files:** Modify `web/src/views/SessionDetail.tsx`; Create `web/src/views/session.css`

- Header Card: title + SessionStamp, status pill (inferred marker kept), ModelBadge, cwd (ellipsis), started/last activity relative.
- Kpi row: Token (+ cache đọc), Chi phí ước tính, Tốc độ (burnRate/giờ), Phiên bản.
- Two sections as Cards: "Job & subagent" (JobItem rows with ModelBadge, duration, status pill; output viewer unchanged) and "Timeline" (filters as Segmented/chip toggles; event rows with type icon-text, time, snippet ellipsis, expandable detail unchanged; subagent nesting kept).
- Behavior (abortable loadMore, filters, detail fetch) unchanged.

- [ ] **Step 1:** Add/adjust a pure helper test if any helper is added; else note "view-only".
- [ ] **Step 2–4:** Implement; `npm test && npm run typecheck && npm run build`.
- [ ] **Step 5: Commit** `feat(web): direction B session detail`.

### Task 5: Workspaces and Usage

**Files:** Modify `web/src/views/Workspaces.tsx`, `web/src/views/Usage.tsx`, `web/src/components/BarChart.tsx` (colors via classes `series-0..7` defined in components.css by Task 2 or in usage.css); Create `web/src/views/workspaces.css`, `web/src/views/usage.css`

- Workspaces: one Card per repo (title = repo basename + full path muted, remote URL host if present), worktree rows (branch chip, dirty/ahead/behind chips), sessions as chips (status color dot + name + model); conflicts as Banner on the repo card.
- Usage: Kpi row (Tổng token 30 ngày, Cache đọc, Chi phí ước tính), Segmented "Theo repo / Theo model", chart inside Card with legend chips, top-sessions table in Card (`.table`, right-aligned numbers, ModelBadge, SessionStamp).

- [ ] **Step 1:** Tests for any new pure helper; else view-only.
- [ ] **Step 2–4:** Implement; `npm test && npm run typecheck && npm run build`.
- [ ] **Step 5: Commit** `feat(web): direction B workspaces and usage`.

### Task 6: Visual QA with headless screenshots

**Files:** Create `scripts/screenshot.mjs` (dev-only helper, not shipped: not in package.json `files`), `test/fixtures/ui-demo/` (invented data tree: 1 waiting, 3 working with usage in last hour, 4 idle, 2 ended, 1 automated, jobs running/failed, two repos one with a worktree and a subfolder session, a very long session name)

- `scripts/screenshot.mjs`: start the built CLI on a free port with `CROWSNEST_DATA_DIR`/`CLAUDE_CONFIG_DIR`/`TMP` pointing at a temp copy of `test/fixtures/ui-demo`, wait for `/api/health`, then run Microsoft Edge headless (`msedge.exe --headless=new --disable-gpu --window-size=1440,1000 --screenshot=<file> <url>`; locate via `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe` or `C:/Program Files/Microsoft/Edge/Application/msedge.exe`, skip with a message if absent) for `#/`, `#/session/<waiting id>`, `#/workspaces`, `#/usage`, plus `--force-dark-mode` variants of `#/` and a 390px-wide mobile shot of `#/`. Save PNGs to a path given by `--out` (default `.superpowers/screens/`). Stop the CLI.
- Run it, inspect the PNGs (Read tool), fix visual defects found (overflow, misalignment, unreadable contrast, empty-looking areas), re-run until clean. List the final PNG paths in the report.

- [ ] **Step 1:** Create fixtures + script. **Step 2:** `npm run build && node scripts/screenshot.mjs --out <dir>`. **Step 3:** Inspect + fix + repeat. **Step 4:** `npm test && npm run typecheck && npm run build`.
- [ ] **Step 5: Commit** `chore(web): ui demo fixtures and screenshot helper; visual fixes`.
