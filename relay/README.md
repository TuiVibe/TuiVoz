# Relay cho voz.vn `/api/*`

Vercel bị Cloudflare chặn `voz.vn/api/*` ở mọi region (IP AWS). Relay nhận request `/api/*` từ
Vercel rồi gọi `https://voz.vn/api/...` từ một IP không bị chặn, với **đúng bộ header của app VOZ chính chủ**.

## Bộ header app chính chủ (đối chiếu bundle `voz-app`)

App (React Native + OkHttp, HTTP/2) gửi đúng:

| Header | Giá trị |
|---|---|
| `User-Agent` | `VOZ/MA26` |
| `Authorization` **hoặc** `XF-Api-Key` | `Bearer <access_token>` nếu đã đăng nhập, không thì guest key `5tYQHu6ETKPFQ4W-fQGd_78ttL1LyZpD` (không gửi cả hai) |
| `Content-Type` | chỉ khi có body: `application/json` (JSON) hoặc `application/x-www-form-urlencoded` (form) — **không kèm charset**; multipart giữ nguyên boundary |
| *(OkHttp tự thêm)* | `Host`, `Accept-Encoding: gzip`, `Connection` |

App **không** gửi `Accept`, `Accept-Language`, `Cookie`, `Origin`, `Referer`, `sec-fetch-*`.

`appHeaders()` trong `cf-worker.js` và `voz-relay.mjs` dựng lại đúng bộ trên từ request của Vercel
(bỏ mọi header khác, bỏ `; charset=…` trừ multipart).

## Cloudflare Worker (`cf-worker.js`)

> **Kết quả đo 30/12:** worker đã deploy (`tuivoz.siritami.workers.dev`) gọi voz từ egress Cloudflare
> (`2a06:98c0:3600::103`) bị **403 Cloudflare** cho mọi thứ (`/api/nodes`, `/api/oauth2/token`, `/` HTML)
> — cùng dấu hiệu chặn theo IP/ASN như Vercel. Vì vậy Worker **không dùng làm relay được**; giữ file để
> tham khảo / thử lại nếu Cloudflare đổi luật. Relay chạy được là `voz-relay.mjs` (IP nhà).

Deploy bằng dashboard (không cần cài gì):

1. <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → **Create Worker**.
2. Đặt tên → **Deploy** → **Edit code** → dán toàn bộ `relay/cf-worker.js` → **Deploy**.
3. Link: `https://<tên>.<subdomain>.workers.dev`.
4. Mở `<link>/health` → `{"ok":true}`; `<link>/selftest` → JSON tự kiểm
   (`appNodes.status` 200, `appToken.status` 400 = qua được; 403 = Cloudflare chặn IP Worker).
5. Tuỳ chọn: **Settings → Variables and Secrets** → secret `RELAY_SECRET`; khi đặt, mọi `/api/*`
   phải kèm header `x-relay-secret` (Vercel env `VOZ_RELAY_SECRET`).

Hoặc: `npx wrangler deploy relay/cf-worker.js --name voz-relay --compatibility-date 2024-11-01`.

## Relay Node chạy ở PC nhà (`voz-relay.mjs`)

```sh
RELAY_SECRET=<chuỗi-ngẫu-nhiên> node relay/voz-relay.mjs     # nghe 127.0.0.1:8787 (PORT/HOST đổi được)
```

- Gọi voz bằng `node:http2` (import `h2Fetch` từ `../api/_vozapi.js`) — đúng HTTP/2 như OkHttp app,
  UA `VOZ/MA26`, header theo `appHeaders()` ở trên.
- `GET /health` → `{ok:true}`; `* /api/*` → proxy sang `https://voz.vn/api/*`; thiếu/sai
  `x-relay-secret` → 401; chỉ log `method path => status`, không log header/body.
- Cần public HTTPS: named Cloudflare Tunnel (khuyến nghị, URL cố định) / ngrok / VPS... trỏ về
  `http://127.0.0.1:8787`.
- Đặt env Vercel: `VOZ_RELAY_URL=https://<relay-host>` + `VOZ_RELAY_SECRET=<secret>` → redeploy.
  `api/_vozapi.js` `vozApiFetch` tự gọi relay khi có `VOZ_RELAY_URL` (HTML scrape vẫn đi h2 trực tiếp).

### Kiểm tra từ Vercel

Chưa đặt env thì gọi tạm:
`GET https://tuivoz.vercel.app/h2check?relay=https://<relay-host>` — chỉ nhận host trong allowlist
(`*.workers.dev`, `*.trycloudflare.com`, `*.lhr.life`, `*.localhost.run`) và **bỏ qua `?relay=` khi đã có
`VOZ_RELAY_SECRET`** (để secret không gửi nhầm sang host lạ).
