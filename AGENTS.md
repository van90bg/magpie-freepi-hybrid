# AGENTS.md — magpie-freepi-hybrid

Plugin provider cho magpie, bọc free-pi (`api.freepi.ai`). Dựng từ ba plugin (xem `CHANGELOG.md`).

## Lệnh

```sh
npm test           # node --test (52 test)
npm run check      # kiểm hình dạng gói: một entry, quyền boolean, không đường dẫn máy
```

## Sáu điều không được làm hỏng

1. **`x-session-id` phải khác nhau theo account.** Nó sinh từ `tokenHash(token)` trong `lib/relay.mjs`. Nếu hai account dùng chung session id, free-pi coi là cùng một client và có thể từ chối conversation ("belongs to another free-pi account"). Id được lưu bền ở `lib/session-store.mjs` (`${MAGPIE_FREEPI_DIR:-~/.magpie-freepi}/sessions.json`, 0600, chỉ chứa hash token) để restart không sinh lease mới; `dropSession` xoá mục đó.
2. **`maxConcurrency: 1`.** Server free-pi chỉ cho 1 request đồng thời mỗi account. Muốn song song thì dùng nhiều account ở nhiều group khác nhau — **không** trộn hai account free-pi trong cùng một group, vì magpie failover sẽ đổi account giữa conversation và upstream sẽ từ chối.
3. **Phân loại lỗi không được trộn**: `401` → `session_expired` + `x-magpie-sign-in: expired`; `409`/`concurrent_session` → `/session/reset` rồi retry một lần; `402`/`model_requires_credits`/`premium_allowance`/`reward_required` → **429** để magpie đổi account; `429 concurrent` chỉ retry khi `Retry-After ≤ 2 s`; `426` → refresh version rồi retry một lần.
4. **Response 200 không được đọc cạn body.** `lib/relay.mjs` không drain body thành công: SSE phải bọc qua `bannerFilteredSse` (pass-through transform), JSON chỉ đọc để strip banner rồi trả `Response` mới; response lỗi giữ nguyên để lấy `code`. Không được đọc toàn bộ SSE thành chuỗi.
5. **Token chỉ đi tới đúng origin + prefix `baseUrl`**, mọi request `redirect: "error"`. Đổi `baseUrl` (option hoặc `FREEPI_BASE_URL`) phải giữ nguyên hai ràng buộc này.
6. **Version không được pin cứng dưới `min` của upstream.** `CLIENT_VERSION` là mặc định, nhưng mọi request phải dùng `latest` đọc từ `/client-version`; hôm nay upstream đòi `0.6.28`.

## Cấu trúc

| File | Việc |
|---|---|
| `index.mjs` | export default plugin |
| `lib/plugin.mjs` | lắp hook: `config`, `auth` (2 phương thức), `provider.models` |
| `lib/protocol.mjs` | hằng số, catalog, context, quota, mã lỗi, tiện ích an toàn |
| `lib/login.mjs` | browser connect flow, dán token, `/me`, cache usage |
| `lib/relay.mjs` | chuyển tiếp chat, quảng cáo, retry, `/session/reset`, gọi strip banner |
| `lib/banner.mjs` | strip promo banner khỏi JSON/SSE (marker U+2063/U+2060) |
| `lib/session-store.mjs` | lưu bền `x-session-id` theo `${origin}:${tokenHash}` |

## Không có trong bản này

- `refresh` hook: upstream không có endpoint gia hạn, token là JWT ~90 ngày.
- `probe` gọi thật: mọi probe đều tiêu quota, chỉ chạy khi được phép.
- Chạy song song nhiều account free-pi trong **cùng một group**: upstream từ chối ("belongs to another free-pi account"). Nếu cần hai account, tách theo vai ở hai group khác nhau.
