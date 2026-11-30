# Crow's Nest: thiết kế lại trang Tổng quan (thiết kế ngắn)

- Ngày: 2026-11-30 · Trạng thái: đã duyệt
- Mục đích: trả lời ngay "agent nào đang làm gì, cái gì cần mình". Hiện thẻ "Đang làm" thiếu hoạt động và repo, khối "Trùng thư mục" chiếm chỗ, session đã dừng nằm hai nơi, KPI chưa đúng thứ cần xem.

## Phạm vi
- Giao diện trang Tổng quan + một thay đổi nhỏ ở backend: `/api/overview` thêm sự kiện gần nhất cho session chưa dừng. Giữ CSP chặt, tokens sáng/tối, không thư viện mới, budget 150 KB gzip. Không đổi trang khác ngoài việc dùng lại component.

## Hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| Thêm `lastEvent` vào overview + sắp xếp lại bố cục | Trả lời "đang làm gì" với chi phí rất nhỏ (dữ liệu đã có trong DB) | **Chọn** |
| Client gọi `/api/sessions/:id/events` cho từng thẻ | Không đổi backend nhưng N request, không cập nhật live gọn | Loại |

## Thiết kế
### Backend
- `/api/overview` thêm `lastEvent: { [sessionId]: { type, toolName, snippet, timestamp } }` cho mỗi session chưa `ended`: sự kiện timeline mới nhất thuộc loại `tool_call` hoặc `assistant_message` (ưu tiên sự kiện mới nhất bất kể loại trong hai loại đó). `snippet` là snippet đã lưu (đã redact, ≤150 ký tự). Truy vấn hiệu quả (một query có index/giới hạn, không quét toàn bảng cho mỗi session). Có test.
- Cập nhật live: khi SSE đẩy bản ghi `event` mới của session đang chạy, client cập nhật `lastEvent` của session đó (không cần gọi lại API).

### Giao diện (thứ tự từ trên xuống)
1. Khối "Cần bạn xử lý" (giữ nguyên).
2. Banner "Đang chờ bạn" — **ẩn cho session đã có pending trong "Cần bạn xử lý"**; banner thêm tên repo.
3. **4 KPI**:
   - **Trạng thái**: `N chờ · N đang làm · N rảnh` với chấm màu theo trạng thái (phần 0 làm mờ).
   - **Token hôm nay**: token + `~$x`; dòng phụ so với hôm qua (▲/▼ %) nếu có dữ liệu hôm qua (gọi `/api/usage` khoảng hôm qua, như trang Usage), không có thì "chưa có hôm qua".
   - **Job nền**: số đang chạy; dòng phụ "N lỗi trong 1 giờ qua" (màu lỗi khi > 0).
   - **Cảnh báo**: `⚠ N thư mục có 2+ session` + link "Xem Workspaces →"; khi 0 thì "Không có cảnh báo" (mờ).
   Bỏ KPI cache đọc.
4. **Đang làm N**: lưới thẻ. Mỗi thẻ: tiêu đề + model badge; dòng phụ `repo · bắt đầu HH:mm · x phút trước`; **dòng hoạt động** `▸ <Tool> <snippet>` (mono cho Bash/đường dẫn, ellipsis, `title` đầy đủ; assistant_message hiện "Claude: <snippet>"; chưa có thì "Chưa có hoạt động"); sparkline + `Nk token/giờ`; chân thẻ `1 subagent · 1 lệnh nền`. Cả thẻ là link tới trang session.
5. **Bỏ khối "Trùng thư mục"** lớn (đã có ở KPI Cảnh báo + trang Workspaces).
6. **Rảnh N**: một danh sách thẳng cột: trạng thái · tên (link) · repo · thời gian ("x phút trước") · model; luôn có cột repo (mờ khi trùng tên).
7. **Đã dừng (24 giờ) N** — `<details>` thu gọn mặc định, gộp mọi session `ended` trong 24 giờ (thay cho phần "Đã dừng" trong danh sách rảnh và khối "Gần đây").
8. **Tự động N** — `<details>` như hiện tại.
9. **Job nền** như hiện tại, dòng lỗi nổi bật hơn (nền lỗi nhạt), link session rút gọn kèm repo.
10. Mobile: danh sách thành thẻ gọn một–hai dòng có cấu trúc, không tràn ngang.

## Để lại cho builder
- Câu chữ, khoảng cách, màu từ tokens, icon tool.
