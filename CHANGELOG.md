# Changelog

## 0.1.0 — 2026-12-02

Bản gộp đầu tiên, dựng từ ba plugin free-pi đang có.

- **Nền**: [lizimu0/magpie-freepi](https://github.com/lizimu0/magpie-freepi) 0.1.0 — tách `protocol / login / relay / plugin`, khoá token theo origin + `redirect: "error"`, deep-merge giữ override model của người dùng, bảng context theo model, dedupe turn bằng sha256, `x-session-id` sinh theo token (mỗi account một session riêng).
- **Thêm từ** [baijiu666/magpie-FreePI](https://github.com/baijiu666/magpie-FreePI) 0.1.10:
  - phương thức đăng nhập thứ hai: **dán Bearer token** (chuẩn hoá `Bearer `, validate độ dài, xác minh bằng `/me` trước khi lưu);
  - tài liệu mã lỗi (`ERROR-CODES.md`) theo kỷ luật status → code → message;
  - script kiểm hình dạng gói (`scripts/check.mjs`).
- **Thêm từ** aqiu817/magpie-freepi 0.1.2:
  - cách đọc quota `/me` → cửa sổ “今日额度” (credits, fallback USD) — vốn đã có trong bản nền, giữ nguyên và thêm test cho `resetsAt` rơi về UTC midnight kế tiếp.
- **Version**: mặc định `0.6.28` (= `min`/`latest` của upstream hôm nay), tự nhận `latest` từ `/client-version` (TTL 10 phút) và áp cho cả login lẫn chat; `426 upgrade_required` → refresh version rồi retry một lần. (Bản B pin `0.6.23` sẽ bị 426 vì upstream đã lên `0.6.28`.)
- **Test**: 41 test (34 kế thừa + 4 mới về đăng nhập/merge/quota + 3 mới về session id theo account) và `npm run check` (17 kiểm hình dạng gói).
- **Ghi chú vận hành**: mỗi account một `x-session-id` (sinh từ hash token). Không trộn hai account free-pi trong cùng một routing group — upstream từ chối khi một conversation bị gửi bằng account khác.
