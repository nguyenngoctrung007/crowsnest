# Phase 2 điều khiển: kế hoạch triển khai

**Goal:** Chế độ vắng mặt (cấp quyền / trả lời câu hỏi / giao việc tiếp từ dashboard), dừng và tiếp tục session.
**Architecture:** Hook điều khiển riêng `control-client` long-poll tới `ControlHub` trong server; dashboard gọi API điều khiển; dừng/tiếp tục qua module `session-process`.
**Tech:** TypeScript chạy trực tiếp trên Node ≥24 (type stripping: không enum, không parameter properties, import có đuôi `.ts`), node:test, Preact + Vite. Không thêm dependency.
**Spec:** `docs/superpowers/specs/2026-11-29-crowsnest-phase2-control-design.md`

## Global Constraints
- Không shell; exe gọi bằng đường dẫn tuyệt đối dưới `%SystemRoot%` / `%LOCALAPPDATA%` (chỉ chấp nhận giá trị dạng `X:\...`). Đường dẫn thư mục chỉ đi vào `cwd`, không vào argv.
- Nội dung tool đầy đủ chỉ nằm trong bộ nhớ (ControlHub), không ghi DB/log; mọi text khác hiển thị qua `snippet()`.
- Lỗi HTTP chỉ trả thông điệp chung. Không CORS.
- Fail-safe: server tắt / lỗi / hết giờ → hook thoát 0 không output → Claude Code chạy như bình thường.
- CSP chặt cho web (không `style=`, không script inline), câu chữ tiếng Việt ngắn gọn.
- `npm run typecheck`, `npm test`, `npm run build` phải qua.

## Hợp đồng chung

### ControlHub (`src/server/control.ts`, Task A)
```ts
export type PendingKind = 'permission' | 'question' | 'turn_end';
export interface QuestionView { question: string; header: string | null; multiSelect: boolean;
  options: Array<{ label: string; description: string | null }> }
export interface PendingView {
  id: string;            // random 16 hex
  sessionId: string; kind: PendingKind; createdAt: number; expiresAt: number;
  toolName: string | null;      // permission
  toolInput: unknown | null;    // permission: tool_input đầy đủ (chỉ trong bộ nhớ)
  questions: QuestionView[] | null; // question (từ tool_input.questions của AskUserQuestion)
  lastMessage: string | null;   // turn_end: snippet(last_assistant_message, 300)
}
export interface ControlState { away: { on: boolean; until: number | null }; pending: PendingView[] }
export type Resolution =
  | { action: 'allow' } | { action: 'deny'; text?: string } | { action: 'terminal' }
  | { action: 'answer'; text: string } | { action: 'reply'; text: string } | { action: 'done' };
export class ControlHub {
  constructor(o?: { now?: () => number; maxHoldMs?: number /* 540000 */; onChange?: (s: ControlState) => void;
    onPending?: (p: PendingView) => void });
  state(): ControlState;
  setAway(on: boolean, hours?: number): ControlState;   // hours nguyên 1..24, mặc định 8; tắt → giải phóng mọi pending
  hold(payload: unknown, signal: AbortSignal): Promise<unknown | null>; // null = không quyết định
  resolve(id: string, r: Resolution): 'ok' | 'not_found' | 'bad_action';
  close(): void;
}
```
`hold`: trả `null` ngay nếu vắng mặt tắt, payload không hợp lệ, hoặc event không thuộc PermissionRequest / PreToolUse(tool_name `AskUserQuestion`) / Stop. Hết `maxHoldMs`, `signal` abort, hoặc vắng mặt hết hạn → `null` và xoá pending. Action phải khớp kind: permission ↔ allow/deny/terminal; question ↔ answer/terminal; turn_end ↔ reply/done (khác → `bad_action`). Text trim, 1..4000 ký tự (deny cho phép rỗng → lời nhắn mặc định "The user denied this in Crow's Nest."). Đầu ra đúng như spec ("Đầu ra cho Claude Code"); `terminal`/`done` → `null`.

### HTTP (Task A)
| Route | Bảo vệ | Body | Trả |
|---|---|---|---|
| `POST /api/hooks/claude-code/control` | token hook như route hook (không Origin) | payload hook JSON ≤ 256 KB | 204, hoặc 200 `{"output": {...}}` |
| `GET /api/control` | như GET khác | — | 200 `ControlState` |
| `POST /api/control/away` | browser-guard | `{"on":bool,"hours"?:1..24}` | 200 `ControlState` |
| `POST /api/control/pending/<id>` | browser-guard | `Resolution` | 204 / 404 `not found` / 400 `bad request` |
| `POST /api/sessions/<id>/stop` | browser-guard | `{}` | 204 / 404 / 409 `not running` / 500 `failed` / 501 `not supported` |
| `POST /api/sessions/<id>/resume` | browser-guard | `{}` | 204 / 404 / 409 `not ended` hoặc `folder missing` / 503 `app not found` / 501 |
browser-guard = đúng như route open hiện có (Origin bắt buộc đúng, Sec-Fetch-Site same-origin nếu có, JSON, body ≤ 8 KB) với header `X-Crowsnest-Action: control`; kiểm tra trước mọi tra cứu; giới hạn 20 lệnh / 10 s. SSE: sự kiện `control` mang `ControlState` mỗi khi đổi.

### session-process (`src/server/session-process.ts`, Task B)
```ts
export interface SessionProcess {
  stop(s: Session): Promise<'ok' | 'not_running' | 'not_supported' | 'failed'>;
  resume(s: Session, dir: string): 'ok' | 'app_not_found' | 'not_supported' | 'bad_id';
}
export function createSessionProcess(o: { sessionsDir: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean; spawnFn?: typeof import('node:child_process').spawn;
  execFileFn?: typeof import('node:child_process').execFile; readFile?: (p: string) => string | null;
  isAlive?: (pid: number) => boolean }): SessionProcess;
```

### control-client + install (Task C)
- `src/hooks/control-client.ts`: entry như hook-client; stdin ≤ 1 MB trong 1 s; POST `/api/hooks/claude-code/control` (agent:false, token, timeout 560 s); 200 + `output` là object → `process.stdout.write(JSON.stringify(output))`; mọi trường hợp khác không in gì; luôn thoát 0; hard exit 580 s.
- `installHooks(settingsFile, command, now?, opts?: { controlCommand?: string })`: khi có `controlCommand` thêm (idempotent) các mục `{ matcher, hooks:[{type:'command', command: controlCommand, timeout: 600}] }` cho `PermissionRequest` (""), `PreToolUse` ("AskUserQuestion"), `Stop` (""). Phân biệt mục quan sát và mục điều khiển theo đường dẫn client trong command; cài lại không nhân bản; `uninstallHooks` gỡ cả hai. CLI `crowsnest hooks install --control`; `hooks status` báo thêm dòng điều khiển.

### Web (Task D)
`web/src/api.ts`: `fetchControl()`, `setAway(on, hours?)`, `resolvePending(id, r)`, `stopSession(id)`, `resumeSession(id)` — POST với header `Content-Type: application/json` và `X-Crowsnest-Action: control`, trả `{ok:true, data?} | {ok:false, error}`; live: lắng nghe SSE `control`.

## Review Focus
1. Trang web lạ không kích hoạt được bất kỳ lệnh điều khiển nào (kể cả cổng localhost khác).
2. Server tắt hoặc vắng mặt tắt giữa chừng → mọi hook đang giữ trả về ngay, Claude Code tiếp tục bình thường; không treo quá 600 s.
3. Hai tab cùng trả lời một pending → chỉ lần đầu có hiệu lực (lần sau 404).
4. Dừng: pid đã bị tái sử dụng bởi process khác (registry không còn khớp) → không kill.
5. Tin nhắn có ký tự đặc biệt / xuống dòng / rất dài → đến Claude nguyên vẹn (≤ 4000), không vỡ JSON.

---

### Task A (Opus): ControlHub + routes — `src/server/control.ts`, `src/server/http.ts`, `test/server/control.test.ts`, `test/server/http-control.test.ts`
- ControlHub như hợp đồng; `ServerOptions` thêm `control?: ControlHub` và `sessionProcess?: SessionProcess` (mặc định `new ControlHub()` / `createSessionProcess({ sessionsDir: claudePaths().sessionsDir })`); `RunningServer` thêm `control: ControlHub`. Hub `onChange` → SSE `control`.
- Long-poll: `server.requestTimeout` không được cắt kết nối giữ (kiểm chứng bằng test với maxHoldMs nhỏ và một test thời gian giả); khi `req` đóng → abort.
- Gom phần browser-guard của route open thành helper dùng chung (nhận giá trị action header).
- Resume: thư mục qua `usableDir` + `realDir` như open.
- Tests: hold null khi tắt vắng mặt; mỗi kind tạo pending đúng nội dung; resolve từng action → output đúng JSON spec; action sai kind → bad_action; hết giờ / abort / setAway(false) giải phóng; hai lần resolve; route control yêu cầu token, 204 khi tắt, 200 output khi có quyết định qua `/api/control/pending/<id>`; browser-guard 403 các trường hợp; stop/resume map kết quả SessionProcess giả ra status đúng; SSE nhận `control`.

### Task B (Sonnet): `src/server/session-process.ts`, `test/server/session-process.test.ts`
- stop: chỉ khi `s.status !== 'ended'`, `pid` nguyên dương, `readFile(join(sessionsDir, pid + '.json'))` parse được và trường session id trong đó (đọc `src/adapters/claude/sessions.ts` để biết tên trường) bằng `s.id`, `isAlive(pid)`; rồi `execFile(<SystemRoot>\System32\taskkill.exe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })` → `ok` khi exit 0, ngược lại `failed`. Không đủ điều kiện → `not_running`. Không phải win32 → `not_supported`. Không bao giờ đọc file `*.key`.
- resume: id khớp `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i` (không → `bad_id`); wt có (lstat như open.ts) → `spawn(wt, ['-d', '.', 'cmd.exe', '/k', 'claude', '--resume', id], { cwd: dir, detached: true, stdio: 'ignore' })`; không → `spawn(<SystemRoot>\System32\cmd.exe, ['/k', 'claude', '--resume', id], { cwd: dir, detached: true, stdio: 'ignore' })`; cmd.exe không có → `app_not_found`. Bắt `error`, `unref()`.
- Tests với deps giả: mọi nhánh trên; argv không chứa dir; pid bị tái sử dụng (registry ghi session khác) → not_running; id độc hại (`x & calc`) → bad_id.

### Task C (Sonnet): `src/hooks/control-client.ts`, `src/hooks/install.ts`, `src/cli/main.ts` (chỉ phần hooks/parse), `test/hooks/control-client.test.ts`, `test/hooks/install.test.ts` (bổ sung), `test/cli/cli.test.ts` (bổ sung)
- Như hợp đồng. Dùng lại helper đọc token/port/stdin của hook-client (export nếu cần, không đổi hành vi hook-client).
- Tests: in đúng output khi server trả 200; không in gì với 204/500/JSON hỏng/server tắt; stdin quá lớn; install --control idempotent, không đụng hook của người khác, uninstall gỡ hết; `parseArgs(['hooks','install','--control'])`.

### Task D (Sonnet): UI — `web/src/api.ts`, `web/src/live.ts`, components mới, `Overview.tsx`, `SessionDetail.tsx`, `main.tsx` (topbar), CSS
- Công tắc "Vắng mặt" ở topbar (popover chọn 1/4/8/24 giờ; khi bật hiện "Vắng mặt đến 18:30" màu hổ phách; nhắc cần `crowsnest hooks install --control` trong popover).
- Khối "Cần bạn xử lý" (trên cùng Tổng quan, và trong trang session cho session đó): mỗi pending là một thẻ:
  - permission: tên tool + nội dung (Bash → `command` dạng mono; Edit/Write → `file_path`; khác → JSON rút gọn, có nút mở rộng); nút **Cho phép**, **Từ chối** (ô lời nhắn tuỳ chọn), **Để terminal**.
  - question: từng câu hỏi với các phương án (radio, hoặc checkbox khi multiSelect) + ô "Khác"; **Gửi trả lời** ghép thành text `"<header hoặc câu hỏi>: <lựa chọn>"` mỗi dòng; **Để terminal**.
  - turn_end: lastMessage + textarea; **Gửi** / **Xong**.
  - Đồng hồ đếm ngược tới `expiresAt`.
- Trang session: nút **Dừng session** (khi chưa ended; xác nhận hai bước "Bấm lần nữa để dừng") và **Tiếp tục trong terminal** (khi ended). Thông báo kết quả ngắn bằng `role="status"`.
- Kiểm tra typecheck, build (budget), ảnh chụp bằng `scripts/screenshot.mjs` (thêm dữ liệu demo pending nếu script hỗ trợ fixture, nếu không thì bỏ qua ảnh pending và báo lại).

### Task E (controller): nối Notifier (toast cho pending mới khi vắng mặt), `main.ts` (tạo hub, truyền vào server, đóng khi tắt), README + architecture, review cuối (Opus) toàn nhánh.
