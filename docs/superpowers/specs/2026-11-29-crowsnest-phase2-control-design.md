# Crow's Nest phase 2: điều khiển (thiết kế)

- Ngày: 2026-11-29 · Trạng thái: đã duyệt (người dùng giao toàn quyền quyết định)
- Mục đích: khi rời máy, người dùng vẫn xử lý được việc agent cần mình — cấp quyền, trả lời câu hỏi, giao việc tiếp — từ dashboard; và dừng / tiếp tục session bằng một cú bấm.

## Mục tiêu
1. **Chế độ vắng mặt** (bật/tắt trên dashboard, mặc định tắt, tự tắt sau N giờ, tắt khi server khởi động lại). Chỉ khi bật, Crow's Nest mới giữ các yêu cầu của Claude Code để người dùng xử lý từ xa:
   - **Cấp quyền** (hook `PermissionRequest`): Cho phép một lần / Từ chối (kèm lời nhắn) / Để terminal xử lý.
   - **Câu hỏi** (hook `PreToolUse` matcher `AskUserQuestion`): chọn một phương án hoặc gõ câu trả lời; Claude nhận câu trả lời qua lý do từ chối tool.
   - **Hết lượt** (hook `Stop`): gõ tin nhắn để Claude làm tiếp, hoặc "Xong".
2. **Dừng session** đang chạy (kết thúc process của session, có xác nhận).
3. **Tiếp tục session** đã dừng trong terminal (`claude --resume <id>` tại thư mục session).

## Ngoài phạm vi
- Gõ vào session đang chạy khi không ở chế độ vắng mặt (Claude Code không hỗ trợ an toàn).
- "Luôn cho phép" / sửa quy tắc quyền (chỉ cho phép từng lần).
- macOS/Linux cho dừng/tiếp tục (trả 501). Điều khiển qua mạng (chỉ 127.0.0.1).

## Các hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| Hook điều khiển riêng (long-poll tới server), chỉ giữ khi bật vắng mặt | Dùng cơ chế chính thức của Claude Code, an toàn khi server tắt (hook thoát ngay, Claude chạy như thường) | **Chọn** |
| `claude -p --resume <id> "msg"` cho session đang mở | Hai bên cùng ghi một transcript, có thể mất tin nhắn | Loại |
| Gõ phím vào cửa sổ terminal | Không ổn định, nguy hiểm | Loại |
| Gộp vào hook quan sát hiện có | Hook quan sát phải luôn < 1 s; trộn hai vai trò làm yếu bảo đảm đó | Loại |

## Thiết kế
- **Hook điều khiển là opt-in**: `crowsnest hooks install --control` thêm các mục riêng (command trỏ tới `control-client`), timeout 600 s, cho `PermissionRequest` (matcher ""), `PreToolUse` (matcher `AskUserQuestion`), `Stop` (matcher ""). `hooks uninstall` gỡ cả hai loại. Hook quan sát giữ nguyên.
- **control-client**: đọc stdin, POST tới `/api/hooks/claude-code/control` (token như hook quan sát). Server trả 204 ngay khi không bật vắng mặt; ngược lại giữ kết nối tới khi có quyết định (tối đa 540 s) rồi trả `{ "output": <JSON cho Claude Code> }` hoặc 204. Client in `output` ra stdout rồi thoát 0; mọi lỗi → thoát 0 im lặng (Claude Code xử lý như bình thường).
- **ControlHub** (trong bộ nhớ, không lưu DB): trạng thái vắng mặt và danh sách yêu cầu đang chờ. Tắt vắng mặt / server tắt / hook ngắt kết nối → yêu cầu được giải phóng không quyết định. Nội dung đầy đủ của tool (để người dùng thấy chính xác cái mình duyệt) chỉ nằm trong bộ nhớ, không ghi log/DB.
- **Đầu ra cho Claude Code**:
  - Cho phép: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`
  - Từ chối: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"<lời nhắn hoặc mặc định>"}}}`
  - Trả lời câu hỏi: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"The user answered in Crow's Nest instead of the terminal. Their answer: <text>"}}`
  - Tin nhắn tiếp: `{"decision":"block","reason":"<text>"}`
- **Dừng**: chỉ session chưa `ended`, có `pid`; xác minh `~/.claude/sessions/<pid>.json` vẫn ghi đúng session id và process còn sống, rồi `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F`.
- **Tiếp tục**: chỉ session `ended`, id khớp UUID, thư mục hợp lệ như tính năng mở; Windows Terminal `wt.exe -d . cmd.exe /k claude --resume <id>`, không có thì `cmd.exe /k claude --resume <id>` trong cửa sổ mới; `cwd` = thư mục session.
- **Bảo vệ API**: giống API mở (Origin đúng, Sec-Fetch-Site same-origin nếu có, header `X-Crowsnest-Action: control`, JSON nhỏ), thêm giới hạn tần suất. Tin nhắn ≤ 4000 ký tự.
- **UI**: công tắc "Vắng mặt" trên thanh trên (hiện giờ tự tắt); khối "Cần bạn xử lý" nổi bật ở Tổng quan và trang session với nút tương ứng; nút Dừng (xác nhận) / Tiếp tục ở trang session. Toast cho mỗi yêu cầu mới khi vắng mặt.

## Để lại cho builder
- Câu chữ, bố cục cụ thể, thời lượng mặc định của vắng mặt (đề xuất 8 giờ, chọn 1–24).
