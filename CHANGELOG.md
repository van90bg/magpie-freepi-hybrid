# Changelog

## 0.2.1 — 2026-12-16

- **Strip promo banner (response-side)**: upstream chèn promo `Using free-pi from another tool?` bọc bằng marker vô hình `U+2063/U+2060` vào completion. Plugin giờ bỏ span đó khỏi `content` và `reasoning_content` của response JSON/SSE, kể cả marker bị cắt qua nhiều delta/chunk; giữ nguyên các dòng SSE không phải JSON và không sửa lịch sử gửi upstream.
- **Option `stripBanner`**: mặc định bật (`stripBanner: false` để tắt), đọc từ `input.magpie.options` hoặc tham số thứ hai như `direct`.
- Test: 45 → 52 (unit cho marker/strip JSON/SSE + tích hợp relay/plugin). `npm run check`: vẫn 19 kiểm.

## 0.2.0 — 2026-12-10

- **Lease bền qua restart**: `x-session-id` giờ lưu theo `${origin}:${tokenHash}` trong
  `${MAGPIE_FREEPI_DIR:-~/.magpie-freepi}/sessions.json` (0600, tối đa 128 mục). Trước đây id sinh
  bằng `randomUUID()` trong RAM nên restart magpie là mất lease, và upstream có thể coi là client
  thứ hai. File chỉ chứa hash token, không chứa token; `401`/`dropSession` xoá mục đó.
- **Fallback catalog 3 → 32 model**, chụp từ `GET /client-version` ngày 2026-12-10, kèm `access`
  và `usage_x` để badge free/倍率 vẫn đúng khi upstream không truy cập được.
- **Option `direct`**: bỏ proxy chain của magpie cho provider này (`proxy: false`), đọc từ
  `input.magpie.options` hoặc tham số thứ hai. Mặc định vẫn đi qua chain.
- **Cửa sổ “曝光”**: đếm số banner impression đã báo trong process này, hiện ở thẻ account dưới
  dạng aside window (không dùng cho routing).
- Test: 41 → 45 (lease bền qua restart, xoá lease khi 401, `direct`, đếm impression).
  `npm run check`: 17 → 19 kiểm.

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
