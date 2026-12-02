# Mã lỗi — magpie-freepi-hybrid

Một lỗi phải nói đủ ba thứ: **status** (host quyết định đổi account / đổi model / backoff), **code ổn định** (máy đọc), **message** (người đọc, giữ nguyên văn upstream).

## Status → hành vi của magpie

| Status | Nghĩa | Hành vi |
|---|---|---|
| 400 | body hỏng | không retry, trả lỗi cho user |
| 401 | token chết | đánh dấu account (`x-magpie-sign-in: expired`), xoá session + cache usage |
| 403 | model không dùng được cho account này | chỉ model đó bị loại, `model_requires_credits`/`premium_allowance`/`reward_required` → **429** để magpie đổi account |
| 409 | session kẹt | `POST /session/reset` rồi retry **1 lần** |
| 426 | client version dưới `min` | refresh `/client-version`, đổi version rồi retry **1 lần**; vẫn lỗi → 503 |
| 429 `concurrent` | account đang có 1 request | retry 1 lần nếu `Retry-After ≤ 2 s`, lâu hơn → trả 429 cho magpie |
| 429 khác | rate limit / hết lane | trả nguyên 429 + `Retry-After` để magpie đổi account |
| 402 | hết allowance ngày | → **429** + `retry_after` (đọc `retry_after_seconds`/`clears_at`/`refill_at`) |
| 499 | client tự huỷ | không retry |
| 502 / 503 / 504 | lỗi tạm / mạng | 503 `upstream_unavailable`, `504 upstream_timeout` |

## Bộ code (giữ nguyên, không đổi tên)

`sign_in_required` · `session_expired` · `invalid_request` · `rate_limited` · `upstream_unavailable` · `upstream_timeout` · `client_canceled` · `upstream_error` · `internal_error` · `not_implemented`

## Ghi chú về upstream (đo trên `free-pi-cli 0.6.28`)

- Danh sách mã phía server: `daily_cap`, `hourly_ceiling`, `rolling_cap`, `global_cap`, `queue_wait`, `concurrent`, `concurrent_session`, `account_ceiling`, `model_at_capacity`, `model_requires_credits`, `premium_allowance`, `reward_required`, `context_ceiling`, `context_too_long`, `context_too_long_for_fallback`, `upgrade_required`, `consent_required`, `region_unavailable`, `ip_blocked`, `first_prompt_too_long`, `guest_allowance`.
- **Một conversation thuộc một account**: free-pi từ chối khi cùng một conversation được gửi bằng account khác ("This conversation belongs to another free-pi account…"). Plugin không thể sửa việc này; nó chỉ bảo đảm **mỗi account một `x-session-id` riêng** (sinh theo hash token) và không tự đổi account trong cùng một cuộc.
- `x-session-id` khác nhau cho từng token là điều kiện cần để hai account chạy song song mà không dẫm lên nhau; việc chọn account theo *vai* (mỗi agent/role một account) là việc của magpie, không phải của plugin.
