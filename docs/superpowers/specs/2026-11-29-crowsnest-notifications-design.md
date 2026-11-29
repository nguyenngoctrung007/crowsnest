# Crow's Nest: thông báo desktop Windows (thiết kế ngắn)

- Ngày: 2026-11-29 · Trạng thái: đã duyệt
- Mục đích: người dùng không phải canh dashboard; Windows báo khi một session cần họ hoặc một job nền lỗi.

## Mục tiêu / ngoài phạm vi
- Báo khi session **chuyển sang** `waiting_for_user`, và khi job **chuyển sang** `failed`.
- Không báo session xong việc, không báo trạng thái đã có lúc khởi động. Không Telegram/ntfy, không macOS/Linux (tự bỏ qua).
- Không thêm phụ thuộc runtime.

## Các hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| `powershell.exe` + WinRT `ToastNotificationManager`, dữ liệu qua stdin | Không phụ thuộc, có sẵn trên Windows 10/11, ~300 ms/lần | **Chọn** |
| node-notifier / snoretoast | Thêm phụ thuộc và binary | Loại |
| Notification API trong trình duyệt | Chỉ chạy khi tab mở | Loại |

## Thiết kế
- `src/notify/notifier.ts` (thuần, có test): nghe các bản ghi đã đổi từ `store.apply`, nhớ trạng thái trước theo id, chỉ phát khi chuyển trạng thái; bỏ qua mọi thứ trước `arm()` (backfill lúc khởi động) nhưng vẫn ghi nhận trạng thái; gom các sự kiện trong cửa sổ 3 s thành một thông báo; giới hạn tối đa 6 thông báo / phút; mỗi lần chờ chỉ báo một lần (chờ → khác → chờ lại thì báo lại).
- `src/notify/windows-toast.ts`: gửi toast qua `powershell.exe -NoProfile -NonInteractive -EncodedCommand <script cố định>`; nội dung truyền bằng stdin dạng JSON, script tự XML-escape; không bao giờ ghép dữ liệu vào câu lệnh. Bấm toast mở `http://127.0.0.1:<port>/#/session/<id>` (kiểm tra URL phải bắt đầu bằng `http://127.0.0.1:`). Lỗi gửi bị nuốt, có timeout 10 s.
- Nội dung: tiêu đề "Đang chờ bạn · <tên>" (hoặc "N session đang chờ bạn"), dòng hai là lý do chờ / mô tả job (đã qua `snippet()` 120 ký tự) và model.
- CLI: mặc định bật trên Windows; `--no-notify` để tắt.

## Để lại cho builder
- AppId của toast, bố cục XML, câu chữ cụ thể.
