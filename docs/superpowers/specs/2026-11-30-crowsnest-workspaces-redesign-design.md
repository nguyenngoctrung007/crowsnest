# Crow's Nest: thiết kế lại trang Workspaces (thiết kế ngắn)

- Ngày: 2026-11-30 · Trạng thái: đã duyệt
- Mục đích: trang phải trả lời ngay "repo nào đang cần mình để ý?". Hiện có đủ dữ liệu nhưng cảnh báo ở khắp nơi, lặp thông tin, badge đồng dạng, session dạng chip ngang khó đọc.

## Phạm vi
- Chỉ giao diện trang Workspaces (component + CSS, helper thuần nếu cần). Không đổi API/backend. Giữ CSP chặt, design tokens sáng/tối, không thư viện mới, budget 150 KB gzip.

## Hướng đã cân nhắc
| Hướng | Đánh đổi | Kết quả |
|---|---|---|
| Sắp xếp theo mức chú ý + tóm tắt + danh sách session dọc + git một dòng | Trả lời đúng câu hỏi chính, ít nhiễu | **Chọn** |
| Bảng (table) tất cả worktree | Gọn nhưng mất nhóm theo repo, khó trên mobile | Loại |
| Chỉ chỉnh màu/khoảng cách | Rẻ nhưng không sửa được thứ tự và lặp | Loại |

## Thiết kế
1. **Dòng tóm tắt** dưới tiêu đề: `N repo · N worktree · N đang làm · N chờ bạn · ⚠ N thư mục có 2+ session` (chỉ hiện phần >0, phần "chờ bạn"/"⚠" có màu). Bộ lọc segmented **Cần chú ý / Tất cả** (mặc định Tất cả; "Cần chú ý" = repo có session chờ bạn, đang làm, hoặc cảnh báo trùng). Nhớ lựa chọn trong localStorage (try/catch).
2. **Sắp xếp repo** theo mức chú ý: có session chờ bạn → có cảnh báo trùng mức cao → có session đang làm → có session rảnh → không hoạt động; cùng mức thì theo hoạt động gần nhất, rồi theo tên. Worktree trong repo sắp cùng quy tắc, worktree chính đứng đầu khi ngang mức.
3. **Card repo**: tiêu đề = tên repo + host remote nhỏ (chữ phụ, không viên thuốc); góc phải tóm tắt trạng thái (`● 1 chờ bạn · 2 đang làm · 1 rảnh`, chấm màu theo trạng thái). **Viền trái chỉ có màu khi cần**: hổ phách khi có session chờ bạn; cam khi có cảnh báo trùng mức cao; còn lại không viền màu. Bỏ dòng đường dẫn repo ở header và bỏ câu cảnh báo ở header.
4. **Dòng worktree**: tên (worktree chính: tên thư mục; worktree phụ: tên + nhãn nhỏ "worktree"), đường dẫn rút gọn (thay home bằng `~`, cắt giữa nếu dài; đầy đủ trong `title`), **git một dòng bằng chữ + icon**: `⎇ main · ✓ sạch` hoặc `⎇ main · ● N thay đổi · ↑2 ↓1` (dùng dữ liệu hiện có; không có số thay đổi thì chỉ "● có thay đổi"); cuối dòng là 3 nút **chỉ icon** (VS Code, Terminal, Thư mục) với `title`/`aria-label`, dùng lại logic OpenButtons (thêm biến thể `compact`). Trên màn hẹp (< 640px) nút hiện cả chữ, xuống dòng dưới.
5. **Cảnh báo trùng** đặt ngay dưới worktree bị ảnh hưởng, một câu rõ rủi ro: mức cao "⚠ 2 session cùng sửa thư mục này — có thể ghi đè lẫn nhau"; mức thông tin (cùng repo khác worktree) hiện nhẹ hơn, chữ phụ, không viền màu: "Cùng repo với worktree khác đang có session".
6. **Session dạng danh sách dọc**, cột thẳng hàng: trạng thái (chấm + chữ ngắn) · tên (link tới trang session, cắt bằng ellipsis với `title` đầy đủ, chiếm phần còn lại) · model badge · giờ bắt đầu (hoặc "x phút trước"). Session đã dừng vẫn gom trong "▸ N session đã dừng" (details).
7. Mobile: card full width, dòng worktree xuống hàng hợp lý, không tràn ngang.

## Để lại cho builder
- Câu chữ cụ thể, khoảng cách, icon SVG, màu từ tokens hiện có.
