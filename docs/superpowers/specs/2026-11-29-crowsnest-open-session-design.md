# Crow's Nest: mở session trong VS Code / terminal / Explorer (thiết kế ngắn)

- Ngày: 2026-11-29 · Trạng thái: đã duyệt
- Mục đích: từ dashboard, một cú bấm mở đúng thư mục session đang làm việc. Đây là API đầu tiên khiến máy chạy chương trình, nên bảo mật là ưu tiên số một.

## Mục tiêu / ngoài phạm vi
- Ba nút: VS Code, terminal (Windows Terminal, không có thì PowerShell), Explorer. Có ở đầu trang chi tiết session và trên thẻ workspace.
- Ngoài phạm vi: "tiếp tục session" (`claude --resume`) và mọi thao tác điều khiển agent (phase 2); macOS/Linux (trả 501).

## Các hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| Server chạy exe cố định, đường dẫn tuyệt đối, `cwd` = thư mục, tham số chỉ là `.` | Đường dẫn không bao giờ vào argv, không cần escape | **Chọn** |
| Truyền đường dẫn làm tham số | Phải xử lý `;` của wt, dấu phẩy của explorer | Loại |
| Link `vscode://` từ trình duyệt | Chỉ có VS Code, không có terminal/Explorer | Loại |

## Thiết kế
- API: `POST /api/sessions/<id>/open` và `POST /api/workspaces/<id>/open`, body `{"target":"vscode"|"terminal"|"explorer"}`.
- Thư mục do server tra trong store (session.cwd / workspace.path); trình duyệt không bao giờ gửi đường dẫn. Thư mục phải tuyệt đối, không UNC, đang tồn tại và là thư mục.
- Chống web lạ: bắt buộc `Origin` đúng origin của server, `Sec-Fetch-Site` (nếu có) là `same-origin`, header `X-Crowsnest-Action: open`, `Content-Type: application/json`, body ≤ 1 KB. Không bao giờ gửi CORS.
- Chương trình (Windows): `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe` hoặc `%ProgramFiles%\Microsoft VS Code\Code.exe` với `.`; `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe -d .`, không có thì `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoExit`; `%SystemRoot%\explorer.exe .`. Không shell, detached, không chờ.
- Giới hạn: tối đa 5 lần mở trong 10 giây.
- UI: nút nhỏ có icon; thành công hiện "Đã mở" ngắn; lỗi hiện câu ngắn tiếng Việt.

## Để lại cho builder
- Icon, vị trí chính xác, câu chữ.
