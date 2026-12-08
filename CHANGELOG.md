# Changelog

Mỗi bản phát hành ghi các thay đổi người dùng thấy được. Chi tiết kỹ thuật (nguyên nhân, file, gotcha) nằm ở `voz-forum-deploy.md` §7.

Cách phát hành: thêm mục `## [x.y.z] - YYYY-MM-DD` ở đầu file, đổi `version` trong `package.json` cho khớp, commit, rồi `git tag vx.y.z && git push origin vx.y.z`. Workflow `release` tạo GitHub Release với nội dung lấy từ mục này.

## [1.4.5] - 2026-12-08

### Sửa lỗi
- Bấm nhanh giữa hai trang không còn bị nội dung trang cũ đè lên trang mới (§7.13).

### Dọn dẹp
- Xoá hai file CSS gộp cũ (`assets/app.css`, `assets/css/app.css`) không còn được dùng.
- Thêm CI: kiểm tra cú pháp mọi file JS và nhắc bump cache service worker khi đổi `public/assets/`.
