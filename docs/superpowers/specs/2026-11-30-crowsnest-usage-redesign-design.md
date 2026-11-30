# Crow's Nest: thiết kế lại trang Usage (thiết kế ngắn)

- Ngày: 2026-11-30 · Trạng thái: đã duyệt
- Mục đích: trang Usage giúp hiểu và quyết định ("tốn nhiều hơn hay ít hơn? vào đâu? cache giúp bao nhiêu?"), không chỉ hiện số.

## Phạm vi
- Giao diện trang Usage (component, CSS, helper thuần + test). Không đổi backend: `/api/usage` đã nhận `from`/`to` bất kỳ và `groupBy` day/session/repo/model, `split`. Giữ CSP chặt, tokens sáng/tối, không thư viện mới, budget 150 KB gzip.

## Hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| Một khoảng thời gian chung + KPI có so sánh + tooltip + thẻ phân bổ + bảng có % | Trả lời đúng câu hỏi, chỉ đổi UI | **Chọn** |
| Thêm endpoint tổng hợp mới | Ít request hơn nhưng phải sửa backend | Loại (chưa cần) |

## Thiết kế
1. **Bộ chọn khoảng** segmented 7 / 14 / 30 ngày ở góc phải tiêu đề (mặc định 14), áp dụng cho cả trang; nhớ trong localStorage (try/catch). Mọi tiêu đề card ghi khoảng đang chọn nếu cần.
2. **4 KPI**:
   - **Token**: headline của khoảng; dưới là `▲ 12% so với kỳ trước` / `▼ …` / `— như kỳ trước` (kỳ trước = khoảng cùng độ dài ngay trước đó, gọi thêm một request `groupBy` tổng); khi kỳ trước = 0 thì "chưa có kỳ trước".
   - **Chi phí ước tính** + icon ⓘ có `title`/`aria-describedby`: "Tính theo giá API công khai của Anthropic (data/pricing.json) — chỉ để tham khảo, không phải hoá đơn; gói thuê bao không tính theo số này." Dưới là so sánh kỳ trước như Token.
   - **Cache tiết kiệm**: ước tính tiền tiết kiệm = cacheRead × (giá input − giá cacheRead) theo model. Không có giá model trên client → dùng tổng do API trả: nếu API chỉ có `costUsd` tổng thì tính xấp xỉ từ tỉ lệ giá trung bình là không đúng; thay vào đó hiện **tỉ lệ đọc từ cache** = cacheRead / (input + cacheWrite + cacheRead) dạng % làm giá trị chính, và dòng phụ "cache đọc 7,6M token". (Không bịa số tiền.)
   - **Hôm nay**: token + chi phí từ 00:00 giờ địa phương.
3. **Biểu đồ theo ngày** (khoảng đã chọn): chú thích đặt **trên** biểu đồ, mỗi mục có tổng của nhóm trong khoảng; **tooltip** khi hover/focus/chạm cột: ngày, tổng, từng nhóm (giảm dần); cột focus được bằng bàn phím (tabindex, aria-label tóm tắt). Trục y 4–5 mốc tròn. Vẫn có segmented Theo repo / Theo model.
4. **Thẻ Phân bổ** (2 cột trên desktop, xếp chồng trên mobile): "Theo repo" và "Theo model", mỗi dòng: nhãn · thanh ngang tỉ lệ · % · chi phí (hoặc token nếu không có giá). Tối đa 6 dòng + "Khác".
5. **Top session** (khoảng đã chọn, 10 dòng): cột Session = tiêu đề session (fallback như hiện tại) với dòng phụ "repo · ngày"; Model; Token; **% tổng** kèm thanh nhỏ; Chi phí. Bỏ cột Cache đọc. Mobile: mỗi dòng thành thẻ gọn, không xuống dòng xấu.
6. Trạng thái tải/lỗi/rỗng rõ ràng như các trang khác.

## Để lại cho builder
- Câu chữ, khoảng cách, màu từ tokens, cách vẽ tooltip (không `style=` inline: dùng thuộc tính SVG hoặc class + vị trí qua thuộc tính SVG/foreignObject-free).
