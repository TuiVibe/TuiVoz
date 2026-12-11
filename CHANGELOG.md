# Changelog

Mỗi bản phát hành ghi các thay đổi người dùng thấy được. Chi tiết kỹ thuật (nguyên nhân, file, gotcha) nằm ở `voz-forum-deploy.md` §7.

Cách phát hành: thêm mục `## [x.y.z] - YYYY-MM-DD` ở đầu file, đổi `version` trong `package.json` cho khớp, commit, rồi `git tag vx.y.z && git push origin vx.y.z`. Workflow `release` tạo GitHub Release với nội dung lấy từ mục này.

## [1.4.8] - 2026-12-11

### Tính năng
- Mỗi thông báo trong menu chuông có nút đánh dấu đã đọc / chưa đọc riêng; thông báo chưa đọc được xếp lên trước các thông báo đã đọc, mỗi nhóm vẫn theo thời gian (§7.18).

### Sửa lỗi
- Mở/đóng menu chuông không còn tự đánh dấu tất cả thông báo là đã đọc; bấm vào một thông báo chỉ đánh dấu đúng thông báo đó (§7.18).
- Số đỏ trên chuông giờ đếm đúng số thông báo chưa đọc.

## [1.4.7] - 2026-12-08

### Tính năng
- Bấm phím ← / → để sang trang trước / sau ở mọi trang có thanh phân trang; không ảnh hưởng khi đang gõ hoặc đang xem ảnh (§7.17).

## [1.4.6] - 2026-12-08

### Sửa lỗi
- Sau khi deploy bản mới, app không còn trắng trang hay chạy lẫn code cũ với code mới; bản mới được nạp ở lần chuyển trang kế tiếp, không reload giữa lúc đang soạn bài (§7.16).

### Cải thiện
- Cuộn bằng chuột/trackpad mượt hơn khi trang đang bận tải ảnh (§7.14).
- Header tự ẩn chỉ hiện lại khi kéo lên rõ ràng (~60px), không còn bật ra thụt vào khi đọc (§7.15).

## [1.4.5] - 2026-12-08

### Sửa lỗi
- Bấm nhanh giữa hai trang không còn bị nội dung trang cũ đè lên trang mới (§7.13).

### Dọn dẹp
- Xoá hai file CSS gộp cũ (`assets/app.css`, `assets/css/app.css`) không còn được dùng.
- Thêm CI: kiểm tra cú pháp mọi file JS và nhắc bump cache service worker khi đổi `public/assets/`.
