# Crow's Nest: brainstorm notes (2026-11-28)

Ghi chú bàn giao từ buổi brainstorm đầu tiên. Đây chưa phải spec, spec sẽ nằm ở `docs/superpowers/specs/`.

## Ý tưởng

Một portal tập trung để biết mình đang có những agent và background job nào, chạy trên các folder, repo, worktree nào: cái gì đang chạy, chạy ra sao, tới đâu rồi, tốn bao nhiêu token.

## Đã chốt

- **Tên:** Crow's Nest (repo `crowsnest`). Đây là chòi canh trên cột buồm: nhìn được cả đội tàu nhưng không cầm lái.
- **Phase 1: chỉ quan sát.** Phase 2 mới làm điều khiển (gửi tin nhắn, dừng hoặc chạy lại session, mở trong VS Code).
- **Hướng chạy (đề xuất, chưa chốt):** app chạy trên máy (host), mở dashboard trên trình duyệt. Docker để sau, vì container khó thấy được process của host trên Windows.
- **Quy trình:** superpowers, gồm brainstorm, rồi spec, rồi plan, rồi code.

## Nguồn dữ liệu (đã kiểm tra trên máy)

| Thông tin | Nguồn |
|---|---|
| Session đang chạy | `~/.claude/sessions/<pid>.json`: `pid`, `sessionId`, `cwd`, `kind`, `entrypoint`, `name`, `startedAt`, `version` |
| Transcript, token | `~/.claude/projects/<cwd-đã-mã-hóa>/<sessionId>.jsonl`: mỗi message có `usage` (input, output, cache_creation, cache_read, thinking tokens), tool call, subagent |
| Repo, worktree | `git worktree list`, `git status` chạy trên các `cwd` |
| Sự kiện real-time | Claude Code hooks (SessionStart, Stop, PreToolUse, PostToolUse, Notification...), kèm OpenTelemetry export (tùy chọn) |
| Background job | `%TEMP%\claude\<mã-theo-cwd>\<sessionId>\tasks\<taskId>.output` (output và exit code của lệnh chạy nền); `scratchpad\` là file tạm |

**Lưu ý:** tên folder trong `~/.claude/projects` và mã folder trong `%TEMP%\claude` đều phụ thuộc đường dẫn (đổi tên hoặc chuyển folder là chúng đổi theo). Luôn lấy `sessionId` làm khóa và đọc `cwd` từ dữ liệu.

## Kiến trúc mở rộng (đã chốt)

- Phần lõi dùng mô hình dữ liệu chung, không gắn với agent nào: Agent, Session, Job, Workspace, Usage, Event. Mọi trường đều có thể mang giá trị "không rõ".
- Adapter cho từng tool chuyển dữ liệu về mô hình chung. Phase 1 chỉ có Claude Code adapter; Codex, Cursor... thêm sau.
- Thiết kế đúng ranh giới giữa lõi và adapter, nhưng không xây hệ thống plugin khi chưa cần (YAGNI).

## Danh sách tính năng đề xuất cho phase 1 (cần chốt phạm vi)

1. Bảng các agent đang chạy, kèm trạng thái: đang làm / **đang chờ người dùng** (xin quyền, hỏi) / rảnh / đã dừng
2. Bản đồ repo và worktree: branch, có thay đổi chưa commit không, agent nào đang làm trên đó, cảnh báo khi 2 agent cùng sửa một repo
3. Token và chi phí theo ngày, repo, session, kèm burn rate
4. Timeline của từng session: tool call, subagent, background job
5. Thông báo (desktop hoặc Telegram) khi agent xong việc hoặc bị kẹt
6. Về sau: adapter cho Codex, Gemini CLI, Cursor

## Các tool tương tự nên tham khảo

CrewView, Coral, Codeman, Claude-Code-Agent-Monitor (hoangsonww), claude-code-hooks-multi-agent-observability (disler), argus-ai-hub, argus-code.
Điểm khác biệt của Crow's Nest: gom nhiều repo và worktree, theo dõi background job, chạy tốt trên Windows.

## Việc tiếp theo

Tiếp tục brainstorm phase 1: chốt phạm vi tính năng và stack, sau đó viết spec.
