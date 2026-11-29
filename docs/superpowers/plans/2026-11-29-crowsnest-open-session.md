# Mở session: kế hoạch triển khai

**Goal:** Nút mở thư mục session/workspace trong VS Code, terminal, Explorer.
**Architecture:** `src/server/open.ts` (chọn chương trình + chạy) và route POST trong `src/server/http.ts`; UI gọi qua `web/src/api.ts`, component `OpenButtons`.
**Tech:** TypeScript chạy trực tiếp trên Node ≥24 (type stripping: không enum, không parameter properties, import có đuôi `.ts`), node:test, Preact + Vite cho web. Không thêm dependency.
**Spec:** `docs/superpowers/specs/2026-11-29-crowsnest-open-session-design.md`

## Global Constraints
- Không shell (`spawn` không `shell: true`). Đường dẫn thư mục không bao giờ nằm trong argv: dùng `cwd`.
- Thư mục chỉ lấy từ store, không từ request.
- CSP chặt: không `style=` inline, không script inline; không thư viện UI/icon (SVG viết tay).
- Lỗi HTTP chỉ trả thông điệp chung, không bao giờ trả đường dẫn.
- `npm run typecheck`, `npm test`, `npm run build` (budget 150 KB gzip) phải qua.

## Hợp đồng API (cả hai task dùng đúng như sau)
`POST /api/sessions/<id>/open` · `POST /api/workspaces/<id>/open`
Header bắt buộc: `Content-Type: application/json`, `X-Crowsnest-Action: open`, `Origin` = `http://127.0.0.1:<port>` hoặc `http://localhost:<port>`.
Body: `{"target":"vscode"|"terminal"|"explorer"}` (≤ 1024 byte).
Trả lời (JSON `{error}` khi lỗi):
| Status | error | Khi nào |
|---|---|---|
| 204 | — | đã khởi chạy |
| 400 | `bad request` | body/JSON/target sai |
| 403 | `forbidden` | thiếu/sai Origin, X-Crowsnest-Action, Sec-Fetch-Site khác same-origin |
| 404 | `not found` | không có session/workspace hoặc không có thư mục |
| 405 | `method not allowed` | không phải POST |
| 409 | `folder missing` | thư mục không tồn tại / không phải thư mục / không hợp lệ (UNC, tương đối) |
| 413 | `payload too large` | |
| 415 | `unsupported media type` | |
| 429 | `too many requests` | quá 5 lần / 10 s |
| 501 | `not supported` | không phải Windows |
| 503 | `app not found` | không tìm thấy chương trình (VS Code) |

## Review Focus
1. Trang web khác (fetch/form từ origin khác, kể cả cổng localhost khác) không kích hoạt được mở.
2. Session có cwd là UNC (`\\server\share`) hoặc thư mục đã bị xoá → 409, không khởi chạy gì.
3. Tên thư mục chứa `;`, `,`, `&`, `"`, khoảng trắng, Unicode → mở đúng, vì đường dẫn chỉ nằm trong `cwd`.
4. Bấm liên tục → tối đa 5 lần / 10 s.
5. VS Code không cài → 503 và UI báo "Không tìm thấy VS Code".

---

### Task A: Backend (src/server/open.ts, src/server/http.ts, test/server/open.test.ts, test/server/http-open.test.ts)

**Produces:**
```ts
export type OpenTarget = 'vscode' | 'terminal' | 'explorer';
export interface Launch { file: string; args: string[] }
export function isOpenTarget(v: unknown): v is OpenTarget;
// Chọn chương trình; null khi không tìm thấy. exists() để test.
export function resolveLaunch(target: OpenTarget, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): Launch | null;
// Kiểm tra thư mục: tuyệt đối, không UNC (bắt đầu bằng \\ hoặc //), tồn tại, là thư mục.
export function usableDir(dir: string | null, stat?: (p: string) => { isDirectory(): boolean } | null): boolean;
export interface Opener { open(target: OpenTarget, dir: string): 'ok' | 'app_not_found' | 'not_supported' }
export function createOpener(o?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean;
  spawnFn?: typeof import('node:child_process').spawn }): Opener;
export class RateLimiter { constructor(max: number, windowMs: number, now?: () => number); take(): boolean }
```
- `resolveLaunch`: vscode → Code.exe ở `%LOCALAPPDATA%\Programs\Microsoft VS Code\` rồi `%ProgramFiles%\Microsoft VS Code\`, args `['.']`; terminal → `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe` args `['-d', '.']`, không có thì `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` args `['-NoExit']`; explorer → `%SystemRoot%\explorer.exe` args `['.']`. Biến môi trường chỉ dùng khi là đường dẫn tuyệt đối có ổ đĩa (`/^[A-Za-z]:\\/`), ngược lại bỏ qua (SystemRoot mặc định `C:\Windows`).
- `createOpener().open`: `spawn(file, args, { cwd: dir, detached: true, stdio: 'ignore', windowsHide: false })`, bắt `error`, `unref()`. Không chờ.
- `ServerOptions` thêm `opener?: Opener` (mặc định `createOpener()`), để test tiêm opener giả.
- http.ts: route POST trước `discard(req)`; chạy `checkRequest` như cũ rồi thêm kiểm tra riêng: Origin bắt buộc và đúng, `sec-fetch-site` nếu có phải `same-origin`, `x-crowsnest-action === 'open'`, content-type JSON, body ≤ 1024 (dùng `readBody`). Thứ tự: method → id tồn tại → các kiểm tra header → body → target → rate limit → usableDir → open. Id lấy từ segment đã decode; tra `store.getSession(id)?.cwd` hoặc workspace qua `store.listWorkspaces()` (hoặc thêm `getWorkspace(id)` vào Store nếu gọn hơn).
- Tests (`open.test.ts`): resolveLaunch cho từng target với exists giả (có/không VS Code, có/không wt), env độc hại (`SystemRoot='.\\x'`) bị bỏ qua; usableDir từ chối null, tương đối, `\\\\srv\\share`, `//srv/share`, đường dẫn không tồn tại, file; open() gọi spawn với cwd=dir và argv không chứa dir; RateLimiter 5/10 s.
- Tests (`http-open.test.ts`) qua server thật với opener giả: 204 + opener được gọi đúng target/dir; 403 khi thiếu Origin, Origin lạ, cổng khác, thiếu X-Crowsnest-Action, Sec-Fetch-Site cross-site; 415; 400 target sai; 404 id lạ; 409 thư mục không tồn tại; 429 lần thứ 6; 405 GET; lỗi không chứa đường dẫn.

### Task B: Frontend (web/src/api.ts, web/src/components/OpenButtons.tsx, web/src/components/open-buttons.css hoặc thêm vào components.css, web/src/views/SessionDetail.tsx, web/src/views/Workspaces.tsx)

**Produces/Consumes:** hợp đồng API ở trên.
```ts
// web/src/api.ts
export type OpenTarget = 'vscode' | 'terminal' | 'explorer';
export async function openIn(kind: 'session' | 'workspace', id: string, target: OpenTarget): Promise<{ ok: true } | { ok: false; error: string }>;
```
- `openIn`: `fetch('/api/' + (kind === 'session' ? 'sessions' : 'workspaces') + '/' + encodeURIComponent(id) + '/open', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Crowsnest-Action': 'open' }, body: JSON.stringify({ target }) })`; 204 → ok; khác → `{ ok:false, error }` lấy từ JSON hoặc `'error'`. Lỗi mạng → `{ ok:false, error:'network' }`.
- `OpenButtons({ kind, id, disabled? })`: ba nút nhỏ (icon SVG + chữ: "VS Code", "Terminal", "Thư mục"), `title` mô tả. Sau khi bấm: trạng thái ngắn (≈2 s) "Đã mở" hoặc thông báo lỗi: `app not found` → "Không tìm thấy VS Code" (với target vscode) / "Không tìm thấy chương trình"; `folder missing` → "Thư mục không còn tồn tại"; `too many requests` → "Thao tác quá nhanh, thử lại sau"; `not supported` → "Chưa hỗ trợ trên hệ điều hành này"; khác → "Không mở được". Vùng trạng thái có `role="status"`/`aria-live="polite"`. Nút bị disable trong lúc đang gửi.
- Đặt: SessionDetail ở thẻ đầu (ẩn khi session không có cwd); Workspaces trên mỗi thẻ repo/worktree (dùng workspace id).
- Style theo design tokens hiện có (`web/src/styles/tokens.css`, `components.css`), hợp cả chế độ sáng/tối, không style inline.
- Kiểm tra: `npm run typecheck`, `npm run build` (budget), xem trực quan bằng `node scripts/screenshot.mjs` nếu chạy được.
