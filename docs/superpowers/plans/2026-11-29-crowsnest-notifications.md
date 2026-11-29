# Thông báo desktop Windows: kế hoạch triển khai

**Goal:** Toast Windows khi session chuyển sang `waiting_for_user` hoặc job chuyển sang `failed`.
**Architecture:** `Notifier` thuần (phát hiện chuyển trạng thái, gom, giới hạn) → hàm `send` do `windows-toast.ts` cung cấp; nối trong `src/cli/main.ts` ngay sau `store.apply`.
**Tech:** TypeScript chạy trực tiếp trên Node ≥24 (type stripping: không `enum`, không parameter properties, import có đuôi `.ts`), `node:test`, không phụ thuộc runtime.
**Spec:** `docs/superpowers/specs/2026-11-29-crowsnest-notifications-design.md`

## Global Constraints
- Không thêm dependency. Không dùng shell (`execFile`/`spawn` không `shell: true`).
- Dữ liệu từ agent (tên session, lý do, mô tả job) không bao giờ nằm trong command line; chỉ qua stdin.
- Mọi text hiển thị đi qua `snippet(text, 120)` từ `src/core/redact.ts`.
- URL bấm toast chỉ chấp nhận `http://127.0.0.1:<port>/...`.
- Chữ hiển thị tiếng Việt, ngắn gọn.
- Test: `npm test` (toàn bộ) và `npm run typecheck` phải qua.

## Review Focus
1. Backfill lúc khởi động không được bắn hàng loạt toast (trước `arm()` chỉ ghi nhận).
2. Tên session chứa `"`, `'`, `<`, `&`, `$(...)`, xuống dòng, emoji → toast hiển thị đúng, không thực thi gì.
3. Session flapping waiting → working → waiting trong cửa sổ gom → không spam, vẫn báo đúng.
4. PowerShell không có / lỗi / treo → app không crash, không rò process (timeout).
5. Session đã `ended` khi đang chờ → không báo nữa nếu chưa gửi.

---

### Task 1: `Notifier` (src/notify/notifier.ts, test/notify/notifier.test.ts)

**Interfaces (Produces):**
```ts
export interface Notice { title: string; body: string; sessionId: string | null } // sessionId null khi gom nhiều session
export interface NotifierOptions {
  send: (n: Notice) => void;
  now?: () => number;                                   // mặc định Date.now
  setTimer?: (fn: () => void, ms: number) => unknown;   // mặc định setTimeout (unref)
  clearTimer?: (h: unknown) => void;
  windowMs?: number;      // mặc định 3000
  maxPerMinute?: number;  // mặc định 6
}
export class Notifier {
  constructor(o: NotifierOptions);
  observe(changed: CollectorRecord[]): void; // gọi với kết quả store.apply
  arm(): void;                                // từ đây trở đi mới phát
  dispose(): void;                            // huỷ timer đang chờ, không gửi nữa
}
```
Consumes: `CollectorRecord` (`src/core/ports.ts`), `Session`, `Job` (`src/core/model.ts`), `snippet` (`src/core/redact.ts`).

Hành vi:
- Lưu `status` trước đó của mỗi session/job id và thông tin session gần nhất (tên, cwd, model) để đặt nhãn cho job.
- Sự kiện "waiting": session có `status === 'waiting_for_user'` mà trạng thái trước khác `waiting_for_user` (kể cả chưa từng thấy) và đã `arm()`.
- Sự kiện "job failed": job `status === 'failed'` mà trạng thái trước khác `failed` và đã `arm()`. Job chưa từng thấy mà đến thẳng `failed` sau arm cũng báo.
- Nhãn session: `name` → basename của `cwd` (cả `\` và `/`) → 8 ký tự đầu của id.
- Gom: sự kiện đầu tiên mở cửa sổ `windowMs`; hết cửa sổ thì flush. Khi flush, bỏ những sự kiện "waiting" mà session nay không còn `waiting_for_user`.
- Flush ra **một** Notice:
  - 1 sự kiện waiting: title `Đang chờ bạn · <nhãn>`, body `<snippet(waitingReason) hoặc 'Cần bạn phản hồi'>` + (model ? ` · <model>` : ''), sessionId = id.
  - 1 job lỗi: title `Job lỗi · <nhãn session>`, body `snippet(description) ?? 'Job nền'`, sessionId = job.sessionId.
  - Nhiều: title `<N> session đang chờ bạn` nếu chỉ có waiting, `<N> job lỗi` nếu chỉ có job lỗi, ngược lại `<N> việc cần bạn xem`; body là các nhãn nối bằng `, ` (tối đa 3 rồi `, +K`); sessionId = id chung nếu tất cả cùng một session, ngược lại null.
- Giới hạn: tối đa `maxPerMinute` Notice trong 60 s trượt; vượt thì bỏ (không xếp hàng).
- `send` ném lỗi → nuốt, không ảnh hưởng lần sau.

- [ ] Viết test (dùng timer giả qua `setTimer/clearTimer/now`), tối thiểu:
  `does not notify before arm but remembers state` (waiting trước arm, sau arm vẫn waiting → không báo),
  `notifies a session that starts waiting after arm`,
  `re-notifies after waiting → working → waiting across windows`,
  `batches several sessions in one window into one notice` (title `3 session đang chờ bạn`, body có `+K` khi >3... dùng 5 session → `a, b, c, +2`),
  `drops a waiting event whose session stopped waiting before flush`,
  `notifies a failed job with the session label`,
  `label falls back to cwd basename then id prefix` (cwd `C:\\x\\repo` → `repo`),
  `rate-limits to maxPerMinute`,
  `redacts secrets in reasons` (reason chứa `sk-ant-` + 30 ký tự → body chứa `[REDACTED]`),
  `swallows send errors`, `dispose cancels a pending flush`.
- [ ] Viết code, chạy `node --disable-warning=ExperimentalWarning --test test/notify/notifier.test.ts` → pass; `npm run typecheck` → pass.

### Task 2: Gửi toast Windows (src/notify/windows-toast.ts, test/notify/windows-toast.test.ts)

**Interfaces (Produces):**
```ts
export const TOAST_APP_ID: string; // dùng AppId của PowerShell: '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
export function isSafeLaunchUrl(url: string): boolean; // true chỉ khi new URL(url) có protocol 'http:', hostname '127.0.0.1', port là số, không có username/password
export function toastPayload(n: Notice, baseUrl: string | null): string; // JSON stdin: {title, body, launch|null}; launch = `${baseUrl}/#/session/${encodeURIComponent(id)}` khi có sessionId và isSafeLaunchUrl(baseUrl+'/') ; '/'-cuối của baseUrl được bỏ trước khi nối
export function toastScript(): string; // script PowerShell cố định (không tham số), đọc JSON từ [Console]::In, XML-escape bằng [System.Security.SecurityElement]::Escape, dựng <toast> (activationType="protocol" launch=... khi có launch), hiển thị bằng ToastNotificationManager::CreateToastNotifier(appId)
export interface ToastSender { send(n: Notice): void }
export function createWindowsToastSender(o: {
  baseUrl: () => string | null;
  spawnFn?: typeof import('node:child_process').spawn; // để test
  timeoutMs?: number; // mặc định 10000
}): ToastSender;
```
Consumes: `Notice` từ `src/notify/notifier.ts` (Task 1, chạy song song — import kiểu `import type { Notice } from './notifier.ts'`).

Chi tiết:
- Lệnh: `spawn('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand', <base64 UTF-16LE của toastScript()>], { windowsHide: true, stdio: ['pipe','ignore','ignore'] })`. Mã hoá base64 tính một lần.
- Ghi payload vào stdin rồi `end()`. Timeout → `kill()`. Bắt `error` trên process và stdin (EPIPE). Không bao giờ throw ra ngoài.
- Không đồng thời quá 2 process; vượt thì bỏ thông báo.
- Script đặt `$ErrorActionPreference='Stop'`, nạp `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]` và `[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]`, template `ToastGeneric` với 2 `<text>`; đọc stdin bằng UTF-8 (`[Console]::InputEncoding = [Text.Encoding]::UTF8` trước khi đọc).

- [ ] Test (không chạy PowerShell thật, dùng `spawnFn` giả trả về EventEmitter có `stdin` giả):
  `isSafeLaunchUrl accepts http://127.0.0.1:4747/ and rejects https, localhost, other hosts, credentials, javascript:`,
  `payload carries launch only for a safe base url and a session id`,
  `payload encodes hostile text as data` (title `"; Remove-Item C:\\ -Recurse; "<x>&` → JSON.parse(payload).title giữ nguyên),
  `argv never contains notice text` (tham số spawn không chứa title/body),
  `encoded command decodes back to toastScript()`,
  `kills the process on timeout`, `swallows spawn errors and EPIPE`, `drops when 2 toasts are in flight`.
- [ ] Code; chạy test file đó và `npm run typecheck` → pass.
- [ ] Thêm test thủ công tuỳ chọn: `test/notify/windows-toast.manual.mjs` KHÔNG — bỏ; controller sẽ thử toast thật.

### Task 3 (controller): nối vào CLI, tài liệu, thử thật
- `CliArgs.notify: boolean` (mặc định `process.platform === 'win32'`), cờ `--no-notify`, cập nhật usage, test parseArgs.
- Trong `runStart`: tạo `Notifier` với `send` = `createWindowsToastSender({ baseUrl: () => server.url })`; `observe(changed)` ngay sau `store.apply`; `arm()` khi `collector.start` xong backfill; `dispose()` khi tắt.
- README: mục ngắn "Thông báo".
- Thử thật: bắn một toast trên máy, chụp xác nhận với người dùng.
