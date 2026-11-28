# Crow's Nest: Phase 1 design (quan sát)

- Ngày: 2026-11-28
- Trạng thái: chờ duyệt (đã qua builder check, đã chốt các câu hỏi mở)
- Ghi chú brainstorm gốc: [docs/brainstorm-notes.md](../../brainstorm-notes.md)

## 1. Mục đích và lý do

Khi làm việc với AI agent (chủ yếu Claude Code) trên nhiều repo và worktree cùng lúc, người dùng mất khả năng nắm tình hình:
- Có bao nhiêu agent đang chạy, ở đâu?
- Agent nào đang làm, agent nào **đang chờ mình** duyệt quyền hoặc trả lời?
- Background job nào đang chạy, xong hay lỗi?
- Đã tiêu bao nhiêu token, ở repo nào?

Crow's Nest là một portal chạy trên máy, gom tất cả về một chỗ. Tên lấy từ chòi canh trên cột buồm: nhìn cả đội tàu nhưng không cầm lái. Phase 1 chỉ **quan sát**.

Bức tranh lớn rộng hơn phase 1: điều khiển agent, nhiều loại agent, có thể cả nhiều máy. Vì vậy kiến trúc phase 1 phải chừa đường cho những thứ đó mà không phải đập đi làm lại.

## 2. Mục tiêu, ngoài phạm vi, điều cấm

### Mục tiêu (phase 1)
1. **Bảng agent live:** mọi session Claude Code trên máy, kèm trạng thái `working` / `waiting_for_user` / `idle` / `ended`. Session `waiting_for_user` được làm nổi bật.
2. **Bản đồ workspace:** repo, worktree, branch, có thay đổi chưa commit hay không, session nào đang làm trên đó. Cảnh báo khi nhiều session active cùng một repo.
3. **Token và chi phí:** theo ngày, repo, session, model. Có burn rate (token mỗi giờ) của session đang chạy.
4. **Background job và timeline:** danh sách job chạy nền (lệnh, trạng thái, exit code, output). Timeline từng session: lượt chat, tool call, subagent, job.

### Ngoài phạm vi phase 1 (làm sau)
- Điều khiển: gửi tin nhắn, dừng session, chạy lại job (phase 2).
- Thông báo desktop hoặc Telegram.
- Adapter cho Codex, Cursor, Gemini CLI...
- Nhiều máy, đăng nhập, multi-user, cloud.
- Docker (chỉ chừa đường, chưa làm).

### Điều cấm (vi phạm thì coi là thất bại dù vẫn chạy)
- **Làm chậm hoặc làm hỏng Claude Code.** Hook không bao giờ được chặn hay làm lỗi Claude Code khi Crow's Nest tắt hoặc treo.
- **Sửa dữ liệu của agent.** Crow's Nest chỉ đọc `~/.claude` và `%TEMP%\claude`. Ngoại lệ duy nhất là lệnh cài hook do người dùng tự chạy (mục 6.3).
- **Đưa transcript ra khỏi máy.** Server chỉ nghe trên `127.0.0.1`.
- **Đọc hoặc lưu file `~/.claude/sessions/*.key`.** Các file này chứa token nội bộ của Claude Code và phải bị bỏ qua tuyệt đối.
- **Ngốn tài nguyên:** không quét lại toàn bộ dữ liệu theo chu kỳ, chỉ đọc phần mới thay đổi.

## 3. Tiêu chí thành công

- Mở dashboard và trong khoảng 2 giây thấy đủ mọi session đang chạy trên mọi repo, đúng trạng thái.
- Session đang chờ người dùng hiện nổi bật trong khoảng 2 giây kể từ lúc bắt đầu chờ (khi đã cài hook).
- Biết được tổng token hôm nay theo từng repo.
- Thấy mọi background job của session đang chạy, kèm trạng thái và output mới nhất.
- Lần chạy đầu tiên index được toàn bộ lịch sử có sẵn trên máy.

## 4. Ràng buộc

- Nền tảng chính: **Windows 11**. Code xử lý đường dẫn phải chạy được cả trên macOS và Linux (không hard-code `\`).
- Định dạng dữ liệu của Claude Code là **nội bộ, không có tài liệu và có thể đổi giữa các phiên bản** (`version` hiện tại: `2.1.332`). Adapter phải chịu được lỗi: gặp kiểu dữ liệu lạ thì bỏ qua và ghi log, không được crash.
- Tên folder trong `~/.claude/projects` và mã folder trong `%TEMP%\claude` phụ thuộc đường dẫn và có thể đổi (người dùng đã từng đổi tên thủ công). **Khóa chính là `sessionId`**, còn `cwd` đọc từ dữ liệu.
- Claude Code tự xóa transcript cũ (theo `cleanupPeriodDays`). Lịch sử Crow's Nest đã index phải còn giữ lại sau khi file gốc bị xóa.

## 5. Các hướng đã cân nhắc

| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| **A. TypeScript/Node, app web local** (server, SQLite, dashboard React) | Một ngôn ngữ cho tất cả, làm nhanh, hệ sinh thái UI mạnh. Cần Node. | **Đã chọn** |
| B. Go, một file chạy duy nhất, UI nhúng | Nhẹ, không cần cài gì. Phải dùng hai ngôn ngữ, làm UI chậm hơn. | Không chọn |
| C. App desktop (Tauri/Electron) | Thông báo native, có icon khay. Nặng, khó mở rộng ra nhiều máy hoặc Docker. | Không chọn. Có thể bọc A bằng Tauri sau |
| Chỉ chạy Docker | Container khó thấy process của host trên Windows | Loại |
| Python | Đóng gói trên Windows kém | Loại |

Người dùng chọn A. Kèm điều kiện: tách collector và server ngay từ đầu, để sau này chạy được nhiều máy.

## 6. Thiết kế

### 6.1 Kiến trúc

```
                    ┌──────────────────── crowsnest (1 process ở phase 1) ───────────────────┐
 ~/.claude ───────► │  Collector                                    Server                   │
 %TEMP%\claude ───► │  ├─ ClaudeCodeAdapter ──► Event (mô hình ──► ├─ Store (SQLite)        │
 Claude hooks ────► │  │   (watch file, nhận hook)    chung)        ├─ HTTP API              │
   (HTTP POST)      │  └─ GitProbe (git status/worktree)            ├─ SSE (đẩy live)        │
                    │                                               └─ Web UI (React)        │
                    └────────────────────────────────────────────────────────────────────────┘
```

- **Ranh giới quan trọng nhất:** adapter chỉ phát ra dữ liệu theo mô hình chung (mục 6.2). Server và UI không biết gì về Claude.
- Collector và server giao tiếp qua một interface gồm **hai kênh** (in-process ở phase 1, sau này thay được bằng HTTP/WebSocket khi collector chạy trên máy khác):
  - **Kênh đẩy:** collector đẩy sự kiện theo mô hình chung lên server.
  - **Kênh hỏi đáp:** server hỏi collector những thứ chỉ có trên máy đó, như đọc output của job hay chi tiết một sự kiện từ file gốc. Server không bao giờ tự đọc đường dẫn local. `outputRef` và các tham chiếu file gốc là chuỗi do collector tự hiểu, server không đọc nội dung bên trong.
- **Không** xây hệ thống plugin động. Adapter được đăng ký tĩnh trong code.

### 6.2 Mô hình dữ liệu chung

Mọi trường không bắt buộc đều có thể là `null` ("không rõ"). UI phải hiển thị được trường hợp này.

- **Agent:** loại agent (`claude-code`, sau này thêm `codex`...), phiên bản.
- **Session:** `id` (khóa chính, chính là sessionId của Claude), `agentKind`, `mode` (`interactive` / `automated`; `automated` là `claude -p`, Agent SDK và các phiên không tương tác khác), `cwd`, `workspaceId`, `name`, `entrypoint` (vscode/cli...), `pid`, `status`, `statusSource` (`hook` / `inferred`), `startedAt`, `lastActivityAt`, `endedAt`, `model`.
- **Job:** `id`, `sessionId`, `kind` (`background_command`, `subagent`), `command` hoặc `description`, `status` (`running` / `succeeded` / `failed` / `unknown`), `exitCode`, `startedAt`, `endedAt`, `outputRef` (tham chiếu chỉ collector hiểu).
  - **Subagent là Job, không phải Session.** Nó không hiện thành dòng riêng trên bảng live mà nằm lồng trong timeline của session cha.
- **Workspace:** `id`, `repoRoot` (đường dẫn common git dir, dùng để gom các worktree), `remoteUrl`, `path`, `isWorktree`, `branch`, `dirty`, `ahead`, `behind`, `lastCheckedAt`. Một cwd không nằm trong git repo vẫn là một Workspace (`repoRoot = null`).
  - **Ghi nhận ngay lần đầu thấy:** `repoRoot` và `remoteUrl` được lưu ngay lần đầu thấy session, để sau khi worktree bị xóa hay folder bị đổi tên thì lịch sử vẫn gom đúng repo. Không xác định được thì gom theo `cwd`.
- **Usage:** gắn theo từng lượt trả lời (dedup theo message id, vì một message có thể nằm trên nhiều dòng): `sessionId`, `jobId` (khác null nếu là của subagent), `model`, `timestamp`, `inputTokens`, `outputTokens`, `cacheCreationTokens`, `cacheReadTokens`, `thinkingTokens`.
  - `thinkingTokens` là **một phần của** `outputTokens` (lấy từ `output_tokens_details`), chỉ để hiển thị chi tiết, **không cộng thêm** vào tổng.
  - Usage của subagent được tính vào session cha, repo và burn rate **đúng một lần**.
- **Event:** dòng sự kiện cho timeline: `sessionId`, `jobId?`, `timestamp`, `type` (`user_message`, `assistant_message`, `tool_call`, `tool_result`, `job_started`, `job_ended`, `status_changed`...), `toolName?`, `durationMs?`, `snippet?`.
  - `snippet`: **tối đa 150 ký tự** đầu của prompt, câu trả lời hoặc tham số tool, **sau khi đã che secret**. Che các chuỗi trông giống key/token (ví dụ `sk-...`, `ghp_...`, `AKIA...`, JWT), giá trị đứng sau `password=`, `token=`, `secret=`, `Authorization:`, và các chuỗi entropy cao dài.
  - Không lưu toàn văn. Chi tiết đầy đủ đọc qua kênh hỏi đáp của collector, nếu file gốc còn.

### 6.3 Claude Code adapter: nguồn dữ liệu (đã kiểm tra trên máy thật)

| Nguồn | Nội dung | Dùng cho |
|---|---|---|
| `~/.claude/sessions/<pid>.json` | `pid`, `sessionId`, `cwd`, `kind`, `entrypoint`, `name`, `version`, `startedAt`, **`status`** (thấy `busy`, `idle`), `statusUpdatedAt` | Session live và trạng thái cơ bản |
| `~/.claude/projects/<cwd-mã-hóa>/<sessionId>.jsonl` | Mỗi dòng một bản ghi: `user`, `assistant` (có `message.model`, `message.usage`), `tool_use`, `tool_result`, `attachment`, `queue-operation`...; có `isSidechain`, `parentUuid`, `timestamp` | Usage, timeline, model, lịch sử |
| `~/.claude/projects/<...>/<sessionId>/subagents/agent-*.jsonl` | Transcript của subagent | Job kiểu `subagent` và usage của subagent |
| `%TEMP%\claude\<mã>\<sessionId>\tasks\<taskId>.output` | Output của lệnh chạy nền. Khi kết thúc, cuối file có dòng `[exited with code N]` | Job kiểu `background_command` |
| Claude Code hooks (cài tùy chọn) | SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, SubagentStop | Trạng thái chính xác real-time, nhất là `waiting_for_user` |

**Định nghĩa `waiting_for_user` (đã chốt):** chỉ gồm hai trường hợp: agent **xin quyền** (permission prompt) hoặc agent **đặt câu hỏi cho người dùng** (ví dụ tool hỏi lựa chọn). "Đã làm xong, đang chờ lệnh tiếp" là `idle`, **không** phải `waiting_for_user`.

**Cách xác định trạng thái** (ưu tiên từ trên xuống):
1. Có hook: `Notification` loại xin quyền thì ra `waiting_for_user`. `Notification` loại báo rảnh (khoảng 60 giây sau khi xong việc) thì **giữ `idle`**. `PreToolUse` của tool hỏi người dùng cũng ra `waiting_for_user`. `UserPromptSubmit` và `PreToolUse`/`PostToolUse` khác ra `working`. `Stop` ra `idle`. `SessionEnd` ra `ended`. Builder phải kiểm tra payload `Notification` thật để phân biệt hai loại (theo trường loại thông báo, hoặc theo nội dung message nếu không có trường đó).
2. Không có hook: lấy `status` trong file session (`busy` là `working`, `idle` là `idle`). `waiting_for_user` chỉ suy đoán được (ví dụ có `tool_use` mà chưa có `tool_result` quá vài giây trong khi status vẫn busy). Phải đánh dấu là "ước đoán".
3. File session biến mất hoặc `pid` không còn sống thì `ended`.

**Cài hook:** lệnh `crowsnest hooks install` / `uninstall`. Lệnh này sao lưu `~/.claude/settings.json` rồi thêm hook gửi HTTP POST về `127.0.0.1`. Hook phải fire-and-forget với timeout ≤ 1 giây, luôn trả về thành công dù gửi được hay không. Crow's Nest vẫn chạy được khi không có hook, chỉ là trạng thái kém chính xác hơn.

**Đọc file:** theo dõi file thay đổi rồi chỉ đọc phần mới thêm vào (lưu offset cho từng file). Lần chạy đầu thì index lại toàn bộ lịch sử.

### 6.4 GitProbe

- Với mỗi `cwd` khác nhau, chạy `git rev-parse --show-toplevel --git-common-dir`, `git status --porcelain=v2 --branch`, `git worktree list --porcelain`.
- Chạy khi có session mới, khi session có sự kiện (giới hạn tối đa một lần mỗi 10 giây cho mỗi workspace), và định kỳ chậm (khoảng 60 giây) cho workspace có session active.
- **Cảnh báo:** ≥ 2 session active cùng một worktree là mức cao. ≥ 2 session active ở các worktree khác nhau của cùng một repo chỉ là mức thông tin. Session `automated` không tính vào cảnh báo.

### 6.5 Chi phí

- **Con số token chính** (tile Overview, biểu đồ Usage, tổng theo repo, burn rate) = `input + output + cacheCreation`.
- **Cache read hiển thị riêng** (thường lớn gấp 10–100 lần), không gộp vào con số chính.
- **Chi phí** là **"ước tính theo giá API"**, tính đủ cả 4 loại token theo đúng giá từng loại, từ bảng giá cấu hình được theo từng model. Lý do: người dùng có thể đang dùng gói subscription, nên con số tiền chỉ để tham khảo.

### 6.6 Các màn hình

```
┌ Crow's Nest ─────────────────────────────────────────────── ● live ┐
│ [Overview] [Workspaces] [Usage]                                    │
├────────────────────────────────────────────────────────────────────┤
│ ⚠ ĐANG CHỜ BẠN (1)                                                 │
│   studyspace-ce · 2024-3-studyspace · xin quyền Bash · 2 phút      │
│ ● ĐANG LÀM (1)                                                     │
│   crowsnest-da · crowsnest (master) · Opus · 45k tok/h             │
│ ○ RẢNH (3) ...                                                     │
│ ────────────────────────────────────────────────────────────────── │
│ Background job: 2 đang chạy · 1 lỗi gần đây                        │
│ Hôm nay: 1.2M token · ~$4.10 ước tính                              │
└────────────────────────────────────────────────────────────────────┘
```

- **Overview:** session `interactive` nhóm theo trạng thái (chờ bạn ở trên cùng). Session `automated` gom vào nhóm "Tự động", mặc định thu gọn. Kèm job đang chạy hoặc vừa lỗi, và tổng token hôm nay. Trạng thái ước đoán (`statusSource = inferred`) có ký hiệu riêng.
- **Session detail:** thông tin session, timeline (lọc theo loại sự kiện, subagent lồng bên trong), danh sách job (xem output qua kênh hỏi đáp), usage theo thời gian. Bấm vào một sự kiện để xem chi tiết đầy đủ nếu file gốc còn.
- **Workspaces:** cây Repo, Worktree, Session. Hiện branch, dirty, ahead/behind và cảnh báo trùng repo.
- **Usage:** biểu đồ token theo ngày, chia theo repo hoặc model. Bảng top session.
- Cập nhật live, không cần reload. Dùng **Server-Sent Events** thay cho WebSocket: phase 1 chỉ cần đẩy dữ liệu một chiều, và Node có sẵn SSE nên không phải thêm thư viện (giữ app không có dependency runtime). Phase 2 cần gửi lệnh thì dùng HTTP POST thông thường.

### 6.7 Chạy và cấu hình

- `npx crowsnest` (hoặc cài global) sẽ khởi động server và mở trình duyệt. Cổng mặc định do builder chọn, cấu hình được.
- **Tùy chọn tự khởi động khi đăng nhập Windows:** `crowsnest autostart enable` / `disable`. Cơ chế cụ thể (Startup folder, Task Scheduler...) do builder chọn, miễn là không cần quyền admin.
- **Bù dữ liệu khi khởi động:** mỗi lần chạy, đọc lại phần transcript, file session và file task thay đổi trong lúc Crow's Nest tắt. Trạng thái và mốc thời gian trong khoảng đó lấy từ transcript, độ chính xác kém hơn hook.
- Database SQLite nằm trong thư mục dữ liệu của người dùng (ví dụ `%LOCALAPPDATA%\crowsnest`). Đây là dữ liệu dẫn xuất: xóa đi thì index lại được, trừ phần lịch sử của transcript gốc đã bị Claude xóa.
- Cấu hình: đường dẫn `~/.claude` và thư mục temp (có giá trị mặc định), cổng, bảng giá.

## 7. Để lại cho builder

- Cấu trúc repo (đề xuất: pnpm workspace với `packages/core` cho mô hình và interface, `adapter-claude`, `server`, `web`), lựa chọn ORM hoặc query builder, framework HTTP (Hono hoặc Fastify), thư viện theo dõi file, thư viện UI và biểu đồ.
- Định dạng chi tiết của các bản ghi `.jsonl`: phải kiểm tra trên dữ liệu thật và viết test fixture từ đó, đã ẩn nội dung nhạy cảm.
- Cách liên kết `tasks/<taskId>.output` với lệnh gốc (tìm `tool_use` có `run_in_background` trong transcript).
- Thời gian lưu trữ, phân trang, hiệu năng index lần đầu.

## 8. Các quyết định đã chốt

### Người dùng chốt (2026-11-28)
- Phase 1 chỉ quan sát; điều khiển để phase 2.
- Tập trung Claude Code, nhưng kiến trúc lõi và adapter phải chừa đường cho agent khác.
- Phạm vi phase 1 gồm mục tiêu 1 đến 4. Thông báo và adapter khác làm sau.
- Hướng A (TypeScript/Node, app web local), tách collector và server.
- `waiting_for_user` chỉ gồm xin quyền và câu hỏi agent đặt cho người dùng.
- Được lưu snippet ≤ 150 ký tự, có che secret.
- Chạy bằng lệnh, kèm tùy chọn tự khởi động khi đăng nhập, và bù dữ liệu khi khởi động.

### Claude đề xuất, người dùng đã đồng ý
- Chỉ nghe trên `127.0.0.1`, không có đăng nhập ở phase 1.
- Hook là tùy chọn, cài bằng lệnh riêng, có sao lưu settings.
- Định nghĩa token chính là input + output + cache write; cache read hiển thị riêng; chi phí là ước tính theo giá API.
- Subagent là Job; usage của nó đếm một lần vào session cha.
- Session `automated` gom nhóm riêng, thu gọn, không tính vào cảnh báo trùng repo.
- Ghi nhận repo (kèm remote URL) ngay lần đầu thấy session; không xác định được thì gom theo `cwd`.
- Interface collector–server có hai kênh: đẩy sự kiện và hỏi đáp.
- Không bao giờ đọc file `*.key`.
