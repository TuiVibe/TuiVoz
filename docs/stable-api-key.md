# Stable API key cho Muse / AI agent — cách hoạt động & cấu hình Vercel

Tài liệu này dành cho AI agent (Muse hoặc agent khác) và dev làm việc với TuiVoz:
giải thích cơ chế **API key ổn định** (`tvk_…`), vì sao nó tồn tại, cấu hình
trên Vercel thế nào, và các quy tắc không được phá khi sửa code liên quan.
Lịch sử thay đổi xem `voz-forum-deploy.md` §7.23 (MCP) và §7.26 (stable key).

## 1. Vấn đề gốc: session token stateless bị rotate

- Session đăng nhập voz của TuiVoz là **stateless**: token Bearer là
  Base64URL của session object (chứa access token + refresh token của voz),
  xem `sessionToken`/`decodeSession` trong `api/handler.js`.
- Khi access token hết hạn (vài giờ), API v1 tự refresh
  (`api/_v1.js: callXf`, refresh khi upstream trả 401) và **rotate** session:
  token mới được trả qua header `X-Voz-Session` và `data.token`.
  Client bình thường (web/app) phải lưu token mới nhất — xem `API.md`.
- Client kiểu Muse thì **không lưu được token mới**: credential nằm tĩnh
  trong Secure Vault, và lớp MCP (`api/_mcp.js`) chỉ trả JSON payload,
  không forward header `X-Voz-Session`. Kết quả: sau lần refresh đầu tiên,
  token Muse giữ trở thành cũ → `unauthorized` sau vài giờ.
- Copy token mới chỉ chữa cháy vài giờ. Đó là lý do có stable key.

## 2. Giải pháp: key ổn định + session lưu phía server

```
Muse ──Bearer tvk_…──▶ api/handler.js (wrapper)
                          │ resolveStableKey(): hash key → đọc record trong kho
                          │ → giải mã session mới nhất
                          ▼
                        handleRequest() với Authorization: Bearer <sessionToken>
                          │ (kèm header nội bộ x-tuivoz-key-hash)
                          ▼
                        api/_v1.js / api/_mcp.js xử lý như cũ
                          │ session rotate → X-Voz-Session trong response
                          ▼
                        wrapper persist session mới vào kho, strip header
                        trước khi trả cho Muse
```

Nguyên tắc:

- **Key không đổi theo thời gian.** Muse dán key một lần vào Secure Vault.
- **Session sống phía server** và được cập nhật mỗi lần refresh, nên vòng
  rotate không còn giết credential của client nữa.
- **Tương thích ngược:** token stateless cũ (không có tiền tố `tvk_`) vẫn đi
  đúng đường cũ, response/header không đổi. User API v1 hiện tại không bị
  ảnh hưởng (trừ `GET /api/v1/auth/token`, xem mục 5).
- **API v1 dùng thẳng stable key được:** khi kho đã cấu hình, mọi endpoint
  `/api/v1/*` nhận `Authorization: Bearer tvk_…` (hoặc `X-Voz-Session: tvk_…`)
  như MCP, vì wrapper resolve key trước routing. Response không có
  `X-Voz-Session`/`data.token`, client v1 không phải tự lưu token rotate nữa.
  Chưa cấu hình kho thì v1 chạy y hệt cũ (token stateless + rotate header).
- **Fallback an toàn:** thiếu env kho/secret thì tính năng tự tắt,
  `/connect-muse` hiển thị token tạm như trước PR #19.

## 3. Code nằm ở đâu

| File | Vai trò |
|---|---|
| `api/_keys.js` | Toàn bộ logic key: tạo/resolve/persist/revoke, mã hoá, 2 backend kho (KV REST, Vercel Blob). |
| `api/handler.js` | Wrapper ngoài cùng: nhận diện `tvk_…`, resolve thành session trước routing, persist session rotate sau response, strip `X-Voz-Session` cho key ổn định, strip header nội bộ `x-tuivoz-key-hash` do client tự gắn. |
| `api/_v1.js` | `finish`/`fail` persist session khi có `x-tuivoz-key-hash`; không trả `data.token` cho key ổn định; 3 endpoint quản lý key (mục 5). |
| `api/_mcp.js` | Forward `authorization`, `x-voz-session`, `x-tuivoz-key-hash` vào `handleV1` nội bộ; trang `/connect-muse` (nút tạo/thu hồi key). |
| `api/_openapi.js`, `API.md` | Tài liệu public của endpoint key. |

Chi tiết record trong kho:

- Key: `tvk_` + 32 byte ngẫu nhiên (Base64URL). Chỉ lưu **SHA-256 hash**
  của key, không lưu key gốc. Key chỉ hiện **một lần** lúc tạo.
- Record id: `tuivoz:key:<sha256hex>`; index theo user:
  `tuivoz:user:<user_id>` → hash hiện hành (để thay/thu hồi key cũ).
- Session được mã hoá **AES-GCM**, khoá suy ra từ `TUIVOZ_KEY_SECRET`
  (SHA-256 của secret). Kho không chứa plaintext token/key.
- Mỗi user có **một** key hiện hành: tạo key mới = thu hồi key cũ ngay.
- Thu hồi: nút trên `/connect-muse` hoặc `POST /api/v1/auth/key/revoke`.
  Đăng xuất TuiVoz vẫn revoke refresh token phía voz như cũ.

## 4. Cấu hình trên Vercel

Cần 2 thứ: **kho lưu trữ** + **secret mã hoá**. Thiếu một trong hai →
`keyStoreConfigured()` trả `false` → fallback token tạm.

### 4.1. Kho lưu trữ (chọn một backend)

Backend được chọn tự động trong `api/_keys.js`: ưu tiên KV REST (Upstash)
nếu có env, không thì Vercel Blob.

**Cách khuyến nghị + đang dùng ở production (từ 21/12/2026): Upstash Redis**

Lý do: Vercel Blob gói Hobby chỉ có 2.000 advanced operations/tháng
(put/list); vượt quota store bị suspend 30 ngày, mọi put/get trả 403 và
key chết theo (đã xảy ra thật 21/12/2026, §7.31–§7.32). Upstash Redis
gói free có hạn mức lệnh rộng hơn nhiều cho nhu cầu 1 key, và code đã
ưu tiên KV nên không cần sửa code.

1. Vercel Dashboard → project `tuivoz` → **Storage** → **Create Database**
   → **Upstash Redis** (Marketplace integration) → chọn gói **Free**,
   region gần người dùng (vd Singapore), đặt tên tuỳ ý.
2. **Connect** database vào project `tuivoz`, chọn cả
   Production/Preview/Development. Vercel tự set env
   `KV_REST_API_URL` + `KV_REST_API_TOKEN` (một số bản cài đặt dùng tên
   `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` — code nhận cả hai).
3. **Redeploy production** để deployment nhận env mới (env chỉ áp dụng
   cho deployment tạo sau khi set). Đẩy một commit bất kỳ lên `main`
   hoặc bấm Redeploy trên dashboard.
4. Vào `/connect-muse` bấm **Tạo API key mới**, copy key `tvk_…` dán vào
   Secure Vault của Muse. Key cũ trong Blob không migrate — tạo mới là xong.
5. Code gọi Upstash REST trực tiếp bằng `fetch` (zero npm dep):
   `POST {KV_REST_API_URL}/get|set|del/<record-id>`, header
   `Authorization: Bearer <KV_REST_API_TOKEN>`. Không cài `@upstash/redis`.
   Record id: `tuivoz:key:<sha256hex>` và `tuivoz:user:<user_id>`.

**Cách thay thế: Vercel Blob private** (chỉ nên dùng khi đã có gói Pro
hoặc lưu lượng rất thấp)

1. Vercel Dashboard → project `tuivoz` → **Storage** → **Create Database**
   → **Blob** → đặt tên (trước đây dùng `tuivoz-keys`, region `sin1`),
   chọn **Private**.
2. Connect store vào project `tuivoz` (Production/Preview/Development).
   Vercel tự tạo env `BLOB_READ_WRITE_TOKEN`.
3. Code gọi Blob REST API trực tiếp bằng `fetch` (zero npm dep):
   pathname `tuivoz-keys/<record-id>.json`, header `x-api-version: 10`.
   Không cài `@vercel/blob`.
4. ⚠️ Chỉ dùng Blob khi **không** có env KV, vì code ưu tiên KV. Muốn quay
   lại Blob phải gỡ env `KV_REST_API_*`/`UPSTASH_REDIS_REST_*` rồi redeploy.

### 4.2. Secret mã hoá

- Env `TUIVOZ_KEY_SECRET`: chuỗi ngẫu nhiên dài (≥ 32 ký tự), set dạng
  **Sensitive** cho Production/Preview/Development.
- ⚠️ **Đổi secret = mọi record cũ không giải mã được** → mọi key hiện hành
  chết, user phải tạo key mới. Chỉ đổi khi nghi lộ secret, và báo user trước.
- Không commit secret vào repo, không in ra log, không dán vào chat/PR.

### 4.3. Sau khi cấu hình

- Redeploy production (env mới chỉ áp dụng cho deployment mới).
- Kiểm chứng: mở `https://tuivoz.vercel.app/connect-muse` khi đang đăng
  nhập TuiVoz → trang phải hiện nút tạo API key ổn định (không phải token
  tạm). Bấm tạo → copy key `tvk_…` → dán vào Secure Vault của Muse.
- Test nhanh: gọi MCP `tools/list` (guest) và `get_me` (có key) qua
  connector; key sai/thu hồi phải trả 401 `unauthorized`.

## 5. Endpoint quản lý key (chỉ web cookie)

Cả ba endpoint chỉ nhận **cookie đăng nhập web** + header
`X-TuiVoz-Token-Page: 1`, **từ chối Bearer** (key/token lộ không tự mint
được key mới). Header tuỳ biến này cũng ép CORS preflight cho cross-site.

| Endpoint | Hành vi |
|---|---|
| `GET /api/v1/auth/token` | Trả trạng thái: `{token: null, stable: true, has_key, me, accounts}` khi kho đã cấu hình. **Không tự tạo key khi load trang** (tạo ngầm sẽ rotate key Muse đang giữ). Khi chưa cấu hình kho: trả token tạm như cũ (`stable: false`). |
| `POST /api/v1/auth/key` | Tạo/thay key, trả `{token: "tvk_…", stable: true, has_key: true, me}` — key chỉ hiện lần này. Chưa cấu hình kho → 501 `key_store_unconfigured`. |
| `POST /api/v1/auth/key/revoke` | Thu hồi key hiện hành, trả `{revoked, stable, has_key: false, me}`. |

Lưu ý tương thích: trước PR #19, `GET /api/v1/auth/token` trả session token
thật. Client nào ngoài trang `/connect-muse` dựa vào hành vi cũ sẽ vỡ khi
kho đã cấu hình — đây là thay đổi có chủ đích, đã ghi trong `API.md`.

## 6. Quy tắc bảo mật không được phá

1. **Không bao giờ** log/in key, session token, cookie hay secret — kể cả
   trong PR description, changelog, commit message.
2. Chỉ lưu hash của key; session luôn mã hoá AES-GCM trước khi vào kho.
3. Header `x-tuivoz-key-hash` là **nội bộ**: wrapper trong `handler.js`
   phải strip giá trị client tự gắn ở mọi request không dùng stable key,
   và chỉ tự set sau khi resolve key thành công. Đừng bỏ đoạn strip này
   (client gắn hash của người khác + session của mình có thể ghi đè record
   của nạn nhân qua `persistRotated` trong `_v1.js`).
4. Endpoint quản lý key không nhận Bearer — giữ nguyên kiểm tra
   `cookieAuthForKeyPage` trong `_v1.js`.
5. Response cho stable key không được chứa `X-Voz-Session` hay `data.token`
   (session thật không rời server).
6. Lỗi kho lưu trữ phải nuốt êm (`persistKeySession` trả `false`), không
   làm sập request thường; nhưng resolve key thất bại thì trả 401 rõ ràng.
7. Zero npm dep, vanilla ES modules, Edge runtime: chỉ dùng WebCrypto +
   `fetch`. `node --check` mọi file JS đã sửa.

## 7. Vận hành & sự cố thường gặp

| Triệu chứng | Nguyên nhân / cách xử lý |
|---|---|
| Muse báo `unauthorized` dù key không đổi | Key đã bị thay/thu hồi, user đăng xuất TuiVoz, hoặc `TUIVOZ_KEY_SECRET` bị đổi. Vào `/connect-muse` tạo key mới, dán lại vào Secure Vault. |
| `/connect-muse` hiện token tạm thay vì nút tạo key | Kho/secret chưa cấu hình hoặc deployment chưa nhận env mới. Kiểm tra `KV_REST_API_*`/`UPSTASH_REDIS_REST_*` (hoặc `BLOB_READ_WRITE_TOKEN`) + `TUIVOZ_KEY_SECRET`, redeploy sau khi set env. |
| Tạo key trả 501 `key_store_unconfigured` | Như trên. |
| Tạo key trả 502 `key_create_failed`, reason `blob_put_failed_403` | Kiểm tra trạng thái store trên Vercel trước tiên: Hobby chỉ có 2.000 advanced operations/tháng (put/list); vượt quota thì store bị `limits-exceeded-suspended` 30 ngày, mọi put/get trả 403, tạo store mới cũng bị chặn. Code đã tránh `list()` (đọc GET trực tiếp = simple operation, §7.31) nhưng không gỡ được suspend hiện tại — chuyển sang Upstash Redis/KV (mục 4.1), nâng Pro, hoặc chờ hết 30 ngày. `details.reason` cho biết bước/status lỗi; trang connect hiện luôn message/code/reason. |
| Bấm tạo key báo `account_expired` dù web vẫn đăng nhập | Access token trong cookie đã invalid trước `expiresAt` (refresh rotate ở phía khác). Server tự refresh-retry một lần (§7.30); vẫn lỗi nghĩa là refresh token cũng chết — đăng nhập lại TuiVoz rồi tạo key. Lưu ý key chia sẻ grant với cookie web: đăng nhập lại web làm session phía server hết hiệu lực, phải tạo key mới sau đó. |
| Muốn chuyển Blob → Upstash | Cài Upstash Redis qua Vercel Storage, connect project, redeploy; key cũ trong Blob không tự migrate, user tạo key mới một lần ở `/connect-muse`. |
| Tạo key trả 502, reason `kv_set_failed` | Env KV sai/thiếu hoặc database Upstash chưa connect đúng project/scope. Kiểm tra `KV_REST_API_URL`/`KV_REST_API_TOKEN` (hoặc `UPSTASH_REDIS_REST_*`) trên Vercel rồi redeploy. |

## 8. Cho agent Muse dùng connector này

- Mọi thao tác TuiVoz/voz.vn đi qua connector đã liên kết
  (`custom.tuivoz`, helper `bin/client.py`), không dùng browser/curl trực
  tiếp — quy tắc phía Muse, xem connector doc của Muse.
- Credential trong Secure Vault là stable key `tvk_…`; auth error nghĩa là
  key bị thu hồi/thay hoặc session phía server hết hiệu lực → hướng dẫn
  user tạo key mới tại `/connect-muse`, không hỏi key trong chat.
