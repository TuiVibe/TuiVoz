/** JSON API v1 for native/mobile clients (wraps XenForo upstream + auth). */

import { resolveTransport, noteRestSuccess, noteRestResponse, noteRestFailure, scrapeCall, resolveSourceMode, sourceStatus, resetSourceBreaker } from './_source.js';
import { h2Fetch, vozApiFetch } from './_vozapi.js';

const REACTOR_CACHE = new Map();
const REACTOR_TTL = 60_000;
const FORUM_CSRF = { value: '', t: 0 };
const FORUM_CSRF_TTL = 10 * 60_000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_VAPID = 'BPPo5ZMIDnGRqO7goDiDVTGXpLgPpw3ftE3AekCNFLCHln2Sj+V+ogaGK/YWlAlTYrsc1Koz6WRkdCoEV0godEE=';

function forumCookieHeader(request) {
  const custom = (request.headers.get('x-forum-cookie') || '').trim();
  const raw = custom || (request.headers.get('cookie') || '');
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !/^(voz_session|tuivoz_oauth_mobile)=/i.test(part))
    .join('; ');
}

function hasForumSession(request) {
  // xf_user (remember-me) alone is a valid forum session, same as _scrape.js.
  return /(?:^|;\s*)xf_(?:session|user)=/i.test(forumCookieHeader(request));
}

// Forum cookie kept inside the app session (set when scrape login converted
// an OAuth code exchange); used when a request carries no cookie header.
function sessionForumCookie(session) {
  const acc = session?.accounts?.[session?.active];
  return acc && typeof acc.forumCookie === 'string' ? acc.forumCookie : '';
}

function cookieValue(request, name) {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`, 'i').exec(forumCookieHeader(request));
  return match ? match[1] : '';
}

async function ensureForumCsrf(ctx, request) {
  const existing = cookieValue(request, 'xf_csrf');
  if (existing) return existing;
  if (FORUM_CSRF.value && Date.now() - FORUM_CSRF.t < FORUM_CSRF_TTL) return FORUM_CSRF.value;
  const parseCsrf = (res) => {
    const setCookies = typeof res?.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const match = /(?:^|;\s*)xf_csrf=([^;]+)/i.exec(c);
      if (match) {
        FORUM_CSRF.value = match[1];
        FORUM_CSRF.t = Date.now();
        return FORUM_CSRF.value;
      }
    }
    return '';
  };
  const fetchHome = async (target) => {
    try {
      // voz.vn only answers HTTP/2 from Node; our own /forum/ page uses fetch.
      const res = await (target.startsWith(ctx.SITE) ? h2Fetch : fetch)(target, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
        },
        redirect: 'follow',
      });
      return parseCsrf(res);
    } catch {
      return '';
    }
  };
  let value = await fetchHome(`${ctx.SITE}/`);
  if (!value) {
    try {
      const origin = new URL(request.url).origin;
      value = await fetchHome(`${origin}/forum/`);
    } catch {
      value = '';
    }
  }
  return value;
}

async function callForum(ctx, request, forumPath, { method = 'GET', body, json, contentType, headers: extraHeaders, follow = true } = {}) {
  const target = `${ctx.SITE}${forumPath.startsWith('/') ? forumPath : `/${forumPath}`}`;
  const headers = {
    'User-Agent': request.headers.get('user-agent') || BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': request.headers.get('accept-language') || 'vi-VN,vi;q=0.9,en;q=0.8',
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
  };
  for (const name of [
    'accept-language',
    'sec-ch-ua',
    'sec-ch-ua-mobile',
    'sec-ch-ua-platform',
    'sec-fetch-dest',
    'sec-fetch-mode',
    'sec-fetch-site',
    'sec-fetch-user',
    'upgrade-insecure-requests',
  ]) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  let cookie = forumCookieHeader(request);
  if (method === 'GET' && !cookieValue(request, 'xf_csrf')) {
    const csrf = await ensureForumCsrf(ctx, request);
    if (csrf) cookie = cookie ? `${cookie}; xf_csrf=${csrf}` : `xf_csrf=${csrf}`;
  }
  if (cookie) headers.Cookie = cookie;
  if (extraHeaders) Object.assign(headers, extraHeaders);
  let payload;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    headers['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = encodeQuery(body).toString();
    headers['Content-Type'] = contentType || 'application/x-www-form-urlencoded; charset=utf-8';
  } else if (contentType) {
    headers['Content-Type'] = contentType;
  }
  try {
    const res = await h2Fetch(target, { method, headers, body: payload, redirect: follow ? 'follow' : 'manual' });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, text, payload: parsed, location: res.headers.get('location') };
  } catch (err) {
    return { ok: false, status: 502, text: '', payload: null, error: String(err?.message || err) };
  }
}

function parsePushConfig(html) {
  const csrf = /csrf:\s*'([^']+)'/.exec(html)?.[1] || '';
  const userId = parseInt(/userId:\s*(\d+)/.exec(html)?.[1] || '0', 10);
  const vapid = /pushAppServerKey:\s*'([^']+)'/.exec(html)?.[1] || DEFAULT_VAPID;
  return { csrf, userId, vapid, loggedIn: userId > 0 };
}

function parseAdItems(html) {
  const items = [];
  const re = /<div[^>]*class="[^"]*samItem[^"]*"[^>]*data-id="(\d+)"[^>]*>/g;
  let match;
  while ((match = re.exec(html))) {
    const before = html.slice(Math.max(0, match.index - 1200), match.index);
    const posMatches = [...before.matchAll(/data-position="([^"]+)"/g)];
    const position = posMatches.length ? posMatches[posMatches.length - 1][1] : 'forum_overview_top';
    items.push({ id: match[1], position });
  }
  return items;
}

function appendQuery(params, key, value) {
  if (value === undefined || value === null || value === '') return;
  if (Array.isArray(value)) {
    const objectItems = value.some((item) => item && typeof item === 'object');
    value.forEach((item, index) => {
      if (objectItems) appendQuery(params, `${key}[${index}]`, item);
      else if (item !== undefined && item !== null && item !== '') params.append(`${key}[]`, String(item));
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [sub, item] of Object.entries(value)) appendQuery(params, `${key}[${sub}]`, item);
    return;
  }
  if (typeof value === 'boolean') {
    params.append(key, value ? '1' : '0');
    return;
  }
  params.append(key, String(value));
}

function encodeQuery(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) appendQuery(params, key, value);
  return params;
}

function queryFromUrl(url, extra = {}) {
  const query = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (value === '') continue;
    if (Object.prototype.hasOwnProperty.call(query, key)) {
      query[key] = Array.isArray(query[key]) ? [...query[key], value] : [query[key], value];
    } else {
      query[key] = value;
    }
  }
  return { ...query, ...extra };
}

function boolParam(value) {
  return value !== null && value !== '0' && value !== 'false';
}

function b64uFromBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function readBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

function accountList(ctx, session) {
  return Object.entries(session.accounts || {})
    .filter(([id]) => id !== ctx.LEGACY_KEY)
    .map(([id, acc]) => ({
      user_id: Number(id),
      username: acc.username || '',
      avatar_urls: acc.avatar_urls || {},
    }));
}

function upstreamFailure(fail, res, fallback = 'upstream_error') {
  const payload = res.payload && typeof res.payload === 'object' ? res.payload : {};
  const first = Array.isArray(payload.errors) ? payload.errors[0] : null;
  const rawError = payload.error;
  const rawText = typeof rawError === 'string'
    ? rawError
    : (rawError && (rawError.message || rawError.code)) || '';
  const code = String((first && first.code) || rawText || fallback);
  const message = String((first && first.message) || rawText || `Upstream HTTP ${res.status}`);
  const details = first && first.params !== undefined ? first.params : payload;
  return fail(res.status || 502, code, message, details);
}

async function callXf(ctx, session, xfPath, { method = 'GET', query, body, json, rawBody, contentType } = {}, request = null) {
  const qs = encodeQuery(query).toString();
  const target = `${ctx.API_BASE}${xfPath}${qs ? `?${qs}` : ''}`;
  const transport = resolveTransport(request);
  // Scrape fallback keeps the write body and the session's stored forum cookie.
  const scrapeHere = () => scrapeCall({
    request,
    xfPath,
    query,
    site: ctx.SITE,
    method,
    body: json !== undefined ? json : (body !== undefined ? body : null),
    forumCookie: sessionForumCookie(session),
    rawBody: rawBody !== undefined ? rawBody : null,
    contentType: contentType || '',
  });
  if (!transport.rest) return scrapeHere();
  let payloadBody;
  let payloadType = null;
  if (rawBody !== undefined) {
    payloadBody = rawBody;
    payloadType = contentType || null;
  } else if (body !== undefined) {
    payloadBody = encodeQuery(body).toString();
    payloadType = 'application/x-www-form-urlencoded';
  } else if (json !== undefined) {
    payloadBody = JSON.stringify(json);
    payloadType = 'application/json';
  }

  const buildHeaders = (tokens) => {
    const headers = { 'User-Agent': ctx.UA, Accept: 'application/json' };
    if (payloadType) headers['Content-Type'] = payloadType;
    if (tokens && tokens.accessToken) headers.Authorization = `Bearer ${tokens.accessToken}`;
    else headers['XF-Api-Key'] = ctx.GUEST_KEY;
    return headers;
  };
  const send = (tokens) => vozApiFetch(target, {
    method,
    headers: buildHeaders(tokens),
    body: payloadBody && payloadBody.byteLength !== 0 ? payloadBody : (payloadBody === undefined ? undefined : payloadBody),
    redirect: 'manual',
  });

  let tokens = ctx.activeTokens(session);
  let upstream;
  try {
    upstream = await send(tokens);
  } catch (err) {
    if (transport.mode === 'auto') {
      noteRestFailure('transient', 502);
      return scrapeHere();
    }
    return { ok: false, status: 502, payload: { error: 'upstream_unreachable', detail: String(err?.message || err) } };
  }
  if (upstream.status === 401 && tokens) {
    const refreshed = await ctx.refreshTokens(tokens);
    if (refreshed) {
      tokens = refreshed;
      if (session && session.accounts[session.active]) {
        session.accounts[session.active] = { ...session.accounts[session.active], ...refreshed };
      }
      try {
        upstream = await send(tokens);
      } catch (err) {
        if (transport.mode === 'auto') {
          noteRestFailure('transient', 502);
          return scrapeHere();
        }
        return { ok: false, status: 502, payload: { error: 'upstream_unreachable', detail: String(err?.message || err) } };
      }
    }
  }
  const text = await upstream.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text.slice(0, 1000) };
  }
  if (!upstream.ok) {
    const kind = noteRestResponse(upstream.status, text);
    if (transport.mode === 'auto' && kind) {
      return scrapeHere();
    }
    return { ok: false, status: upstream.status, payload, source: 'rest' };
  }
  noteRestSuccess();
  return { ok: true, status: upstream.status, payload, source: 'rest' };
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)));
}

function parseReactionRows(html) {
  const rows = [];
  const chunks = String(html || '').split(/block-row--separated/).slice(1);
  for (const chunk of chunks) {
    const userId = /data-user-id="(\d+)"/.exec(chunk)?.[1];
    if (!userId) continue;
    const userMatch = /<a[^>]*class="[^"]*username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
      || /<a[^>]*data-user-id="\d+"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    const username = userMatch ? decodeEntities(userMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
    const reactionId = /data-reaction-id="(\d+)"/.exec(chunk)?.[1];
    const imgTag = /<img[^>]*class="[^"]*reaction-image[^"]*"[^>]*>/i.exec(chunk)?.[0] || '';
    const reactionTitle = imgTag ? decodeEntities((/alt="([^"]*)"/i.exec(imgTag) || [])[1] || '') : '';
    const avatarMatch = /<img[^>]*class="[^"]*avatar[^"]*"[^>]*src="([^"]+)"/i.exec(chunk)
      || /<img[^>]*src="([^"]*avatars[^"]*)"[^>]*>/i.exec(chunk);
    rows.push({
      user_id: Number(userId),
      username,
      reaction_id: reactionId ? Number(reactionId) : null,
      reaction_title: reactionTitle || null,
      avatar_url: avatarMatch ? decodeEntities(avatarMatch[1]) : '',
    });
  }
  return rows;
}

async function loadReactionUsers(ctx, request, postId, session = null) {
  const key = String(postId);
  const hit = REACTOR_CACHE.get(key);
  if (hit && Date.now() - hit.t < REACTOR_TTL) return hit.v;
  // Scrape mode has no session cookie on the request (app sends only a Bearer),
  // so read the reactor list through the scrape path that knows the stored cookie.
  if (!resolveTransport(request).rest) {
    const scraped = await scrapeCall({ request, xfPath: `/posts/${postId}/reactions`, site: ctx.SITE, forumCookie: sessionForumCookie(session) });
    if (scraped.ok && scraped.payload && Array.isArray(scraped.payload.users)) {
      REACTOR_CACHE.set(key, { t: Date.now(), v: scraped.payload.users });
      if (REACTOR_CACHE.size > 200) REACTOR_CACHE.delete(REACTOR_CACHE.keys().next().value);
      return scraped.payload.users;
    }
  }
  const res = await callForum(ctx, request, `/p/${encodeURIComponent(postId)}/reactions`, {
    headers: { Accept: 'text/html,application/xhtml+xml' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const users = parseReactionRows(res.text);
  REACTOR_CACHE.set(key, { t: Date.now(), v: users });
  if (REACTOR_CACHE.size > 200) REACTOR_CACHE.delete(REACTOR_CACHE.keys().next().value);
  return users;
}

export async function handleV1(request, url, ctx) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const bearer = ctx.bearerToken(request);
  let session = ctx.readSession(request);

  const keyHash = request.headers.get('x-tuivoz-key-hash') || '';
  const initialSessionToken = session ? ctx.sessionToken(session) : null;
  const persistRotated = async () => {
    // Only persist real rotations; unchanged rewrites race concurrent calls.
    if (keyHash && session && ctx.sessionToken(session) !== initialSessionToken) {
      await ctx.persistKeySession(keyHash, session);
    }
  };
  const finish = async (data, status = 200, extraHeaders = null) => {
    await persistRotated();
    const headers = new Headers(ctx.corsHeaders(request));
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    }
    if (session && bearer) headers.set('X-Voz-Session', ctx.sessionToken(session));
    return ctx.json({ ok: true, data }, { status, headers });
  };
  const fail = async (status, code, message, details) => {
    await persistRotated();
    const headers = new Headers(ctx.corsHeaders(request));
    if (session && bearer) headers.set('X-Voz-Session', ctx.sessionToken(session));
    const error = { code, message, status };
    if (details !== undefined) error.details = details;
    return ctx.json({ ok: false, error }, { status, headers });
  };
  const forward = async (xfPath, opts) => {
    const res = await callXf(ctx, session, xfPath, opts, request);
    if (!res.ok) return upstreamFailure(fail, res);
    return finish(res.payload, 200, res.source ? { 'X-TuiVoz-Source': res.source } : null);
  };
  const bodyOrFail = async () => {
    const body = await readBody(request);
    return body;
  };
  // Access token can be invalid before expiresAt (refresh rotated elsewhere);
  // retry once with a refresh instead of declaring the session expired.
  const fetchMeWithRefresh = async () => {
    let tokens = ctx.activeTokens(session);
    if (tokens?.expiresAt && tokens.expiresAt - Date.now() < 60_000) {
      const refreshed = await ctx.refreshTokens(tokens);
      if (refreshed) {
        tokens = refreshed;
        session.accounts[session.active] = { ...session.accounts[session.active], ...refreshed };
      }
    }
    let me = await ctx.fetchMe(tokens, request, session);
    if ((!me || !me.user_id) && tokens?.refreshToken) {
      const refreshed = await ctx.refreshTokens(tokens);
      if (refreshed) {
        tokens = refreshed;
        session.accounts[session.active] = { ...session.accounts[session.active], ...refreshed };
        me = await ctx.fetchMe(tokens, request, session);
      }
    }
    return { me, tokens };
  };

  if (method === 'GET' && path === '/api/v1/source') {
    const mode = resolveSourceMode(request);
    return finish({ mode, ...sourceStatus(mode) });
  }
  if (method === 'POST' && path === '/api/v1/source/reset') {
    resetSourceBreaker();
    const mode = resolveSourceMode(request);
    return finish({ mode, ...sourceStatus(mode) });
  }

  // ── Auth / config ───────────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/config') {
    const apiBaseUrl = url.origin;
    return finish({
      apiBaseUrl,
      siteUrl: ctx.SITE,
      clientId: ctx.CLIENT_ID,
      redirectUri: ctx.REDIRECT_URI,
      scopes: ctx.SCOPES,
      authorizeUrl: `${apiBaseUrl}/api/v1/auth/mobile-login`,
      directAuthorizeUrl: `${ctx.SITE}/oauth2/authorize`,
    });
  }

  if ((method === 'GET' || method === 'POST') && path === '/api/v1/auth/pkce') {
    const verifier = b64uFromBytes(crypto.getRandomValues(new Uint8Array(48)));
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return finish({
      verifier,
      challenge: b64uFromBytes(new Uint8Array(digest)),
      method: 'S256',
      state: b64uFromBytes(crypto.getRandomValues(new Uint8Array(16))),
    });
  }

  if (method === 'GET' && path === '/api/v1/auth/authorize') {
    const challenge = (url.searchParams.get('code_challenge') || '').trim();
    if (!challenge) return fail(400, 'missing_code_challenge', 'Thiếu code_challenge.');
    const params = new URLSearchParams({
      client_id: ctx.CLIENT_ID,
      redirect_uri: ctx.REDIRECT_URI,
      response_type: 'code',
      scope: url.searchParams.get('scope') || ctx.SCOPES,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: url.searchParams.get('state') || '',
    });
    return finish({
      url: `${url.origin}/api/v1/auth/mobile-login?${params.toString()}`,
      directUrl: `${ctx.SITE}/oauth2/authorize?${params.toString()}`,
      proxied: true,
    });
  }

  if (method === 'GET' && path === '/api/v1/auth/mobile-login') {
    const challenge = (url.searchParams.get('code_challenge') || '').trim();
    if (!challenge) return fail(400, 'missing_code_challenge', 'Thiếu code_challenge.');
    const params = new URLSearchParams({
      client_id: ctx.CLIENT_ID,
      redirect_uri: ctx.REDIRECT_URI,
      response_type: 'code',
      scope: url.searchParams.get('scope') || ctx.SCOPES,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: url.searchParams.get('state') || '',
    });
    const headers = new Headers(ctx.corsHeaders(request));
    headers.set('Location', `${url.origin}/forum/oauth2/authorize?${params.toString()}`);
    headers.set('Cache-Control', 'private, no-store, max-age=0');
    headers.set('Set-Cookie', `${ctx.OAUTH_MOBILE_COOKIE}=1; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`);
    return new Response(null, { status: 302, headers });
  }

  if (method === 'POST' && path === '/api/v1/auth/exchange') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    const code = String(body.code || '').trim();
    const verifier = String(body.verifier || '').trim();
    if (!code || !verifier) return fail(400, 'missing_code_or_verifier', 'Thiếu code hoặc verifier.');
    const result = await ctx.exchangeCode(code, verifier);
    if (result.error) {
      // voz's /api/oauth2/token is blocked with the rest of /api: adopt the forum
      // session the login WebView already holds (app sends it as X-Forum-Cookie).
      const forumMe = await ctx.scrapeMe(request, null);
      if (forumMe && forumMe.user_id > 0) {
        const next = session || { active: null, accounts: {} };
        if (!next.accounts[forumMe.user_id] && Object.keys(next.accounts).length >= ctx.MAX_ACCOUNTS) {
          return fail(400, 'too_many_accounts', `Tối đa ${ctx.MAX_ACCOUNTS} tài khoản.`);
        }
        ctx.upsertAccount(next, forumMe.user_id, { forumOnly: true, forumCookie: forumCookieHeader(request) }, forumMe);
        next.active = String(forumMe.user_id);
        session = next;
        return finish(
          { token: ctx.sessionToken(next), me: forumMe, accounts: accountList(ctx, next), forumSession: true },
          200,
          ctx.sessionFitsCookie(next) ? { 'Set-Cookie': ctx.sessionCookie(next) } : null,
        );
      }
      return fail(400, result.error, 'Đổi code lấy token thất bại.', result.detail);
    }
    const me = await ctx.fetchMe(result.tokens, request, null);
    if (!me || !me.user_id) return fail(400, 'exchange_failed', 'Không đọc được thông tin tài khoản sau khi đổi token.');
    const next = session || { active: null, accounts: {} };
    if (!next.accounts[me.user_id] && Object.keys(next.accounts).length >= ctx.MAX_ACCOUNTS) {
      return fail(400, 'too_many_accounts', `Tối đa ${ctx.MAX_ACCOUNTS} tài khoản.`);
    }
    ctx.upsertAccount(next, me.user_id, result.tokens, me);
    next.active = String(me.user_id);
    if (!ctx.sessionFitsCookie(next)) return fail(400, 'too_many_accounts', 'Cookie phiên đầy — hãy đăng xuất bớt tài khoản.');
    session = next;
    return finish(
      { token: ctx.sessionToken(next), me, accounts: accountList(ctx, next) },
      200,
      { 'Set-Cookie': ctx.sessionCookie(next) }
    );
  }

  if (method === 'GET' && path === '/api/v1/auth/status') {
    if (!session) {
      // Forum-only login (via /forum/login/): no OAuth session, xf_* cookies only.
      const forumMe = await ctx.fetchMe(null, request, null);
      if (forumMe && forumMe.user_id > 0) return finish({ loggedIn: true, me: forumMe, accounts: [] });
      return finish({ loggedIn: false, me: null, accounts: [] });
    }
    const { me, tokens } = await fetchMeWithRefresh();
    if (me && me.user_id > 0 && session.active === ctx.LEGACY_KEY) {
      ctx.upsertAccount(session, me.user_id, tokens, me);
    } else if (me && me.user_id > 0 && session.accounts[session.active]) {
      session.accounts[session.active] = { ...session.accounts[session.active], ...ctx.slimIdentity(me) };
    }
    const data = { loggedIn: !!me && me.user_id > 0, me, accounts: accountList(ctx, session) };
    if (bearer && !keyHash) data.token = ctx.sessionToken(session);
    const extra = ctx.sessionFitsCookie(session) ? { 'Set-Cookie': ctx.sessionCookie(session) } : null;
    return finish(data, 200, extra);
  }

  // Web-only: Muse key management from the login cookie for /connect-muse.
  // Bearer auth is refused here so a leaked key/token can't re-mint itself,
  // and the custom header forces a CORS preflight for cross-site callers.
  const cookieAuthForKeyPage = async () => {
    if (bearer) return { error: fail(400, 'cookie_login_required', 'Endpoint này chỉ dùng phiên đăng nhập web (cookie), không nhận Bearer token.') };
    if (request.headers.get('x-tuivoz-token-page') !== '1') {
      return { error: fail(400, 'missing_token_page_header', 'Thiếu header X-TuiVoz-Token-Page: 1.') };
    }
    const cookieSession = ctx.decodeSession(ctx.getCookie(request, ctx.SESSION_COOKIE));
    if (!cookieSession) return { error: fail(401, 'login_required', 'Chưa đăng nhập TuiVoz trên trình duyệt này.') };
    session = cookieSession;
    const { me, tokens } = await fetchMeWithRefresh();
    if (!me || !me.user_id) return { error: fail(401, 'account_expired', 'Phiên đăng nhập đã hết hạn — hãy đăng nhập lại TuiVoz rồi quay lại trang này.') };
    if (session.active === ctx.LEGACY_KEY) ctx.upsertAccount(session, me.user_id, tokens, me);
    const extra = ctx.sessionFitsCookie(session) ? { 'Set-Cookie': ctx.sessionCookie(session) } : null;
    return { me, extra };
  };

  if (method === 'GET' && path === '/api/v1/auth/token') {
    const auth = await cookieAuthForKeyPage();
    if (auth.error) return auth.error;
    if (ctx.keyStoreConfigured()) {
      // Stable-key mode: never auto-create on page load (would rotate the
      // key Muse already holds); creation is the explicit POST below.
      return finish({
        token: null,
        stable: true,
        has_key: await ctx.hasStableKey(auth.me.user_id),
        me: auth.me,
        accounts: accountList(ctx, session),
      }, 200, auth.extra);
    }
    return finish({ token: ctx.sessionToken(session), stable: false, me: auth.me, accounts: accountList(ctx, session) }, 200, auth.extra);
  }

  if (method === 'POST' && path === '/api/v1/auth/key') {
    const auth = await cookieAuthForKeyPage();
    if (auth.error) return auth.error;
    if (!ctx.keyStoreConfigured()) {
      return fail(501, 'key_store_unconfigured', 'Server chưa cấu hình kho lưu trữ cho API key ổn định.');
    }
    let key = null;
    let createError = '';
    try {
      key = await ctx.createStableKey(session, auth.me, { forumCookie: forumCookieHeader(request) });
    } catch (err) {
      createError = String(err?.message || err);
    }
    if (!key) {
      return fail(502, 'key_create_failed', 'Không tạo được API key — kho lưu trữ phía server đang lỗi.', createError ? { reason: createError } : undefined);
    }
    return finish({ token: key, stable: true, has_key: true, me: auth.me }, 200, auth.extra);
  }

  if (method === 'POST' && path === '/api/v1/auth/key/revoke') {
    const auth = await cookieAuthForKeyPage();
    if (auth.error) return auth.error;
    const revoked = await ctx.revokeStableKey(auth.me.user_id).catch(() => false);
    return finish({ revoked, stable: ctx.keyStoreConfigured(), has_key: false, me: auth.me }, 200, auth.extra);
  }

  if (method === 'POST' && path === '/api/v1/auth/switch') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    const key = String(body.user_id || '');
    if (!session || !session.accounts[key]) return fail(404, 'account_not_found', 'Không tìm thấy tài khoản trong phiên.');
    session.active = key;
    let tokens = session.accounts[key];
    if (tokens.expiresAt && tokens.expiresAt - Date.now() < 60_000) {
      const refreshed = await ctx.refreshTokens(tokens);
      if (refreshed) {
        tokens = { ...session.accounts[key], ...refreshed };
        session.accounts[key] = tokens;
      }
    }
    const me = await ctx.fetchMe(tokens, request, session);
    if (!me || !me.user_id) return fail(401, 'account_expired', 'Phiên tài khoản này đã hết hạn — cần đăng nhập lại.');
    session.accounts[key] = { ...session.accounts[key], ...ctx.slimIdentity(me) };
    const data = { token: ctx.sessionToken(session), me, accounts: accountList(ctx, session) };
    const extra = ctx.sessionFitsCookie(session) ? { 'Set-Cookie': ctx.sessionCookie(session) } : null;
    return finish(data, 200, extra);
  }

  if (method === 'POST' && path === '/api/v1/auth/logout') {
    const body = (await bodyOrFail()) || {};
    const revoke = async (tokens) => {
      if (!tokens || !tokens.refreshToken) return;
      try {
        await vozApiFetch(`${ctx.API_BASE}/oauth2/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': ctx.UA },
          body: new URLSearchParams({
            client_id: ctx.CLIENT_ID,
            token: tokens.refreshToken,
            token_type_hint: 'refresh_token',
          }),
        });
      } catch {
        // revoke is best-effort; the local session is dropped regardless
      }
    };
    const key = body && body.user_id ? String(body.user_id) : null;
    if (key) {
      if (!session || !session.accounts[key]) return fail(404, 'account_not_found', 'Không tìm thấy tài khoản trong phiên.');
      await revoke(session.accounts[key]);
      delete session.accounts[key];
      if (session.active === key) session.active = Object.keys(session.accounts)[0] || null;
      if (!session.active) {
        session = null;
        return finish({ loggedOut: true }, 200, { 'Set-Cookie': ctx.sessionCookie(null, 0) });
      }
      const data = { loggedOut: false, active: session.active, accounts: accountList(ctx, session) };
      if (bearer && !keyHash) data.token = ctx.sessionToken(session);
      const extra = ctx.sessionFitsCookie(session) ? { 'Set-Cookie': ctx.sessionCookie(session) } : null;
      return finish(data, 200, extra);
    }
    if (session) {
      for (const acc of Object.values(session.accounts)) await revoke(acc);
    }
    session = null;
    return finish({ loggedOut: true }, 200, { 'Set-Cookie': ctx.sessionCookie(null, 0) });
  }

  // ── Catalogs / public reads ─────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/me') return forward('/me/');
  if (method === 'GET' && path === '/api/v1/nodes') return forward('/nodes/');
  if (method === 'GET' && path === '/api/v1/stats') return forward('/stats');
  if (method === 'GET' && path === '/api/v1/reactions') return forward('/voz/reactions');
  if (method === 'GET' && path === '/api/v1/smilies') return forward('/voz/smilies');
  if (method === 'GET' && path === '/api/v1/app-config') return forward('/voz/app-config');
  if (method === 'GET' && path === '/api/v1/warnings') return forward('/voz/warnings');

  let m;
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/forums\/(\d+)$/))) {
    return forward(`/forums/${m[1]}/`);
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/forums\/(\d+)\/threads$/))) {
    return forward(`/forums/${m[1]}/threads`, { query: queryFromUrl(url) });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/search-forums\/(\d+)$/))) {
    return forward(`/search-forums/${m[1]}/`);
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/search-forums\/(\d+)\/threads$/))) {
    return forward(`/search-forums/${m[1]}/threads`, { query: queryFromUrl(url) });
  }

  // ── Threads ─────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/threads') {
    return forward('/threads/', { query: queryFromUrl(url, { order: url.searchParams.get('order') || 'post_date' }) });
  }
  if (method === 'POST' && path === '/api/v1/threads') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/threads/', { method: 'POST', body });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/threads\/(\d+)\/meta$/))) {
    return forward(`/threads/${m[1]}/`);
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/threads\/(\d+)\/posts$/))) {
    return forward(`/threads/${m[1]}/posts`, { query: queryFromUrl(url) });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/threads\/(\d+)$/))) {
    return forward(`/threads/${m[1]}/`, { query: queryFromUrl(url, { with_posts: 'true' }) });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/threads\/(\d+)$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/threads/${m[1]}/`, { method: 'POST', body });
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/v1\/threads\/(\d+)$/))) {
    const query = queryFromUrl(url);
    for (const key of ['starter_alert', 'hard_delete']) {
      if (url.searchParams.has(key)) query[key] = boolParam(url.searchParams.get(key));
    }
    return forward(`/threads/${m[1]}/`, { method: 'DELETE', query });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/threads\/(\d+)\/move$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/threads/${m[1]}/move`, { method: 'POST', body: { target_node_id: body.target_node_id, starter_alert: body.starter_alert } });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/threads\/(\d+)\/mark-read$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/threads/${m[1]}/mark-read`, { method: 'POST', body: { date: body.date } });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/threads\/(\d+)\/watch$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    const watch = body.state ? body.state === 'watch' : !!body.watch;
    return forward(`/voz/threads/${m[1]}/watch`, { method: 'POST', body: { state: watch ? 'watch' : 'unwatch' } });
  }

  // ── Posts ───────────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/v1/posts') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/posts/', { method: 'POST', body });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/posts\/(\d+)\/reactions$/))) {
    try {
      const users = await loadReactionUsers(ctx, request, m[1], session);
      return finish({ post_id: Number(m[1]), users });
    } catch (err) {
      return fail(502, 'reactions_unavailable', `Không tải được danh sách cảm xúc: ${err?.message || err}`);
    }
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/posts\/(\d+)$/))) {
    return forward(`/posts/${m[1]}/`);
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/posts\/(\d+)$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/posts/${m[1]}/`, { method: 'POST', body });
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/v1\/posts\/(\d+)$/))) {
    return forward(`/posts/${m[1]}/`, { method: 'DELETE', query: queryFromUrl(url) });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/posts\/(\d+)\/react$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/posts/${m[1]}/react`, { method: 'POST', body: { reaction_id: body.reaction_id } });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/posts\/(\d+)\/bookmark$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    const bookmark = body.state ? body.state === 'bookmark' : !!body.bookmark;
    return forward(`/voz/posts/${m[1]}/bookmark`, { method: 'POST', body: { state: bookmark ? 'bookmark' : 'unbookmark' } });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/posts\/(\d+)\/report$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/voz/posts/${m[1]}/report`, { method: 'POST', body: { message: body.message } });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/posts\/(\d+)\/warn$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/voz/posts/${m[1]}/warn`, { method: 'POST', body: { warning_definition_id: body.warning_definition_id } });
  }

  // ── Lists ───────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/bookmarks') return forward('/voz/bookmarks', { query: queryFromUrl(url) });
  if (method === 'GET' && path === '/api/v1/watched') return forward('/voz/watched-threads', { query: queryFromUrl(url) });

  // ── Attachments ─────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/v1/attachments/key') {
    const body = (await bodyOrFail()) || {};
    const context = body.context && typeof body.context === 'object' ? body.context : body;
    const payload = { type: body.type || 'post' };
    for (const key of ['thread_id', 'post_id', 'node_id']) {
      if (context[key] !== undefined && context[key] !== null && context[key] !== '') {
        payload[`context[${key}]`] = context[key];
      }
    }
    return forward('/attachments/new-key', { method: 'POST', body: payload });
  }
  if (method === 'POST' && path === '/api/v1/attachments') {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.startsWith('multipart/form-data')) {
      return fail(400, 'invalid_content_type', 'Cần multipart/form-data (key + attachment).');
    }
    const rawBody = await request.arrayBuffer();
    const res = await callXf(ctx, session, '/attachments', { method: 'POST', rawBody, contentType }, request);
    if (!res.ok) return upstreamFailure(fail, res);
    return finish(res.payload);
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/attachments\/(\d+)$/))) {
    return forward(`/attachments/${m[1]}/`);
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/v1\/attachments\/(\d+)$/))) {
    return forward(`/attachments/${m[1]}/`, { method: 'DELETE', query: { key: url.searchParams.get('key') || undefined } });
  }

  // ── Conversations / DM ──────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/conversations') {
    const query = queryFromUrl(url);
    if (url.searchParams.has('unread')) query.unread = boolParam(url.searchParams.get('unread'));
    return forward('/conversations/', { query });
  }
  if (method === 'POST' && path === '/api/v1/conversations') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/conversations/', { method: 'POST', body });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/conversations\/(\d+)\/messages$/))) {
    return forward(`/conversations/${m[1]}/messages`, { query: queryFromUrl(url) });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/conversations\/(\d+)\/mark-read$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/conversations/${m[1]}/mark-read`, { method: 'POST', body: { date: body.date } });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/conversations\/(\d+)$/))) {
    return forward(`/conversations/${m[1]}/`, { query: queryFromUrl(url, { with_messages: 'true' }) });
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/v1\/conversations\/(\d+)$/))) {
    return forward(`/conversations/${m[1]}/`, { method: 'DELETE' });
  }
  if (method === 'POST' && path === '/api/v1/conversation-messages') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/conversation-messages/', { method: 'POST', body });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/conversation-messages\/(\d+)$/))) {
    return forward(`/conversation-messages/${m[1]}/`);
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/conversation-messages\/(\d+)$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/conversation-messages/${m[1]}/`, { method: 'POST', body: { message: body.message } });
  }

  // ── Alerts ──────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/alerts') {
    const query = queryFromUrl(url);
    if (url.searchParams.has('unread')) query.unread = boolParam(url.searchParams.get('unread'));
    return forward('/alerts/', { query });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/alerts\/(\d+)$/))) {
    return forward(`/alerts/${m[1]}/`);
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/alerts\/(\d+)\/mark$/))) {
    const body = (await bodyOrFail()) || {};
    const read = body.read === undefined ? !body.unread : !!body.read;
    return forward(`/alerts/${m[1]}/mark`, { method: 'POST', body: read ? { read: true } : { unread: true } });
  }

  // ── Users / profile wall ────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/users/find') {
    return forward('/users/find-name', { query: { username: url.searchParams.get('username') || '' } });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/users\/(\d+)$/))) {
    return forward(`/users/${m[1]}/`);
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/users\/(\d+)\/profile-posts$/))) {
    return forward(`/users/${m[1]}/profile-posts`, { query: queryFromUrl(url) });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/users\/(\d+)\/profile-posts$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/profile-posts/', { method: 'POST', body: { user_id: m[1], message: body.message } });
  }
  if (method === 'POST' && path === '/api/v1/profile-posts') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/profile-posts/', { method: 'POST', body: { user_id: body.user_id, message: body.message } });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/profile-posts\/(\d+)\/comments$/))) {
    return forward(`/profile-posts/${m[1]}/comments`, { query: queryFromUrl(url) });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/profile-posts\/(\d+)\/comments$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/profile-post-comments/', { method: 'POST', body: { profile_post_id: m[1], message: body.message } });
  }
  if (method === 'POST' && path === '/api/v1/profile-post-comments') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/profile-post-comments/', { method: 'POST', body });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/profile-posts\/(\d+)$/))) {
    return forward(`/profile-posts/${m[1]}/`, { query: queryFromUrl(url, { with_comments: 1 }) });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/profile-post-comments\/(\d+)$/))) {
    return forward(`/profile-post-comments/${m[1]}/`);
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/v1\/profile-posts\/(\d+)$/))) {
    return forward(`/profile-posts/${m[1]}/`, { method: 'DELETE' });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/profile-posts\/(\d+)\/react$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/profile-posts/${m[1]}/react`, { method: 'POST', body: { reaction_id: body.reaction_id } });
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/v1\/profile-post-comments\/(\d+)$/))) {
    return forward(`/profile-post-comments/${m[1]}/`, { method: 'DELETE' });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/profile-post-comments\/(\d+)\/react$/))) {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward(`/profile-post-comments/${m[1]}/react`, { method: 'POST', body: { reaction_id: body.reaction_id } });
  }

  // ── Search ──────────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/v1/search') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/search/', {
      method: 'POST',
      body: {
        search_type: 'post',
        order: 'date',
        ...body,
      },
    });
  }
  if (method === 'POST' && path === '/api/v1/search/member') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/search/member', { method: 'POST', body });
  }
  if (method === 'POST' && (m = path.match(/^\/api\/v1\/search\/(\d+)\/older$/))) {
    const body = (await bodyOrFail()) || {};
    return forward(`/search/${m[1]}/older`, { method: 'POST', body: { search_id: m[1], before: body.before } });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/v1\/search\/(\d+)$/))) {
    return forward(`/search/${m[1]}/`, { query: queryFromUrl(url) });
  }

  // ── Analytics ───────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/v1/signals') {
    const body = await bodyOrFail();
    if (!body) return fail(400, 'invalid_body', 'JSON body không hợp lệ.');
    return forward('/voz/signals', { method: 'POST', json: { events: body.events || [] } });
  }

  // ── Forum proxy helpers (web-only features via TuiVoz) ──────────────
  if (method === 'GET' && path === '/api/v1/forum/login-url') {
    return finish({
      url: `${url.origin}/forum/login/`,
      proxied: true,
      note: 'Open in WebView, then send xf_* cookies via Cookie or X-Forum-Cookie header to v1 forum/push/support endpoints.',
    });
  }
  if (method === 'GET' && path === '/api/v1/forum/search-url') {
    return finish({ url: `${url.origin}/forum/search/`, proxied: true });
  }
  if ((method === 'GET' || method === 'POST') && path === '/api/v1/forum/keep-alive') {
    // Upstream requires POST (GET returns 405); accept GET as an alias.
    const res = await callForum(ctx, request, '/login/keep-alive', {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    const hasSession = hasForumSession(request);
    if (!res.ok) {
      return fail(res.status || 502, 'forum_keepalive_failed', 'Không gọi được keep-alive voz.', { hasForumSession: hasSession });
    }
    return finish({ ok: true, status: res.status, hasForumSession: hasSession });
  }
  if (method === 'GET' && path === '/api/v1/forum/session') {
    const res = await callForum(ctx, request, '/index.php');
    if (!res.ok) return fail(res.status || 502, 'forum_unreachable', 'Không tải được trang forum voz.');
    const cfg = parsePushConfig(res.text);
    return finish({
      loggedIn: cfg.loggedIn,
      userId: cfg.userId,
      csrf: cfg.csrf,
      hasForumSession: hasForumSession(request),
    });
  }
  if (method === 'GET' && path === '/api/v1/push/config') {
    const res = await callForum(ctx, request, '/index.php');
    if (!res.ok) return fail(res.status || 502, 'forum_unreachable', 'Không tải được trang forum voz.');
    const cfg = parsePushConfig(res.text);
    return finish({ ...cfg, hasForumSession: hasForumSession(request) });
  }
  if ((method === 'POST' || method === 'DELETE') && path === '/api/v1/push/subscription') {
    const queryBody = method === 'DELETE' ? queryFromUrl(url) : {};
    const body = { ...queryBody, ...((await bodyOrFail()) || {}) };
    const endpoint = String(body.endpoint || '').trim();
    if (!endpoint) return fail(400, 'missing_endpoint', 'Thiếu endpoint của push subscription.');
    let cfg = null;
    if (!body._xfToken) {
      const page = await callForum(ctx, request, '/index.php');
      if (!page.ok) return fail(page.status || 502, 'forum_unreachable', 'Không tải được trang forum voz.');
      cfg = parsePushConfig(page.text);
    }
    const csrf = body._xfToken || cfg.csrf;
    if (!csrf) return fail(401, 'forum_login_required', 'Cần đăng nhập forum voz qua /forum/login/ và gửi cookie xf_*.', { loginUrl: `${url.origin}/forum/login/` });
    if (cfg && !cfg.loggedIn) {
      return fail(401, 'forum_login_required', 'Cookie forum chưa đăng nhập (userId=0).', { loginUrl: `${url.origin}/forum/login/` });
    }
    const unsubscribe = method === 'DELETE'
      || body.unsubscribed === true
      || body.unsubscribed === 1
      || body.unsubscribed === '1'
      || body.unsubscribed === 'true';
    const res = await callForum(ctx, request, '/index.php?misc/update-push-subscription', {
      method: 'POST',
      body: {
        endpoint,
        key: body.key || '',
        token: body.token || '',
        encoding: body.encoding || 'aesgcm',
        unsubscribed: unsubscribe ? '1' : '0',
        _xfToken: csrf,
        _xfResponseType: 'json',
      },
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
    });
    if (!res.ok || (res.payload && res.payload.status === 'error')) {
      return fail(res.status || 502, 'push_upstream', 'voz từ chối cập nhật push subscription.', res.payload || res.text.slice(0, 300));
    }
    return finish({ ok: true, status: res.status, payload: res.payload, raw: res.payload ? undefined : res.text.slice(0, 300) });
  }
  if (method === 'POST' && path === '/api/v1/support/beacon') {
    const body = (await bodyOrFail()) || {};
    const device = body.device === 'm' ? 'm' : 'd';
    const nonce = Math.random().toString(36).slice(2);
    const res = await callForum(ctx, request, `/xfmg.php?s=${device}:u:p1b0r1e0&n=${encodeURIComponent(nonce)}`, { method: 'GET' });
    return finish({ ok: res.ok, status: res.status, guest: !hasForumSession(request) });
  }
  if (method === 'POST' && path === '/api/v1/support/sam-telemetry') {
    const page = await callForum(ctx, request, '/');
    if (!page.ok) return fail(page.status || 502, 'forum_unreachable', 'Không tải được trang chủ voz.');
    if (!/data-logged-in="true"/.test(page.text)) {
      return fail(401, 'forum_login_required', 'Cần đăng nhập forum voz qua /forum/login/ và gửi cookie xf_*.', { loginUrl: `${url.origin}/forum/login/` });
    }
    const csrf = (page.text.match(/csrf:\s*'([^']+)'/) || [])[1];
    if (!csrf) return fail(502, 'csrf_missing', 'Không lấy được CSRF token từ trang voz.');
    const xfr = (page.text.match(/window\._xfr\s*=\s*"([^"]+)"/) || [])[1] || null;
    const items = parseAdItems(page.text);
    const results = [];
    for (const item of items) {
      const res = await callForum(ctx, request, `/index.php?sam-item/${encodeURIComponent(item.id)}/track-view`, {
        method: 'POST',
        json: {
          position_id: item.position,
          _xfResponseType: 'json',
          _xfWithData: 1,
          _xfRequestUri: '/',
          _xfToken: csrf,
        },
        headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
      });
      results.push({ id: item.id, position: item.position, ok: res.ok, status: res.status });
    }
    let extra = null;
    let xfLs = null;
    if (xfr) {
      const current = cookieValue(request, 'xf_ls');
      const list = current ? current.split('_') : [];
      if (list[list.length - 1] !== xfr) list.push(xfr);
      xfLs = list.slice(-10).join('_');
      extra = { 'Set-Cookie': `xf_ls=${xfLs}; Path=/; Max-Age=172800; SameSite=Lax; Secure` };
    }
    return finish({
      loggedIn: true,
      items: items.length,
      tracked: results.filter((item) => item.ok).length,
      results,
      xfr,
      xfLs,
    }, 200, extra);
  }

  // ── Media helpers (JSON) ────────────────────────────────────────────
  if (method === 'GET' && path === '/api/v1/douyin') {
    const id = await ctx.resolveDouyinVideoId(url.searchParams.get('url') || '');
    if (!id) return fail(404, 'douyin_unresolved', 'Không tìm thấy video Douyin.');
    return finish({
      id,
      embed: `https://open.douyin.com/player/video?vid=${id}&autoplay=0`,
      page: `https://www.douyin.com/video/${id}`,
    });
  }

  if (method === 'GET' && path === '/api/v1/oembed') {
    const site = (url.searchParams.get('site') || '').toLowerCase();
    const key = url.searchParams.get('key') || '';
    const target = ctx.OEMBED_TARGETS[site];
    if (!target || !/^[\w-]{3,32}$/.test(key)) return fail(400, 'unsupported_oembed', 'Nhà cung cấp hoặc key không hợp lệ.');
    let upstream;
    try {
      upstream = await fetch(target(key), { headers: { Accept: 'application/json', 'User-Agent': ctx.UA } });
    } catch {
      return fail(502, 'oembed_unreachable', 'Không kết nối được nhà cung cấp oEmbed.');
    }
    const text = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return fail(502, 'oembed_bad_response', 'oEmbed trả về dữ liệu không hợp lệ.');
    }
    return finish({
      provider: String(payload.provider_name || site),
      type: String(payload.type || ''),
      title: String(payload.title || '').slice(0, 300),
      url: String(payload.url || ''),
      thumbnail_url: String(payload.thumbnail_url || ''),
      width: Number(payload.width) || 0,
      height: Number(payload.height) || 0,
      web_page: String(payload.web_page || ''),
    }, upstream.ok ? 200 : upstream.status);
  }

  if (method === 'GET' && path.startsWith('/api/v1/imgur/')) {
    const sub = path.replace('/api/v1/imgur', '');
    let upstream;
    try {
      upstream = await fetch(`https://api.imgur.com/3${sub}`, {
        headers: { Authorization: `Client-ID ${ctx.IMGBUR_CLIENT_ID}`, Accept: 'application/json' },
      });
    } catch {
      return fail(502, 'imgur_unreachable', 'Không kết nối được imgur.');
    }
    const text = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return fail(502, 'imgur_bad_response', 'imgur trả về dữ liệu không hợp lệ.');
    }
    if (!upstream.ok) return fail(upstream.status, 'imgur_error', 'imgur trả về lỗi.', payload);
    return finish(payload);
  }

  if (method === 'POST' && path === '/api/v1/pik/upload') {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.startsWith('multipart/form-data')) {
      return fail(400, 'invalid_content_type', 'Cần multipart/form-data.');
    }
    let upstream;
    try {
      const rawBody = await request.arrayBuffer();
      upstream = await fetch('https://pik.vn/api/upload', {
        method: 'POST',
        headers: { 'User-Agent': ctx.UA, Accept: 'application/json', 'Content-Type': contentType },
        body: rawBody,
      });
    } catch {
      return fail(502, 'pik_unreachable', 'Không kết nối được pik.vn.');
    }
    const text = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text.slice(0, 300) || `pik.vn trả về HTTP ${upstream.status}.` };
    }
    if (!upstream.ok || !payload.url) return fail(upstream.status || 502, 'pik_upload_failed', 'Tải ảnh lên pik.vn thất bại.', payload);
    return finish(payload);
  }

  return fail(404, 'not_found', `Không có endpoint ${method} ${path}.`);
}
