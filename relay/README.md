# Relay cho voz.vn `/api/*` (Cloudflare Worker)

Vercel bị Cloudflare chặn `voz.vn/api/*` ở mọi region (IP AWS). Worker này chạy trên egress
của Cloudflare, nhận request từ Vercel rồi gọi `https://voz.vn/api/...` bằng `User-Agent: VOZ/MA26`.

## Deploy (Cloudflare dashboard, không cần cài gì)

1. Vào <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → **Create Worker**.
2. Đặt tên (vd `voz-relay`) → **Deploy**.
3. Bấm **Edit code** → xoá hết nội dung mặc định → dán toàn bộ file `relay/cf-worker.js` này → **Deploy**.
4. Nếu lần đầu dùng Workers: vào **Workers & Pages** → đặt subdomain `*.workers.dev` (Settings).
5. Link worker: `https://<tên>.<subdomain>.workers.dev`.
6. Mở `<link>/health` → `{"ok":true}`; mở `<link>/selftest` → JSON kết quả tự kiểm:
   - `appNodes.status` / `appToken.status`: **200 / 400** = OK (tới được voz); **403** = Cloudflare
     vẫn chặn IP của Worker.
   - `egress`: IP ra của Worker.

### Bảo mật (tuỳ chọn nhưng nên làm)

**Settings → Variables and Secrets** → thêm secret `RELAY_SECRET` (chuỗi ngẫu nhiên dài).
Khi đặt, Worker chỉ nhận request có header `x-relay-secret` trùng giá trị — đặt cùng giá trị
`VOZ_RELAY_SECRET` trên Vercel env. Không đặt thì ai biết link cũng gọi được `/api/*` qua Worker.

### Cách khác: wrangler

```sh
npx wrangler deploy relay/cf-worker.js --name voz-relay --compatibility-date 2024-11-01
```

## Cách Vercel gọi Worker

`api/_vozapi.js` → `relayFetch(relayBase, 'https://voz.vn/api/xxx')` gọi
`<relayBase>/api/xxx` (cùng path + query) và chuyển các header whitelist
(`accept`, `accept-language`, `content-type`, `authorization`, `xf-api-key`, `cookie`, `user-agent`).
Worker tự đặt lại `user-agent: VOZ/MA26` rồi forward.

Test nhanh từ Vercel: `GET https://tuivoz.vercel.app/h2check?relay=https://<tên>.<subdomain>.workers.dev`
(chỉ chấp nhận `https://*.workers.dev`; `VOZ_RELAY_URL` trên Vercel env cũng được dùng khi không có query).

## Endpoint của Worker

| Method | Path | Việc |
|---|---|---|
| GET | `/health` | `{ok:true}` |
| GET | `/selftest` | tự gọi voz `/api/nodes` (UA app), `/api/oauth2/token` (bogus), `/api/nodes` (UA Chrome), `/` |
| * | `/api/*` | proxy sang `https://voz.vn/api/*`; UA `VOZ/MA26`; nếu có `RELAY_SECRET` phải kèm `x-relay-secret` |
