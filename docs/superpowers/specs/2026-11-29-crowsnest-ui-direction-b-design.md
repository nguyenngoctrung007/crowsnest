# Crow's Nest: UI hướng B (sáng, gọn) — thiết kế ngắn

- Ngày: 2026-11-29 · Trạng thái: đã duyệt
- Bối cảnh: người dùng chạy thử phase 1 và đánh giá giao diện "xấu, không chuyên nghiệp". Đã xem 3 mockup (console tối / sáng gọn / Kanban) và chọn **B: sáng, gọn, kiểu Vercel/Stripe**.

## Mục tiêu
- Giao diện nhìn chuyên nghiệp, thoáng, dễ đọc; "đang chờ bạn" là thứ nổi bật nhất.
- Giữ nguyên chức năng và dữ liệu hiện có; chỉ đổi trình bày (+ một bổ sung nhỏ ở API cho biểu đồ hoạt động).

## Ngoài phạm vi / điều cấm
- Không thêm thư viện runtime hay UI (không Tailwind, không chart lib, không font ngoài).
- Không phá CSP chặt: không `style=` inline, không script inline; biểu đồ vẽ bằng thuộc tính SVG.
- Không vượt giới hạn 150 KB gzip cho `dist/web`.
- Không đổi tính năng (điều khiển agent vẫn là phase 2).

## Các hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| Làm lại CSS + component trên Preact hiện có (design tokens) | Không thêm phụ thuộc, giữ CSP, công vừa phải | **Chọn** |
| Thêm Tailwind / thư viện UI | Nhanh đẹp nhưng trái ưu tiên gọn nhẹ, dễ đụng CSP | Loại |
| Viết lại UI từ đầu | Tốn công, không đẹp hơn | Loại |

## Thiết kế
- **Design tokens** (CSS variables, chế độ sáng mặc định + tối theo `prefers-color-scheme`): nền xám rất nhạt, thẻ trắng, viền mảnh, bo góc 10px, bóng nhẹ, khoảng cách theo bậc 4/8/12/16/24, font hệ thống.
- **Màu model**: opus tím, sonnet xanh lá, haiku vàng hổ phách, fable hồng; khác → xám. Nhãn model là badge nhỏ.
- **Màu trạng thái**: chờ bạn = hổ phách (nổi bật), đang làm = xanh dương, rảnh = xám, đã dừng = xám nhạt, lỗi = đỏ.
- **Thanh trên**: logo ⛵ Crow's Nest, tab, chấm "live", tổng token hôm nay góc phải.
- **Tổng quan**:
  1. Banner hổ phách cho mỗi session `waiting_for_user` (tên, lý do, chờ bao lâu, badge model).
  2. Hàng KPI: token hôm nay (+chi phí), cache đọc, job đang chạy, số session rảnh.
  3. Lưới thẻ session **đang làm**: tên + thời điểm bắt đầu, badge model, trạng thái + tốc độ token/giờ, **sparkline 60 phút** (12 cột × 5 phút), số subagent/job đang chạy.
  4. Danh sách gọn: rảnh / vừa dừng; nhóm "Tự động" thu gọn.
  5. Thẻ job nền (đang chạy + lỗi gần đây) và cảnh báo trùng repo.
- **Chi tiết session**: thẻ đầu (tên, trạng thái, model, thời điểm), ô số liệu, timeline sạch hơn, danh sách job/subagent có badge model.
- **Workspaces**: thẻ theo repo, worktree bên trong, session dạng chip, cảnh báo nổi bật.
- **Usage**: ô KPI, biểu đồ trong thẻ, bảng top session có kẻ dòng, nút chuyển Theo repo / Theo model kiểu segmented control.
- **API bổ sung**: `/api/overview` thêm `activity: { [sessionId]: { burnRate: number; buckets: number[] } }` cho session chưa dừng (12 bucket × 5 phút gần nhất, đơn vị headline tokens).

## Để lại cho builder
- Tên class/thứ tự file CSS, chi tiết khoảng cách, hiệu ứng hover nhẹ, chữ hiển thị cụ thể (tiếng Việt, ngắn gọn).
