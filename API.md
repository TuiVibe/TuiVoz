# TuiVoz JSON API v1 (Android / native clients)

Base URL: `https://<your-tuivoz-host>` (local: `http://localhost:3000`).

All `/api/v1/*` endpoints return JSON. Binary media endpoints are listed separately at the bottom. The Android app talks only to the TuiVoz Vercel host; all voz.vn traffic (including OAuth login) is proxied by the server.

## Response envelope

Success:

```json
{
  "ok": true,
  "data": { "...": "endpoint-specific JSON" }
}
```

Error:

```json
{
  "ok": false,
  "error": {
    "code": "not_found",
    "message": "Nope",
    "status": 404,
    "details": {}
  }
}
```

`details` is optional. HTTP status matches `error.status`. XenForo validation errors are mapped from `errors[0].code/message/params`.

---

## Authentication (OAuth2 + PKCE)

TuiVoz uses the official voz.vn OAuth app credentials. `redirect_uri` is fixed to `vozma26://oauth`.

### 1. Get config / PKCE pair

```http
GET /api/v1/config
```

Returns `apiBaseUrl`, `siteUrl`, `clientId`, `redirectUri`, `scopes`, `authorizeUrl`, `directAuthorizeUrl`.

- `apiBaseUrl`: TuiVoz host origin (e.g. `https://tuivoz.vercel.app`) — use this as the app API base.
- `authorizeUrl`: TuiVoz-hosted OAuth start (`<apiBaseUrl>/api/v1/auth/mobile-login`).
- `directAuthorizeUrl`: direct voz.vn authorize URL, fallback only.

Generate PKCE values on the server if needed:

```http
GET /api/v1/auth/pkce
POST /api/v1/auth/pkce
```

```json
{
  "ok": true,
  "data": {
    "verifier": "...",
    "challenge": "...",
    "method": "S256",
    "state": "..."
  }
}
```

### 2. Open authorization URL in Custom Tabs / browser

```http
GET /api/v1/auth/authorize?code_challenge=<challenge>&state=<state>
```

Returns:

```json
{
  "ok": true,
  "data": {
    "url": "https://<your-tuivoz-host>/api/v1/auth/mobile-login?client_id=...&redirect_uri=vozma26%3A%2F%2Foauth&response_type=code&scope=...&code_challenge=...&code_challenge_method=S256&state=...",
    "directUrl": "https://voz.vn/oauth2/authorize?...",
    "proxied": true
  }
}
```

Open `url` in Custom Tabs / browser. That URL sets a short-lived `tuivoz_oauth_mobile` cookie and redirects through the TuiVoz `/forum/oauth2/authorize` proxy, so the app never talks to voz.vn directly.

Register an Android intent filter for scheme `vozma26`, host `oauth`. After the user taps **Authorize**, voz redirects to `vozma26://oauth?code=...&state=...`; the TuiVoz proxy preserves that custom-scheme redirect for the mobile flow and returns:

```text
vozma26://oauth?code=<CODE>&state=<STATE>
```

Check that `state` matches the value from step 1.

### 3. Exchange code for a session token

```http
POST /api/v1/auth/exchange
Content-Type: application/json

{ "code": "<CODE>", "verifier": "<VERIFIER>" }
```

Response:

```json
{
  "ok": true,
  "data": {
    "token": "<SESSION_TOKEN>",
    "me": { "user_id": 123, "username": "name", "avatar_urls": {} },
    "accounts": [
      { "user_id": 123, "username": "name", "avatar_urls": {} }
    ]
  }
}
```

Send the token on every authenticated request:

```http
Authorization: Bearer <SESSION_TOKEN>
```

`X-Voz-Session: <SESSION_TOKEN>` is also accepted as an alternative header.

The session token is a stateless encoded session (same data as the `voz_session` cookie). The server refreshes expired access tokens automatically. When it does, the updated token is returned in the `X-Voz-Session` response header and in the JSON body of auth endpoints — persist the newest token.

### Auth endpoints

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/v1/auth/status` | — | `{ loggedIn, me, accounts, token? }`. Pass bearer token to check/refresh session. |
| POST | `/api/v1/auth/switch` | `{ "user_id": 123 }` | Switch active account. Returns `{ token, me, accounts }`. |
| POST | `/api/v1/auth/logout` | `{}` or `{ "user_id": 123 }` | Empty body logs out all accounts. With `user_id`, removes one account and returns `{ loggedOut, active?, accounts?, token? }`. |
| POST | `/api/v1/auth/exchange` | `{ "code", "verifier" }` | Adds/updates account, returns new token. Max 8 accounts. |

Session errors: `missing_code_or_verifier`, `exchange_failed`, `too_many_accounts`, `account_not_found`, `account_expired`.

---

## Conventions

- GET query params: `page` is 1-based. Booleans are `1`/`0` or `true`/`false`. Extra query params on list endpoints are forwarded to XenForo (e.g. `unread`, `order`, conversation filters).
- POST bodies are JSON (`Content-Type: application/json`) unless marked **multipart**.
- `attachment_key` is optional on create/edit post and create thread.
- IDs are numeric.

---

## Public catalogs / config

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/config` | OAuth config (see above). |
| GET | `/api/v1/auth/mobile-login` | `code_challenge`, `state`, `scope?` — browser navigation endpoint: sets `tuivoz_oauth_mobile` cookie, 302 → TuiVoz `/forum/oauth2/authorize`. |
| GET | `/api/v1/app-config` | App config (`maintenance`, etc.). |
| GET | `/api/v1/me` | Current user (`me`), guest key if not logged in. |
| GET | `/api/v1/nodes` | Forum node tree (`nodes`, `tree_map`). |
| GET | `/api/v1/stats` | Forum stats. |
| GET | `/api/v1/reactions` | Reaction catalog. |
| GET | `/api/v1/smilies` | Smilie catalog. |
| GET | `/api/v1/warnings` | Warning definitions (moderator). |

---

## Forums & threads

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| GET | `/api/v1/forums/{id}` | — | Forum info, prefixes, permissions. |
| GET | `/api/v1/forums/{id}/threads` | `page` | Thread list (`sticky`, `threads`, `pagination`). |
| GET | `/api/v1/search-forums/{id}` | — | Aggregated search-forum info. |
| GET | `/api/v1/search-forums/{id}/threads` | `page` | Threads in search-forum. |
| GET | `/api/v1/threads` | `page`, `order` (default `post_date`) | New threads feed. |
| POST | `/api/v1/threads` | `{ node_id, title, message, prefix_id?, attachment_key? }` | Create thread. |
| GET | `/api/v1/threads/{id}` | `page` | Thread + posts (`thread`, `posts`, `pagination`). |
| GET | `/api/v1/threads/{id}/meta` | — | Thread metadata only. |
| GET | `/api/v1/threads/{id}/posts` | `page` | Posts page only (lighter than full thread). |
| POST | `/api/v1/threads/{id}` | `{ title?, discussion_open?, sticky?, ... }` | Update/moderation. |
| POST | `/api/v1/threads/{id}/move` | `{ target_node_id, starter_alert? }` | Move thread. |
| DELETE | `/api/v1/threads/{id}` | Query: `starter_alert=1`, `hard_delete=1` | Delete thread. |
| POST | `/api/v1/threads/{id}/mark-read` | `{ date }` | Mark read up to unix timestamp. |
| POST | `/api/v1/threads/{id}/watch` | `{ watch: true }` or `{ state: "watch" }` | Watch/unwatch. |

---

## Posts

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| GET | `/api/v1/posts/{id}` | — | Single post. |
| POST | `/api/v1/posts` | `{ thread_id, message, attachment_key? }` | Reply/create post. |
| POST | `/api/v1/posts/{id}` | `{ message, ...extra }` | Edit post. |
| DELETE | `/api/v1/posts/{id}` | — | Soft-delete post. |
| POST | `/api/v1/posts/{id}/react` | `{ reaction_id }` | Add/change/remove reaction. Response `action` may be `delete`. |
| GET | `/api/v1/posts/{id}/reactions` | — | Reactor list as JSON: `{ post_id, users: [{ user_id, username, reaction_id, reaction_title, avatar_url }] }`. Best-effort scrape, cached 60s. |
| POST | `/api/v1/posts/{id}/bookmark` | `{ bookmark: true }` or `{ state: "bookmark" }` | Bookmark/unbookmark. |
| POST | `/api/v1/posts/{id}/report` | `{ message }` | Report post. |
| POST | `/api/v1/posts/{id}/warn` | `{ warning_definition_id }` | Warn post author (moderator). |
| GET | `/api/v1/bookmarks` | `page` | Bookmarked posts. |
| GET | `/api/v1/watched` | `page` | Watched threads. |

---

## Attachments

| Method | Path | Body / Query | Notes |
|---|---|---|---|
| POST | `/api/v1/attachments/key` | `{ "context": { "thread_id": 1 } }` or `{ "thread_id": 1 }` | Create upload key. Context key: `thread_id` (reply), `post_id` (edit), `node_id` (new thread). Returns `key` / `attachment_key`. |
| POST | `/api/v1/attachments` | **multipart/form-data**: `key`, `attachment` | Upload file. Returns `{ attachment: { attachment_id, ... } }`. |
| GET | `/api/v1/attachments/{id}` | — | Attachment metadata (`direct_url`, `url`, filename). |
| DELETE | `/api/v1/attachments/{id}` | Query: `key` | Delete uploaded attachment. |

Insert `[ATTACH]{attachment_id}[/ATTACH]` into the post message, and pass the upload key as `attachment_key` when creating the post/thread.

---

## Conversations / Direct messages

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| GET | `/api/v1/conversations` | `page`, `unread=1` | Inbox list. |
| POST | `/api/v1/conversations` | `{ recipient_ids: [123], title, message }` | Start conversation. |
| GET | `/api/v1/conversations/{id}` | `page` | Conversation + messages. |
| DELETE | `/api/v1/conversations/{id}` | — | Leave conversation (permanent). |
| GET | `/api/v1/conversations/{id}/messages` | `page` | Messages page only. |
| POST | `/api/v1/conversations/{id}/mark-read` | `{ date }` | Mark conversation read. |
| POST | `/api/v1/conversation-messages` | `{ conversation_id, message }` | Reply in conversation. |
| GET | `/api/v1/conversation-messages/{id}` | — | Single message (includes `conversation_id`). |
| POST | `/api/v1/conversation-messages/{id}` | `{ message }` | Edit own message. |

---

## Alerts

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| GET | `/api/v1/alerts` | `page`, `unread=1` | Alert list. |
| GET | `/api/v1/alerts/{id}` | — | Single alert. |
| POST | `/api/v1/alerts/{id}/mark` | `{ read: true }` or `{ read: false }` / `{ unread: true }` | Toggle read/unread. |

XenForo has two flags: `view_date` (viewed) and `read_date` (read/unread). TuiVoz uses `read_date` for unread state.

---

## Users & profile wall

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| GET | `/api/v1/users/find` | `username` | Find user. Returns `exact` or `recommendations`. |
| GET | `/api/v1/users/{id}` | — | Member profile. |
| GET | `/api/v1/users/{id}/profile-posts` | `page` | Profile wall. |
| POST | `/api/v1/users/{id}/profile-posts` | `{ message }` | Post on wall (needs `profile_post:write` scope). |
| POST | `/api/v1/profile-posts` | `{ user_id, message }` | Same as above, alternative path. |
| GET | `/api/v1/profile-posts/{id}` | `page` | Wall post + comments. |
| GET | `/api/v1/profile-posts/{id}/comments` | `page` | Comments page. |
| POST | `/api/v1/profile-posts/{id}/comments` | `{ message }` | Comment on wall post (upstream `POST /profile-post-comments/` with `profile_post_id`). |
| POST | `/api/v1/profile-post-comments` | `{ profile_post_id, message }` | Same, direct payload. |
| GET | `/api/v1/profile-post-comments/{id}` | — | Single wall comment. |

---

## Search

| Method | Path | Body / Query | Notes |
|---|---|---|---|
| POST | `/api/v1/search` | `{ keywords, search_type?, order?, ...extra }` | Defaults: `search_type: "post"`, `order: "date"`. Extra XenForo search fields are forwarded. Returns `{ search: { search_id } }`. |
| POST | `/api/v1/search/member` | `{ user_id, content? }` | Member search. `content: "post"` = activity; omit for all content. |
| GET | `/api/v1/search/{searchId}` | `page` | Search results. |
| POST | `/api/v1/search/{searchId}/older` | `{ before? }` | Older results cursor (unix date). |

---

## Analytics / media helpers (JSON)

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| POST | `/api/v1/signals` | `{ events: [{ type, thread_id, ... }] }` | Batched read/open analytics (logged-in). |
| GET | `/api/v1/douyin` | `url` | Resolve Douyin share link: `{ id, embed, page }`. |
| GET | `/api/v1/oembed` | `site=flickr`, `key` | Whitelisted oEmbed fields. |
| GET | `/api/v1/imgur/*` | — | Imgur relay, e.g. `/api/v1/imgur/album/{albumId}/images`. |
| POST | `/api/v1/pik/upload` | **multipart/form-data** (same fields as pik.vn) | Upload image to pik.vn. Returns `{ url, ... }`. |

---

## Forum proxy helpers (web-only features via TuiVoz)

These wrap the `/forum/*` HTML proxy features so the Android app still talks only to the TuiVoz host. Forum-only endpoints need the `xf_*` cookies from a forum login (obtained by opening the proxied login page in a WebView). Send them via `Cookie: xf_session=...; xf_user=...; xf_csrf=...` or `X-Forum-Cookie: ...`; `voz_session` is stripped before forwarding.

| Method | Path | Query / Body | Notes |
|---|---|---|---|
| GET | `/api/v1/forum/login-url` | — | Returns `{ url }` = TuiVoz-hosted `/forum/login/` for WebView forum login. |
| GET | `/api/v1/forum/search-url` | — | Returns `{ url }` = TuiVoz-hosted `/forum/search/` advanced search page. |
| GET/POST | `/api/v1/forum/keep-alive` | — | Proxies voz `/login/keep-alive` (upstream POST; GET accepted as alias). Returns `{ ok, status, hasForumSession }`. |
| GET | `/api/v1/forum/session` | — | Scrapes forum page: `{ loggedIn, userId, csrf, hasForumSession }`. |
| GET | `/api/v1/push/config` | — | `{ csrf, userId, vapid, loggedIn, hasForumSession }`. |
| POST/DELETE | `/api/v1/push/subscription` | `{ endpoint, key, token, encoding?, unsubscribed?, _xfToken? }` | Registers/unregisters a Web Push subscription through voz. Needs forum login cookie. `DELETE` defaults to unsubscribed. |
| POST | `/api/v1/support/beacon` | `{ device?: "m"|"d" }` | Proxies `/xfmg.php` supporter pixel. |
| POST | `/api/v1/support/sam-telemetry` | — | Scrapes forum home, sends SAM track-view posts with forum cookies, returns `{ items, tracked, results, xfr, xfLs }`; also sets `xf_ls` cookie after track-view. |

Notes:
- Forum login cookies are separate from the OAuth bearer session. OAuth bearer alone does not create `xf_session`.
- `POST /api/v1/push/subscription` needs a real Web Push subscription (`endpoint` + `p256dh`/`auth` keys); Android native FCM tokens are not Web Push endpoints.
- Advanced search data uses `POST /api/v1/search` with extra XenForo filter fields; `/api/v1/forum/search-url` is only the HTML fallback page.

---

## Binary media endpoints (not JSON)

Use these directly with `GET`; they return image/file bytes:

| Endpoint | Notes |
|---|---|
| `GET /api/image-download?url=<https-url>&limit=<n>` | Proxy remote image (bypasses hotlink/CORS). `limit` reads only the first N bytes (probe). |
| `GET /api/attachment-download?id=<id>` | Download attachment with original filename. |
| `GET /api/attachment-download?id=<id>&name=<any>` | Inline attachment (for image loaders / lightbox). |

Attachment metadata from `GET /api/v1/attachments/{id}` contains `direct_url` / `url` when available.

---

## Raw XenForo proxy (escape hatch)

`/api/xf/*` proxies directly to `https://voz.vn/api/*` and returns the raw XenForo JSON (no `{ ok, data }` envelope). It accepts the same `Authorization: Bearer <token>` session and also sets `X-Voz-Session` when the token changes. Prefer `/api/v1/*` for stable mobile contracts.

`/api/forum/*` is the full-page HTML proxy used by the web SPA (forum login / web push). Native apps do not need it.

---

## Muse / MCP

TuiVoz exposes an [MCP](https://modelcontextprotocol.io) server so Muse (Meta's personal
agent) and other MCP clients can connect directly, plus an OpenAPI spec for API-key style
connectors.

- **MCP endpoint**: `POST https://<your-tuivoz-host>/api/mcp` — Streamable HTTP, stateless
  JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; notifications → HTTP 202;
  protocol versions `2025-11-25` / `2025-06-18` / `2025-03-26`). No SSE stream: `GET` → 405.
- **OpenAPI**: `GET /api/openapi.json` (OpenAPI 3.1, bearer security scheme).
- **Deployment check**: `GET /api/health` → `{ok:true,data:{service,apiV1,mcp,openapi,connectMuse,stableKeyConfigured}}`.
  Use it after redeploying: an old deployment 404s here (and on `/api/v1/*` / `/api/mcp`),
  and `stableKeyConfigured:false` means the key store env (Upstash KV/Blob +
  `TUIVOZ_KEY_SECRET`) is missing on that deployment.
- **Tools**: `forum_stats`, `list_nodes`, `list_threads`, `list_forum_threads`, `get_thread`,
  `search`, `get_me`, `list_alerts`, `list_conversations`, `get_conversation`,
  `reply_to_thread`, `create_thread`, `react_to_post`, `get_profile_post`, `comment_profile_post`. Read tools carry `readOnlyHint: true`.
  Results are trimmed for LLM context (IDs, titles, usernames, dates, BBCode message text;
  no `message_parsed`/avatars), and failures come back as MCP tool errors (`isError: true`).

### Getting a stable API key (web)

Muse cannot complete the `vozma26://oauth` custom-scheme redirect, and a static
client cannot persist a rotated session token, so `/connect-muse` issues a
**stable API key** (`tvk_…`) instead. The voz session is kept server-side
(recommended: Upstash Redis installed from Vercel Storage, which sets
`KV_REST_API_URL`/`KV_REST_API_TOKEN` or
`UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN`; else private Vercel Blob
via `BLOB_READ_WRITE_TOKEN` — note Blob Hobby quotas can suspend the store), AES-GCM encrypted with `TUIVOZ_KEY_SECRET`, keyed
by the SHA-256 hash of the key. Every refresh updates the stored session, so
the key never needs re-copying. Without storage/secret env the page falls back
to the old stateless session token, and old stateless tokens keep working.

1. Log in to TuiVoz in a browser (one-tap OAuth as usual).
2. Open `https://<your-tuivoz-host>/connect-muse`, click **Tạo API key mới**, copy the key (shown once).
3. In Muse, add the MCP server URL above and paste the key into the Secure Vault as a
   Bearer API key (`Authorization: Bearer <key>`).

Public reads (stats/nodes/threads/thread/search) work without a key; alerts, DMs and
posting need one. Treat the key like a password. Creating a new key revokes the old
one; **Thu hồi key** on the page deletes it, and logging out of TuiVoz revokes the
underlying voz refresh token.

The stable key is not MCP-only: it also authenticates **API v1 directly**
(`Authorization: Bearer tvk_…` or `X-Voz-Session: tvk_…` on any `/api/v1/*`
endpoint) whenever the server-side store is configured. The server resolves it
to the latest stored session and persists rotations itself, so v1 responses to a
stable key carry no `X-Voz-Session` header and no `data.token` — the client
never handles session tokens. Without the store, v1 behaves exactly as before:
stateless session tokens, rotation via `X-Voz-Session`/`data.token`.

Under the hood the page calls `GET /api/v1/auth/token` (status), `POST /api/v1/auth/key`
(create/replace) and `POST /api/v1/auth/key/revoke`, which only accept the
`voz_session` login cookie plus header `X-TuiVoz-Token-Page: 1` (bearer tokens/keys
are refused, so a leaked key cannot re-mint itself).

---

## Notes for Android

- Store the session token in encrypted storage (`EncryptedSharedPreferences` / Keystore).
- Use a browser Custom Tab for the authorize URL returned by `/api/v1/auth/authorize` (TuiVoz-hosted); handle `vozma26://oauth` with an intent filter. Do not call `voz.vn` directly — use TuiVoz host for API and OAuth proxy.
- Do not rely on web push: `/api/v1` exposes alerts/DM polling endpoints. For native notifications, poll `GET /api/v1/alerts?unread=1` and `GET /api/v1/conversations?unread=1` or integrate your own push service.
- Reaction reactor list is scraped from voz HTML; if Cloudflare blocks the server-side fetch it returns `502 reactions_unavailable`. Handle gracefully (reaction counts from post payload are still available).
- Image/attachment URLs returned by XenForo may be `voz.vn/attachments/...` which returns 403 to guests; load them through `/api/attachment-download` (or use `attachment_id` with that endpoint).
- Client-only TuiVoz features (theme, font size, content filters, stickers IndexedDB, post screenshot, anonymous mode) are not server endpoints; implement them locally in the Android app.
- For forum-only features (keep-alive, push subscription, supporter beacon/SAM telemetry, advanced search HTML), use the `/api/v1/forum/*`, `/api/v1/push/*`, `/api/v1/support/*` proxy endpoints and pass forum cookies via `Cookie` / `X-Forum-Cookie`. OAuth bearer alone does not create a forum `xf_session`.
