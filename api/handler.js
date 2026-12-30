/** voz.vn API proxy + OAuth2 (Node runtime; voz /api goes over HTTP/2 via _vozapi). */

import { resolveTransport, noteRestSuccess, noteRestResponse, noteRestFailure, scrapeCall, sourceHeaders } from './_source.js';
import { h2Fetch, vozApiFetch } from './_vozapi.js';
import { hasForumSession, fetchAttachment } from './_scrape.js';
import {
  isStableKey, resolveStableKey, persistKeySession, readKeyForumCookie,
  keyStoreConfigured, createStableKey, revokeStableKey, hasStableKey,
} from './_keys.js';

// Heavy handlers (_v1 58 KB, _mcp 29 KB, _openapi 14 KB) load on demand so plain proxy /
// scrape requests don't parse them; each route that needs one awaits its import.
const loadV1 = () => import('./_v1.js');
const loadMcp = () => import('./_mcp.js');
const loadOpenApi = () => import('./_openapi.js');

const SITE = 'https://voz.vn';
const API_BASE = `${SITE}/api`;
const GUEST_KEY = '5tYQHu6ETKPFQ4W-fQGd_78ttL1LyZpD';
const CLIENT_ID = '2424906941304717';
// imgur Client-ID for the sticker importer; fixed server-side.
const IMGBUR_CLIENT_ID = '66850c248e91c93';
const REDIRECT_URI = 'vozma26://oauth';
const UA = 'VOZ/MA26';
// All scopes the official app requests; new ones need re-login.
const SCOPES = [
  'thread:read',
  'thread:write',
  'node:read',
  'alert:read',
  'conversation:read',
  'conversation:write',
  'user:read',
  'user:write',
  'profile_post:read',
  'profile_post:write',
  'search:read',
  'search:write',
  'attachment:read',
  'attachment:write',
  'attachment:delete',
].join(' ');

const SESSION_COOKIE = 'voz_session';
const SESSION_MAX_AGE = 60 * 60 * 24 * 30;
// Mobile OAuth login through /forum proxy keeps vozma26:// redirect for Android.
const OAUTH_MOBILE_COOKIE = 'tuivoz_oauth_mobile';

// Server-side image cache: avatars are immutable per URL, avoids re-hitting data.voz.vn.
const IMAGE_CACHE = new Map();
const IMAGE_CACHE_TTL = 6 * 60 * 60 * 1000; // 6h
const IMAGE_CACHE_MAX = 500;

// Server-side oEmbed targets for [MEDIA=<site>] embeds.
const OEMBED_TARGETS = {
  flickr: (key) => `https://www.flickr.com/services/oembed/?url=${encodeURIComponent(`https://flic.kr/p/${key}`)}&format=json`,
};

// Douyin share links: the aweme id hides behind redirects; no CORS.
const DOUYIN_SHORT_HOSTS = ['v.douyin.com'];
const DOUYIN_MEDIA_HOSTS = ['www.douyin.com', 'douyin.com', 'www.iesdouyin.com', 'iesdouyin.com'];
const DOUYIN_VIDEO_ID = /\/(?:share\/)?video\/(\d{6,25})(?:[/?#]|$)/;
const DOUYIN_SHORT_CODE = /^\/[\w-]{4,32}\/?$/;
const DOUYIN_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// Returns the aweme id from a share URL or bare numeric id.
async function resolveDouyinVideoId(raw) {
  if (/^\d{6,25}$/.test(raw)) return raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const direct = url.pathname.match(DOUYIN_VIDEO_ID);
  if (DOUYIN_MEDIA_HOSTS.includes(url.hostname) && direct) return direct[1];
  if (!DOUYIN_SHORT_HOSTS.includes(url.hostname) || !DOUYIN_SHORT_CODE.test(url.pathname)) return null;
  // redirect:'manual' isn't portable, so hops are walked and capped.
  let next = url.href;
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try {
      res = await fetch(next, { headers: { 'User-Agent': DOUYIN_UA, Accept: 'text/html,*/*' }, redirect: 'manual' });
    } catch {
      return null;
    }
    const location = res.headers.get('location');
    if (location) {
      try {
        next = new URL(location, next).href;
      } catch {
        return null;
      }
      const match = next.match(DOUYIN_VIDEO_ID);
      if (match) return match[1];
      continue;
    }
    if (!res.ok) return null;
    // Some links serve HTML instead of redirecting; id is inside.
    const html = (await res.text()).slice(0, 200_000);
    const match = html.match(/"aweme_id"\s*:\s*"(\d{6,25})"/) || html.match(DOUYIN_VIDEO_ID);
    return match ? match[1] : null;
  }
  return null;
}

const encoder = new TextEncoder();

function b64uEncode(str) {
  const bytes = encoder.encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function getCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function sessionCookie(session, maxAge = SESSION_MAX_AGE) {
  const value = session ? b64uEncode(JSON.stringify(session)) : '';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function sessionToken(session) {
  return session ? b64uEncode(JSON.stringify(session)) : null;
}

function bearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (match) return match[1].trim();
  return (request.headers.get('x-voz-session') || '').trim() || null;
}

function decodeSession(raw) {
  if (!raw) return null;
  try {
    const session = migrateLegacy(JSON.parse(b64uDecode(raw)));
    if (!session || !session.accounts || !session.accounts[session.active]) return null;
    return session;
  } catch {
    return null;
  }
}

// ── Multi-account session ─────────────────────────────────────────────
// Cookie shape: { active: "<userId>", accounts: { "<userId>": tokens+identity } }
// Legacy single-account cookies ({ accessToken, ... }) are migrated on the
// fly: stored under the synthetic "_legacy" key until fetchMe tells us the
// real user id, at which point they are re-keyed.

const LEGACY_KEY = '_legacy';
const MAX_ACCOUNTS = 8;
// Browsers silently drop oversized cookies; stay well under the 4KB limit.
const COOKIE_SIZE_LIMIT = 3800;

function migrateLegacy(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.accounts && typeof parsed.accounts === 'object') return parsed;
  if (!parsed.accessToken) return null;
  return { active: LEGACY_KEY, accounts: { [LEGACY_KEY]: parsed } };
}

function readSession(request) {
  const token = bearerToken(request);
  if (token) {
    const fromToken = decodeSession(token);
    if (fromToken) return fromToken;
  }
  return decodeSession(getCookie(request, SESSION_COOKIE));
}

function activeTokens(session) {
  return session?.accounts?.[session.active] || null;
}

// Trimmed identity cached per account so the switcher renders without
// extra API calls. Only small avatars: keeps the cookie small.
function slimIdentity(user) {
  if (!user) return {};
  return {
    username: user.username || '',
    avatar_urls: { s: user.avatar_urls?.s || '', m: user.avatar_urls?.m || '' },
  };
}

function upsertAccount(session, userId, tokens, user) {
  if (!session) session = { active: null, accounts: {} };
  const key = String(userId);
  const existing = session.accounts[key] || {};
  session.accounts[key] = {
    ...tokens,
    ...(tokens.refreshToken ? {} : { refreshToken: existing.refreshToken || '' }),
    ...slimIdentity(user),
  };
  // Legacy migration: the tokens being replaced belong to the same person.
  if (session.accounts[LEGACY_KEY] && key !== LEGACY_KEY) delete session.accounts[LEGACY_KEY];
  if (session.active === LEGACY_KEY) session.active = key;
  return session;
}

// Cookie too big → refuse to add; rotating out arbitrary accounts would be worse.
function sessionFitsCookie(session) {
  try {
    return JSON.stringify(session).length <= COOKIE_SIZE_LIMIT;
  } catch {
    return false;
  }
}

function json(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'private, no-store, max-age=0');
  return new Response(JSON.stringify(data), { ...init, headers });
}

function corsHeaders(request) {
  const origin = request.headers.get('origin') || '';
  // ACAO only when origin is the request host, the site itself, or localhost.
  let originUrl = null;
  try {
    originUrl = origin ? new URL(origin) : null;
  } catch {
    originUrl = null;
  }
  const sameHost = originUrl !== null
    && (originUrl.protocol === 'https:' || originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1')
    && originUrl.host === request.headers.get('host');
  const allowed = origin === SITE || sameHost
    || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': allowed ? origin : SITE,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-Voz-Session, X-Forum-Cookie, X-TuiVoz-Source',
    'Access-Control-Expose-Headers': 'X-Voz-Session, X-TuiVoz-Source, X-TuiVoz-Rest-Retry-After',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function normaliseTokenResponse(payload, previous) {
  if (!payload || !payload.access_token) return null;
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || (previous && previous.refreshToken) || '',
    expiresAt: Date.now() + (Number(payload.expires_in) || 3600) * 1000,
    scope: payload.scope || (previous && previous.scope) || SCOPES,
    tokenType: payload.token_type || 'Bearer',
    obtainedAt: new Date().toISOString(),
  };
}

async function tokenRequest(params) {
  const res = await vozApiFetch(`${API_BASE}/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
      Accept: 'application/json',
    },
    body: new URLSearchParams(params),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  return { ok: res.ok, status: res.status, payload, text };
}

async function exchangeCode(code, verifier) {
  const { ok, status, payload, text } = await tokenRequest({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
  });
  if (!ok) return { error: 'exchange_failed', status, detail: text.slice(0, 400) };
  const tokens = normaliseTokenResponse(payload);
  if (!tokens) return { error: 'exchange_failed', status, detail: text.slice(0, 400) };
  return { tokens };
}

async function refreshTokens(tokens) {
  if (!tokens || !tokens.refreshToken) return null;
  const { ok, payload } = await tokenRequest({
    grant_type: 'refresh_token',
    client_id: CLIENT_ID,
    refresh_token: tokens.refreshToken,
  });
  if (!ok) return null;
  return normaliseTokenResponse(payload, tokens);
}

// Identity from the app session cache or the thread's forum cookies (scrape mode).
async function scrapeMe(request, session) {
  const account = session?.accounts?.[session?.active];
  const activeId = Number(session?.active) || 0;
  if (activeId > 0 && (account?.username || account?.avatar_urls)) {
    return { user_id: activeId, username: account.username || '', avatar_urls: account.avatar_urls || {}, can_warn: false };
  }
  if (!request || !hasForumSession(request)) return null;
  const res = await scrapeCall({ request, xfPath: '/me/', site: SITE });
  return res.ok && res.payload?.me?.user_id > 0 ? res.payload.me : null;
}

async function fetchMe(tokens, request = null, session = null) {
  const account = session?.accounts?.[session?.active];
  const transport = request ? resolveTransport(request) : null;
  // Forum-backed logins (no OAuth token) and scrape mode skip the REST /me/ call.
  if (account?.forumOnly || (transport && !transport.rest)) return scrapeMe(request, session);
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  if (tokens && tokens.accessToken) headers.Authorization = `Bearer ${tokens.accessToken}`;
  else headers['XF-Api-Key'] = GUEST_KEY;
  let res = null;
  let text = '';
  try {
    res = await vozApiFetch(`${API_BASE}/me/`, { headers });
    text = await res.text();
  } catch {
    res = null;
  }
  if (res && res.ok) {
    try {
      const data = JSON.parse(text);
      noteRestSuccess();
      return data?.me && data.me.user_id > 0 ? data.me : null;
    } catch {
      // Non-JSON body: Cloudflare blocked it; handled below.
    }
  }
  const kind = res ? noteRestResponse(res.status, text) : 'transient';
  if (!res) noteRestFailure('transient', 502);
  if (transport && transport.mode === 'auto' && kind) return scrapeMe(request, session);
  return null;
}

// No /reactions proxy: Cloudflare blocks server-side fetch; browser scrapes it.

// Full-page voz.vn proxy under /forum/: carries xf_session for login + push subscribe.
// Browser hits /forum/<x> which vercel maps to /api/forum/<x>; rewrites use visible /forum/.
const FORUM_VISIBLE_PREFIX = '/forum';

async function handleForumProxy(request, url) {
  const proxyOrigin = url.origin;
  const proxyHost = url.host;
  const sub = url.pathname.replace(/^\/api\/forum/, '') || '/';
  const targetUrl = new URL(sub + url.search, SITE);

  const newHeaders = new Headers(request.headers);
  newHeaders.set('Host', 'voz.vn');
  newHeaders.set('Origin', SITE);
  const referer = request.headers.get('referer');
  if (referer) {
    newHeaders.set('Referer', referer.replace(proxyOrigin + FORUM_VISIBLE_PREFIX, SITE).replace(proxyOrigin, SITE));
  } else {
    newHeaders.set('Referer', `${SITE}${sub}`);
  }
  // Drop cookies that aren't voz.vn's (e.g. our voz_session) before forwarding.
  const cookie = (request.headers.get('cookie') || '')
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(`${SESSION_COOKIE}=`) && !c.startsWith(`${OAUTH_MOBILE_COOKIE}=`))
    .join('; ');
  if (cookie) newHeaders.set('Cookie', cookie);
  else newHeaders.delete('Cookie');
  for (const h of ['x-forwarded-for', 'x-real-ip', 'x-vercel-ip-country', 'x-vercel-forwarded-for', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'accept-encoding']) {
    newHeaders.delete(h);
  }

  const hasBody = !['GET', 'HEAD'].includes(request.method);
  let upstream;
  try {
    // HTTP/2: Cloudflare challenges Node's HTTP/1.1 fetch for voz pages (and any Referer).
    upstream = await h2Fetch(targetUrl.toString(), {
      method: request.method,
      headers: newHeaders,
      body: hasBody ? Buffer.from(await request.arrayBuffer()) : null,
      redirect: 'manual',
    });
  } catch (err) {
    return new Response(`Forum proxy error: ${err.message}`, { status: 502 });
  }
  // Read before wrapping: getSetCookie keeps each cookie intact.
  const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];

  const headers = new Headers(upstream.headers);
  // Authenticated pages must never be shared-cached.
  headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate, max-age=0');
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('Vercel-CDN-Cache-Control', 'no-store');
  headers.delete('Age');
  headers.delete('Expires');
  headers.delete('x-frame-options');
  headers.delete('content-security-policy');
  headers.delete('content-security-policy-report-only');

  const location = headers.get('Location');
  let clearMobileOAuth = false;
  if (location) {
    let loc = location;
    try {
      const u = new URL(location, SITE);
      if (u.protocol === 'vozma26:') {
        if (getCookie(request, OAUTH_MOBILE_COOKIE)) {
          // Native app flow: let the browser hand the code back to the app.
          loc = `vozma26://oauth${u.search}${u.hash}`;
          clearMobileOAuth = true;
        } else {
          // OAuth callback: the custom scheme can't reach the SPA — hand it the code.
          loc = proxyOrigin + '/oauth-callback' + u.search + u.hash;
        }
      } else if (u.host === 'voz.vn') {
        loc = proxyOrigin + FORUM_VISIBLE_PREFIX + u.pathname + u.search + u.hash;
      }
    } catch {
      loc = location.replace(SITE, proxyOrigin + FORUM_VISIBLE_PREFIX);
    }
    headers.set('Location', loc);
  }

  // Rebind cookies to this origin (xf_session, xf_user, xf_csrf).
  // voz deletes xf_ls on every app request (it reads it as "the previous page
  // rendered ads", then resets it). Forwarding that deletion would leave the
  // next navigation with no proof — drop it and re-issue xf_ls from the page's
  // own _xfr token below, the way the browser watchdog does.
  if (setCookies.length) {
    headers.delete('Set-Cookie');
    for (const c of setCookies) {
      if (/^\s*xf_ls=/i.test(c)) continue;
      headers.append('Set-Cookie', c.replace(/Domain=[^;]+;?/gi, ''));
    }
  }
  if (clearMobileOAuth) {
    headers.append('Set-Cookie', `${OAUTH_MOBILE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`);
  }

  const contentType = headers.get('Content-Type') || '';
  const isText = /text\/html|text\/css|application\/(json|javascript)|text\/javascript/.test(contentType);
  if (!isText || upstream.status === 204 || upstream.status === 304) {
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  }

  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  let bodyText = await upstream.text();
  bodyText = bodyText
    .replaceAll(SITE, proxyOrigin + FORUM_VISIBLE_PREFIX)
    .replaceAll(`//voz.vn`, `//${proxyHost}${FORUM_VISIBLE_PREFIX}`);
  if (contentType.includes('application/json')) {
    // XF AJAX replies carry "redirect":"<path>" (logout/login/confirm flows).
    // Root-relative paths escape the proxy — the browser lands on the bare SPA.
    // PHP json_encode escapes slashes: values look like "\/logout".
    bodyText = bodyText
      .replace(
        /("(?:redirect|redirectUrl)"\s*:\s*")\\\/(?!\\\/|forum\\\/)/gi,
        `$1\\/forum\\/`
      )
      .replace(
        /("(?:redirect|redirectUrl)"\s*:\s*")\/(?!\/|forum\/)/gi,
        `$1${FORUM_VISIBLE_PREFIX}/`
      )
      // AJAX overlays (login form, lightbox, …) carry embedded HTML in JSON
      // strings — attributes like action=\"\/login\/login\" post straight to
      // the SPA host otherwise. Both PHP-escaped slashes and unescaped forms.
      .replace(
        /((?:src|href|action|formaction|poster|data-src|data-url)=\\")\\\/(?!\\\/|forum\\\/)/gi,
        `$1\\/forum\\/`
      )
      .replace(
        /((?:src|href|action|formaction|poster|data-src|data-url)=\\")\/(?!\/|forum\/)/gi,
        `$1${FORUM_VISIBLE_PREFIX}/`
      );
  }
  if (contentType.includes('text/html')) {
    bodyText = bodyText
      // Base tag fixes relative URLs (index.php?…, css/xf/…); root-relative need rewrites.
      .replace(/<head(\s[^>]*)?>/i, `<head$1><base href="${proxyOrigin}${FORUM_VISIBLE_PREFIX}/">`)
      .replace(/((?:src|href|action|formaction|poster|data-src|data-url)\s*=\s*["'])\/(?!\/|forum\/)/gi, `$1${FORUM_VISIBLE_PREFIX}/`)
      .replace(/(\bsrcset\s*=\s*["'])([^"']*)(["'])/gi, (m, pre, list, post) =>
        pre + list.replace(/(^|,)\s*\/(?!\/|forum\/)/g, `$1${FORUM_VISIBLE_PREFIX}/`) + post)
    // XF JS builds URLs off XF.config — rewrite every root-relative string inside
    // each `XF.config = {...}` object (basePath, all url.* templates: css/js/icon/
    // iconInline/keepAlive/alert/iconBadge/contentTitle, escaped-slash js/css map
    // keys, cookie path). Keys are nested ("url":{"css":…}) so a key whitelist
    // can't reach them; brace-match the object instead. `/local://` is XF's own
    // "relative to boardUrl" marker — leave it. fullBase is absolute, covered by
    // the SITE replaceAll above.
    {
      // Real markup is `XF.extendObject(true, XF.config, {…})` (older setups use
      // `XF.config = {…}`) — accept either so the object actually gets rewritten.
      const configRe = /XF\.config\s*(?:,|=)\s*\{/g;
      let rebuilt = '';
      let lastIndex = 0;
      let match;
      while ((match = configRe.exec(bodyText))) {
        const objStart = match.index + match[0].length - 1;
        let depth = 0;
        let quote = null;
        let escaped = false;
        let end = objStart;
        for (; end < bodyText.length; end++) {
          const ch = bodyText[end];
          if (quote) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === quote) quote = null;
            continue;
          }
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (!depth) { end++; break; }
          }
        }
        rebuilt += bodyText.slice(lastIndex, objStart)
          + bodyText.slice(objStart, end)
            .replace(/(['"])\/(?!\/|forum\/|local:)/g, `$1${FORUM_VISIBLE_PREFIX}/`)
            .replace(/(["{,]\s*["'])\\\/(?!forum\\\/)/g, `$1\\/forum\\/`);
        lastIndex = end;
        configRe.lastIndex = end;
      }
      bodyText = rebuilt + bodyText.slice(lastIndex);
    }
    // window.vozSignals endpoints ("/xfes.php" analytics pings) — targeted rewrite,
    // a generic root-relative pass over inline scripts would corrupt template HTML.
    bodyText = bodyText
      .replace(/(vozSignals\s*=\s*\{[^{}]*?"[a-zA-Z]+"\s*:\s*")\/(?!\/|forum\/)/g, `$1${FORUM_VISIBLE_PREFIX}/`)
      .replace(/(vozSignals\s*=\s*\{[^{}]*?"[a-zA-Z]+"\s*:\s*")\\\/(?!forum\\\/)/g, `$1\\/forum\\/`);
  }
  if (contentType.includes('text/css')) {
    // voz CSS is served from css.php (a file at site root): relative urls like
    // `url(../styles/…)` or `url(be-vietnam-pro-400.woff2)` resolve against `/` —
    // absolutize them upstream-side first, then prefix /forum so they stay in-proxy.
    // Absolute (http/data:/#) urls are left alone.
    const cssBase = targetUrl.toString();
    bodyText = bodyText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, quote, raw) => {
      const rel = raw.trim();
      if (!rel || /^(https?:|data:|#|\/\/)/i.test(rel)) return m;
      let path;
      if (rel.startsWith('/')) {
        path = rel;
      } else {
        try {
          const abs = new URL(rel, cssBase);
          path = abs.pathname + abs.search + abs.hash;
        } catch {
          return m;
        }
      }
      if (path.startsWith(FORUM_VISIBLE_PREFIX + '/')) return m;
      return `url(${quote}${FORUM_VISIBLE_PREFIX}${path}${quote})`;
    });
  }
  // Re-issue the "ads rendered" proof for HTML pages (see the Set-Cookie note
  // above): xf_ls must be present on the NEXT navigation, after the server
  // consumed it during this one.
  if (contentType.includes('text/html')) {
    const xfr = (bodyText.match(/window\._xfr\s*=\s*"([^"]+)"/) || [])[1];
    if (xfr) headers.append('Set-Cookie', `xf_ls=${xfr}; path=/; max-age=172800; samesite=lax; secure`);
  }
  return new Response(bodyText, { status: upstream.status, statusText: upstream.statusText, headers });
}

// Cacheable GET tiers: /voz/* pass through ETag/max-age; rest no-store.
function cacheControlFor(method, sub, upstreamHeaders, headers) {
  if (method !== 'GET') return 'private, no-store, max-age=0';
  if (sub.startsWith('/voz/reactions') || sub.startsWith('/voz/smilies') || sub.startsWith('/voz/app-config')) {
    // Pass ETag/max-age through but force private: xf-request-user is per-user.
    const etag = upstreamHeaders.get('etag');
    if (etag) headers.set('ETag', etag);
    const maxAge = /max-age=(\d+)/.exec(upstreamHeaders.get('cache-control') || '')?.[1]
      || (sub.startsWith('/voz/app-config') ? '60' : '3600');
    return `private, max-age=${maxAge}`;
  }
  // All else no-store: voz.vn sends no entity ETags.
  return 'private, no-store, max-age=0';
}

function queryFromSearch(search) {
  const out = {};
  for (const [key, value] of new URLSearchParams(search || '').entries()) {
    if (value === '') continue;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

async function handleProxy(request, url, session) {
  const sub = url.pathname.replace(/^\/api\/xf/, '') || '/';
  const target = `${API_BASE}${sub}${url.search}`;

  const method = request.method.toUpperCase();
  const transport = resolveTransport(request);
  const hasBody = !['GET', 'HEAD'].includes(method);
  const bodyBuffer = hasBody ? await request.arrayBuffer() : null;

  const sessionHeaders = (headers) => {
    if (session && sessionFitsCookie(session)) {
      if (bearerToken(request)) headers.set('X-Voz-Session', sessionToken(session));
      headers.append('Set-Cookie', sessionCookie(session));
    }
    return headers;
  };
  const withSource = (headers, source) => {
    for (const [name, value] of Object.entries(sourceHeaders(source))) headers.set(name, value);
    return headers;
  };
  // Scrape fallback: writes arrive urlencoded (web SPA) or JSON (native clients).
  const proxyBody = () => {
    if (!bodyBuffer || !bodyBuffer.byteLength) return null;
    const type = (request.headers.get('content-type') || '').toLowerCase();
    const text = new TextDecoder().decode(bodyBuffer);
    if (type.includes('application/json')) {
      try { return JSON.parse(text); } catch { return null; }
    }
    if (type.includes('application/x-www-form-urlencoded')) {
      const out = {};
      for (const [key, value] of new URLSearchParams(text).entries()) {
        if (key.endsWith('[]')) {
          const name = key.slice(0, -2);
          out[name] = Array.isArray(out[name]) ? [...out[name], value] : [value];
        } else {
          out[key] = value;
        }
      }
      return out;
    }
    return null;
  };
  // Multipart bodies (attachment upload) ride through untouched.
  const requestType = (request.headers.get('content-type') || '').toLowerCase();
  const isMultipart = requestType.includes('multipart/form-data');
  const scrapeProxy = async () => scrapeCall({
    request,
    xfPath: sub,
    query: queryFromSearch(url.search),
    site: SITE,
    method,
    body: isMultipart ? null : proxyBody(),
    rawBody: isMultipart ? bodyBuffer : null,
    contentType: isMultipart ? (request.headers.get('content-type') || '') : '',
  });
  const respondScraped = (scraped) => {
    const headers = withSource(sessionHeaders(new Headers()), 'scrape');
    headers.set('Content-Type', 'application/json; charset=utf-8');
    // Only reads are cacheable; a scraped write reply must never be replayed.
    headers.set('Cache-Control', scraped.ok && method === 'GET' ? 'private, max-age=60' : 'private, no-store, max-age=0');
    return new Response(JSON.stringify(scraped.payload ?? null), { status: scraped.status || (scraped.ok ? 200 : 502), headers });
  };

  if (!transport.rest) return respondScraped(await scrapeProxy());

  const buildHeaders = (t) => {
    const headers = new Headers();
    headers.set('User-Agent', UA);
    headers.set('Accept', 'application/json');
    const contentType = request.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    if (t && t.accessToken) {
      headers.set('Authorization', `Bearer ${t.accessToken}`);
    } else {
      headers.set('XF-Api-Key', GUEST_KEY);
    }
    return headers;
  };

  const send = (t) =>
    vozApiFetch(target, {
      method,
      headers: buildHeaders(t),
      body: bodyBuffer && bodyBuffer.byteLength ? bodyBuffer : undefined,
      redirect: 'manual',
    });

  let tokens = activeTokens(session);
  let upstream = null;
  let refreshed = null;
  try {
    upstream = await send(tokens);
  } catch {
    upstream = null;
  }

  if (upstream && upstream.status === 401 && tokens) {
    refreshed = await refreshTokens(tokens);
    if (refreshed) {
      tokens = refreshed;
      try {
        upstream = await send(tokens);
      } catch {
        upstream = null;
      }
    }
  }

  // Persist refreshed tokens back into the correct account slot.
  if (refreshed && session) {
    const key = session.active;
    session.accounts[key] = { ...session.accounts[key], ...refreshed };
  }

  if (!upstream) {
    if (transport.mode === 'auto') {
      noteRestFailure('transient', 502);
      return respondScraped(await scrapeProxy());
    }
    return json({ errors: [{ code: 'upstream_unreachable', message: 'Không kết nối được voz.vn.' }] }, { status: 502, headers: corsHeaders(request) });
  }

  if (!upstream.ok) {
    const text = await upstream.text();
    const kind = noteRestResponse(upstream.status, text);
    if (transport.mode === 'auto' && kind) return respondScraped(await scrapeProxy());
    const headers = withSource(sessionHeaders(new Headers()), 'rest');
    headers.set('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
    // Cache tiers apply only to successful upstream responses.
    headers.set('Cache-Control', 'private, no-store, max-age=0');
    for (const name of ['xf-request-user', 'xf-request-user-extras']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(text, { status: upstream.status, headers });
  }

  noteRestSuccess();
  const headers = withSource(sessionHeaders(new Headers()), 'rest');
  headers.set('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  headers.set('Cache-Control', cacheControlFor(method, sub, upstream.headers, headers));
  for (const name of ['xf-request-user', 'xf-request-user-extras']) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

// Shared context for _v1.js; MCP tools call handleV1 with the same ctx.
function v1Context() {
  return {
    SITE,
    API_BASE,
    GUEST_KEY,
    CLIENT_ID,
    REDIRECT_URI,
    UA,
    SCOPES,
    IMGBUR_CLIENT_ID,
    OEMBED_TARGETS,
    MAX_ACCOUNTS,
    LEGACY_KEY,
    OAUTH_MOBILE_COOKIE,
    SESSION_COOKIE,
    readSession,
    bearerToken,
    decodeSession,
    getCookie,
    activeTokens,
    refreshTokens,
    fetchMe,
    scrapeMe,
    exchangeCode,
    upsertAccount,
    slimIdentity,
    sessionFitsCookie,
    sessionCookie,
    sessionToken,
    keyStoreConfigured,
    createStableKey,
    revokeStableKey,
    hasStableKey,
    persistKeySession,
    json,
    corsHeaders,
    resolveDouyinVideoId,
  };
}

async function handleRequest(request) {
  const url = new URL(request.url);
  // vercel.json rewrites /api/* as ?__path=<rest>; rebuild the real path.
  if (url.searchParams.has('__path')) {
    const rest = url.searchParams.get('__path') || '';
    url.searchParams.delete('__path');
    url.pathname = '/api' + (rest ? `/${rest.replace(/^\/+/, '')}` : '');
  }
  const path = url.pathname;

  // MCP has its own CORS/OPTIONS handling; route before the global one.
  if (path === '/api/mcp') {
    const [{ handleMcp }, { handleV1 }] = await Promise.all([loadMcp(), loadV1()]);
    return handleMcp(request, url, { handleV1, v1Ctx: v1Context() });
  }

  if (path === '/api/openapi.json' && request.method === 'GET') {
    const { openApiSpec } = await loadOpenApi();
    const headers = new Headers(corsHeaders(request));
    headers.set('Cache-Control', 'public, max-age=3600');
    return json(openApiSpec(url.origin), { headers });
  }

  // Token page for Muse; vercel.json rewrites /connect-muse here.
  if ((path === '/api/connect-muse' || path === '/connect-muse') && request.method === 'GET') {
    const { connectPage } = await loadMcp();
    return connectPage(url.origin);
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (path === '/api/config') {
    return json({
      siteUrl: SITE,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scopes: SCOPES,
      authorizeUrl: `${SITE}/oauth2/authorize`,
    });
  }

  // The page can't follow douyin redirects; resolve here.
  if (path === '/api/xf/douyin') {
    const id = await resolveDouyinVideoId(url.searchParams.get('url') || '');
    const headers = new Headers(corsHeaders(request));
    headers.set('Cache-Control', 'private, max-age=86400');
    if (!id) return json({ error: 'douyin_unresolved' }, { status: 404, headers });
    return json({ id, embed: `https://open.douyin.com/player/video?vid=${id}&autoplay=0`, page: `https://www.douyin.com/video/${id}` }, { status: 200, headers });
  }

  // oEmbed providers send no CORS headers; the page relays here.
  if (path === '/api/xf/oembed') {
    const site = (url.searchParams.get('site') || '').toLowerCase();
    const key = url.searchParams.get('key') || '';
    const target = OEMBED_TARGETS[site];
    if (!target || !/^[\w-]{3,32}$/.test(key)) {
      return json({ error: 'unsupported_oembed' }, { status: 400, headers: corsHeaders(request) });
    }
    let upstream;
    try {
      upstream = await fetch(target(key), { headers: { Accept: 'application/json', 'User-Agent': UA } });
    } catch {
      return json({ error: 'oembed_unreachable' }, { status: 502, headers: corsHeaders(request) });
    }
    const text = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return json({ error: 'oembed_bad_response' }, { status: 502, headers: corsHeaders(request) });
    }
    const headers = new Headers(corsHeaders(request));
    headers.set('Cache-Control', 'private, max-age=3600');
    // Whitelist fields; the raw payload can carry arbitrary URLs.
    return json(
      {
        provider: String(payload.provider_name || site),
        type: String(payload.type || ''),
        title: String(payload.title || '').slice(0, 300),
        url: String(payload.url || ''),
        thumbnail_url: String(payload.thumbnail_url || ''),
        width: Number(payload.width) || 0,
        height: Number(payload.height) || 0,
        web_page: String(payload.web_page || ''),
      },
      { status: upstream.ok ? 200 : upstream.status, headers }
    );
  }

  // imgur relay (no CORS); Client-ID stays server-side to protect quota.
  if (path.startsWith('/api/xf/imgur/')) {
    const sub = path.replace('/api/xf/imgur', '');
    const upstream = await fetch(`https://api.imgur.com/3${sub}`, {
      headers: { Authorization: `Client-ID ${IMGBUR_CLIENT_ID}`, Accept: 'application/json' },
    });
    const text = await upstream.text();
    const headers = new Headers(corsHeaders(request));
    headers.set('Content-Type', 'application/json');
    headers.set('Cache-Control', 'private, max-age=300');
    if (!upstream.ok) {
      return new Response(JSON.stringify({ success: false, status: upstream.status, error: text.slice(0, 300) }), { status: upstream.status, headers });
    }
    return new Response(text, { status: 200, headers });
  }

  if (path === '/api/image-download' && request.method === 'GET') {
    let target;
    try {
      target = new URL(url.searchParams.get('url') || '');
    } catch {
      return json({ error: 'invalid_image_url' }, { status: 400, headers: corsHeaders(request) });
    }
    if (target.protocol !== 'https:' || target.username || target.password) {
      return json({ error: 'invalid_image_url' }, { status: 400, headers: corsHeaders(request) });
    }
    // limit= fetches only N bytes so the avatar check skips a full download.
    const limit = Number(url.searchParams.get('limit')) || 0;
    const cacheKey = `${target.href}|${limit}`;
    const hit = IMAGE_CACHE.get(cacheKey);
    if (hit && Date.now() - hit.t < IMAGE_CACHE_TTL) {
      const h = new Headers(corsHeaders(request));
      h.set('Content-Type', hit.type);
      h.set('Cache-Control', 'private, max-age=86400');
      h.set('X-Image-Cache', 'hit');
      if (hit.total) h.set('X-Image-Total', hit.total);
      return new Response(hit.body, { status: 200, headers: h });
    }
    // Retry 403/429: a Cloudflare challenge is a 403 HTML page.
    const attempt = () => {
      const headers = { Accept: 'image/*', 'User-Agent': UA };
      if (limit > 0) headers.Range = `bytes=0-${limit - 1}`;
      return fetch(target, { headers, redirect: 'follow' }).catch(() => null);
    };
    let upstream = await attempt();
    for (let tries = 0; tries < 3; tries++) {
      const type = upstream?.headers.get('content-type') || '';
      if (upstream?.ok && type.startsWith('image/')) break;
      if (upstream && upstream.status !== 403 && upstream.status !== 429) break;
      upstream = await attempt();
    }
    const contentType = upstream?.headers.get('content-type') || '';
    if (!upstream?.ok || !contentType.startsWith('image/')) {
      return json({ error: 'image_download_failed' }, { status: upstream?.status || 502, headers: corsHeaders(request) });
    }
    const headers = new Headers(corsHeaders(request));
    headers.set('Content-Type', contentType);
    // ?<mtime> makes bytes immutable; private keeps them per-user.
    headers.set('Cache-Control', 'private, max-age=86400');
    if (limit > 0) {
      // Lets the caller detect a truncated prefix.
      const total = upstream.headers.get('content-range')?.split('/')[1] || upstream.headers.get('content-length') || '';
      if (total) headers.set('X-Image-Total', total);
    }
    // Cache full images (limit= is a sniff probe, not worth storing).
    if (!limit) {
      const body = await upstream.arrayBuffer();
      if (body.byteLength < 512 * 1024) {
        if (IMAGE_CACHE.size >= IMAGE_CACHE_MAX) IMAGE_CACHE.delete(IMAGE_CACHE.keys().next().value);
        IMAGE_CACHE.set(cacheKey, { body, type: contentType, total: headers.get('X-Image-Total') || '', t: Date.now() });
      }
      return new Response(body, { status: 200, headers });
    }
    return new Response(upstream.body, { status: 200, headers });
  }

  // Filename from Content-Disposition (`inline; filename="x.webp"`) or the slug URL.
  function attachmentFilename(disposition, finalUrl, id) {
    const cd = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disposition || '');
    if (cd) {
      try {
        const name = decodeURIComponent(cd[1].replace(/^"|"$/g, '')).trim();
        if (name) return name;
      } catch {
        // fall through to the URL slug
      }
    }
    const slug = /\/attachments\/([^/?#]+?)\.?(\d+)?\/?$/i.exec(finalUrl || '')?.[1] || '';
    if (slug) {
      // 1797896098888-webp → 1797896098888.webp
      const m = /^(.*)-(jpe?g|png|gif|webp|avif|bmp|svg|pdf|zip|rar|mp4|mp3)$/i.exec(slug);
      if (m) return `${m[1]}.${m[2].toLowerCase()}`;
      return slug;
    }
    return `attachment-${id}`;
  }

  // Attachment direct_url 403s without a forum cookie; fetch server-side.
  if (path === '/api/attachment-download' && request.method === 'GET') {
    const id = String(url.searchParams.get('id') || '').replace(/\D/g, '');
    if (!id) return json({ error: 'missing_id' }, { status: 400, headers: corsHeaders(request) });
    const transport = resolveTransport(request);
    let attachment = null;
    if (transport.rest) {
      const session = readSession(request);
      const tokens = activeTokens(session);
      const metaHeaders = { 'User-Agent': UA, Accept: 'application/json' };
      if (tokens && tokens.accessToken) metaHeaders.Authorization = `Bearer ${tokens.accessToken}`;
      else metaHeaders['XF-Api-Key'] = GUEST_KEY;
      const meta = await vozApiFetch(`${API_BASE}/attachments/${id}/`, { headers: metaHeaders }).then((r) => r.ok ? r.json() : null).catch(() => null);
      attachment = meta?.attachment || null;
    }
    const target = attachment?.direct_url || attachment?.url;
    let upstream = null;
    let filename = attachment?.filename || '';
    if (target && /^https:\/\//.test(target)) {
      // voz.vn only answers HTTP/2 from Node; other hosts stay on fetch.
      const fetchTarget = /^https:\/\/(?:[^/]+\.)?voz\.vn\//i.test(target) ? h2Fetch : fetch;
      for (let tries = 0; tries < 3; tries++) {
        upstream = await fetchTarget(target, {
          headers: { 'User-Agent': UA, Accept: '*/*' },
          redirect: 'follow',
        }).catch(() => null);
        if (upstream?.ok) break;
        if (upstream && upstream.status !== 403 && upstream.status !== 429) break;
      }
    } else if (transport.mode !== 'api') {
      // Scrape: voz serves /attachments/<id>/ to the logged-in forum session (301 → slug URL, then the file).
      const scraped = await fetchAttachment(SITE, request, id);
      const res = scraped.res;
      const type = res?.headers.get('content-type') || '';
      if (res?.ok && !/text\/html/i.test(type)) {
        upstream = res;
        filename = attachmentFilename(res.headers.get('content-disposition'), scraped.url, id);
      } else if (!scraped.hasCookie) {
        return json({ error: 'scrape_login_required', message: 'Cần đăng nhập voz qua /forum/login/ để tải tệp đính kèm.' }, { status: 401, headers: corsHeaders(request) });
      } else if (!res?.ok) {
        return json({ error: 'attachment_download_failed' }, { status: res?.status || 502, headers: corsHeaders(request) });
      }
    }
    if (!upstream?.ok) {
      if (!attachment && transport.mode === 'api') {
        return json({ error: 'attachment_not_found' }, { status: 404, headers: corsHeaders(request) });
      }
      return json({ error: 'attachment_download_failed' }, { status: upstream?.status || 502, headers: corsHeaders(request) });
    }
    filename = filename || `attachment-${id}`;
    const headers = new Headers(corsHeaders(request));
    headers.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
    if (upstream.headers.get('content-length')) headers.set('Content-Length', upstream.headers.get('content-length'));
    // ?name= renders inline; plain ?id= downloads with the real filename.
    const disposition = url.searchParams.get('name') ? 'inline' : 'attachment';
    headers.set('Content-Disposition', `${disposition}; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    headers.set('Cache-Control', 'private, max-age=86400');
    return new Response(upstream.body, { status: 200, headers });
  }

  // pik.vn relay (no CORS); forward the body untouched for its SHA-256 check.
  if (path === '/api/pik/upload' && request.method === 'POST') {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.startsWith('multipart/form-data')) {
      return json({ error: 'Cần multipart/form-data.' }, { status: 400, headers: corsHeaders(request) });
    }
    let upstream;
    try {
      // Buffered: streaming needs non-portable duplex:'half' on edge.
      const body = await request.arrayBuffer();
      upstream = await fetch('https://pik.vn/api/upload', {
        method: 'POST',
        headers: { 'User-Agent': UA, Accept: 'application/json', 'Content-Type': contentType },
        body,
      });
    } catch {
      return json({ error: 'Không kết nối được pik.vn.' }, { status: 502, headers: corsHeaders(request) });
    }
    const text = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text.slice(0, 300) || `pik.vn trả về HTTP ${upstream.status}.` };
    }
    const headers = new Headers(corsHeaders(request));
    headers.set('Cache-Control', 'private, no-store, max-age=0');
    return json(payload, { status: upstream.ok && payload.url ? 200 : upstream.status || 502, headers });
  }

  if (path === '/api/oauth/status') {
    const session = readSession(request);
    if (!session) {
      // Forum-only login (via /forum/login/): no OAuth cookie, xf_* cookies only.
      const forumMe = await scrapeMe(request, null);
      if (forumMe) return json({ loggedIn: true, me: forumMe, accounts: [] });
      return json({ loggedIn: false, me: null, accounts: [] });
    }
    let tokens = activeTokens(session);
    if (tokens.expiresAt && tokens.expiresAt - Date.now() < 60_000) {
      const refreshed = await refreshTokens(tokens);
      if (refreshed) {
        tokens = refreshed;
        session.accounts[session.active] = { ...session.accounts[session.active], ...refreshed };
      }
    }
    const me = await fetchMe(tokens, request, session);
    // Legacy migration finalises here: re-key the slot under the real user id.
    if (me && me.user_id > 0 && session.active === LEGACY_KEY) {
      upsertAccount(session, me.user_id, tokens, me);
    } else if (me && me.user_id > 0 && session.accounts[session.active]) {
      // Keep the cached identity (name/avatar) fresh for the switcher.
      session.accounts[session.active] = { ...session.accounts[session.active], ...slimIdentity(me) };
    }
    const headers = new Headers();
    // Always re-issue: sliding 30-day expiry, same as the /api/xf proxy path.
    if (sessionFitsCookie(session)) headers.append('Set-Cookie', sessionCookie(session));
    const accounts = Object.entries(session.accounts)
      .filter(([id]) => id !== LEGACY_KEY)
      .map(([id, acc]) => ({ user_id: Number(id), username: acc.username || '', avatar_urls: acc.avatar_urls || {} }));
    return json({ loggedIn: !!me && me.user_id > 0, me, accounts }, { headers });
  }

  if (path === '/api/oauth/exchange' && request.method === 'POST') {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'invalid_body' }, { status: 400, headers: corsHeaders(request) });
    }
    const code = (body.code || '').trim();
    const verifier = (body.verifier || '').trim();
    if (!code || !verifier) {
      return json({ error: 'missing_code_or_verifier' }, { status: 400, headers: corsHeaders(request) });
    }
    const result = await exchangeCode(code, verifier);
    if (result.error) {
      // REST token endpoint blocked: adopt the forum session behind /forum/login/.
      const forumMe = await scrapeMe(request, null);
      if (forumMe) {
        const existing = readSession(request) || { active: null, accounts: {} };
        if (!existing.accounts[forumMe.user_id] && Object.keys(existing.accounts).length >= MAX_ACCOUNTS) {
          return json({ error: 'too_many_accounts', detail: `Tối đa ${MAX_ACCOUNTS} tài khoản.` }, { status: 400, headers: corsHeaders(request) });
        }
        upsertAccount(existing, forumMe.user_id, { forumOnly: true }, forumMe);
        existing.active = String(forumMe.user_id);
        if (!sessionFitsCookie(existing)) {
          return json({ error: 'too_many_accounts', detail: 'Cookie phiên đầy — hãy đăng xuất bớt tài khoản.' }, { status: 400, headers: corsHeaders(request) });
        }
        const headers = new Headers(corsHeaders(request));
        headers.append('Set-Cookie', sessionCookie(existing));
        return json({ ok: true, me: forumMe, forumSession: true }, { headers });
      }
      return json(result, { status: 400, headers: corsHeaders(request) });
    }
    const me = await fetchMe(result.tokens, request, null);
    if (!me || !me.user_id) {
      return json({ error: 'exchange_failed', detail: 'Không đọc được thông tin tài khoản sau khi đổi token.' }, { status: 400, headers: corsHeaders(request) });
    }
    let session = readSession(request) || { active: null, accounts: {} };
    if (!session.accounts[me.user_id] && Object.keys(session.accounts).length >= MAX_ACCOUNTS) {
      return json({ error: 'too_many_accounts', detail: `Tối đa ${MAX_ACCOUNTS} tài khoản.` }, { status: 400, headers: corsHeaders(request) });
    }
    upsertAccount(session, me.user_id, result.tokens, me);
    session.active = String(me.user_id);
    if (!sessionFitsCookie(session)) {
      return json({ error: 'too_many_accounts', detail: 'Cookie phiên đầy — hãy đăng xuất bớt tài khoản.' }, { status: 400, headers: corsHeaders(request) });
    }
    const headers = new Headers(corsHeaders(request));
    headers.append('Set-Cookie', sessionCookie(session));
    return json({ ok: true, me }, { headers });
  }

  if (path === '/api/oauth/switch' && request.method === 'POST') {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'invalid_body' }, { status: 400, headers: corsHeaders(request) });
    }
    const key = String(body.user_id || '');
    const session = readSession(request);
    if (!session || !session.accounts[key]) {
      return json({ error: 'account_not_found' }, { status: 404, headers: corsHeaders(request) });
    }
    session.active = key;
    let tokens = session.accounts[key];
    if (tokens.expiresAt && tokens.expiresAt - Date.now() < 60_000) {
      const refreshed = await refreshTokens(tokens);
      if (refreshed) {
        tokens = { ...session.accounts[key], ...refreshed };
        session.accounts[key] = tokens;
      }
    }
    const me = await fetchMe(tokens, request, session);
    if (!me || !me.user_id) {
      return json({ error: 'account_expired', detail: 'Phiên tài khoản này đã hết hạn — cần đăng nhập lại.' }, { status: 401, headers: corsHeaders(request) });
    }
    session.accounts[key] = { ...session.accounts[key], ...slimIdentity(me) };
    const headers = new Headers(corsHeaders(request));
    if (sessionFitsCookie(session)) headers.append('Set-Cookie', sessionCookie(session));
    return json({ ok: true, me }, { headers });
  }

  if (path === '/api/oauth/logout' && request.method === 'POST') {
    let body = {};
    try {
      body = await request.json();
    } catch {
      // empty body = logout everything
    }
    const session = readSession(request);
    const revoke = async (tokens) => {
      if (!tokens || !tokens.refreshToken) return;
      try {
        await vozApiFetch(`${API_BASE}/oauth2/revoke`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': UA,
          },
          body: new URLSearchParams({
            client_id: CLIENT_ID,
            token: tokens.refreshToken,
            token_type_hint: 'refresh_token',
          }),
        });
      } catch {
        // revoke is best-effort; the cookie is cleared regardless
      }
    };
    const headers = new Headers(corsHeaders(request));

    const key = body && body.user_id ? String(body.user_id) : null;
    if (key && session && session.accounts[key]) {
      // Per-account logout: drop just this account, promote a survivor.
      await revoke(session.accounts[key]);
      delete session.accounts[key];
      if (session.active === key) {
        session.active = Object.keys(session.accounts)[0] || null;
      }
      if (!session.active) {
        headers.append('Set-Cookie', sessionCookie(null, 0));
        return json({ ok: true, loggedOut: true }, { headers });
      }
      if (sessionFitsCookie(session)) headers.append('Set-Cookie', sessionCookie(session));
      return json({ ok: true, loggedOut: false, active: session.active }, { headers });
    }

    // No user_id: nuke everything like before.
    if (session) {
      for (const acc of Object.values(session.accounts)) await revoke(acc);
    }
    headers.append('Set-Cookie', sessionCookie(null, 0));
    return json({ ok: true, loggedOut: true }, { headers });
  }

  if (path === '/api/forum' || path.startsWith('/api/forum/')) {
    return handleForumProxy(request, url);
  }

  if (path === '/api/v1' || path.startsWith('/api/v1/')) {
    const { handleV1 } = await loadV1();
    return handleV1(request, url, v1Context());
  }

  if (path === '/api/xf' || path.startsWith('/api/xf/')) {
    return handleProxy(request, url, readSession(request));
  }

  return json({ error: 'not_found', path }, { status: 404 });
}

// Stable API keys resolve to the latest stored session before routing, and
// any rotated session in the response is persisted back under the same key.
async function handleWeb(request) {
  const token = bearerToken(request);
  if (!isStableKey(token)) {
    // x-tuivoz-key-hash is internal: never trust a client-supplied value.
    if (!request.headers.has('x-tuivoz-key-hash')) return handleRequest(request);
    const headers = new Headers(request.headers);
    headers.delete('x-tuivoz-key-hash');
    return handleRequest(new Request(request, { headers }));
  }
  const resolved = await resolveStableKey(token);
  if (!resolved) {
    return json(
      { ok: false, error: { code: 'unauthorized', message: 'API key không hợp lệ hoặc đã bị thu hồi.', status: 401 } },
      { status: 401, headers: corsHeaders(request) },
    );
  }
  const resolvedToken = sessionToken(resolved.session);
  const headers = new Headers(request.headers);
  headers.set('Authorization', `Bearer ${resolvedToken}`);
  headers.delete('x-voz-session');
  headers.set('x-tuivoz-key-hash', resolved.hash);
  // Forum session saved when the key was minted: lets scrape mode read /t/*.
  if (!headers.has('x-forum-cookie')) {
    const forumCookie = await readKeyForumCookie(resolved.record);
    if (forumCookie) headers.set('x-forum-cookie', forumCookie);
  }
  const inner = new Request(request, { headers });
  const response = await handleRequest(inner);
  const rotated = response.headers.get('x-voz-session');
  if (rotated) {
    // Persist only on real rotation; rewriting unchanged sessions races
    // concurrent requests and can resurrect a stale refresh token.
    if (rotated !== resolvedToken) {
      const session = decodeSession(rotated);
      if (session) await persistKeySession(resolved.hash, session);
    }
    const clean = new Headers(response.headers);
    clean.delete('x-voz-session');
    return new Response(response.body, { status: response.status, headers: clean });
  }
  return response;
}

// Vercel Node functions may call (req, res) instead of the Web (Request) signature.
async function nodeToRequest(req) {
  const url = new URL(req.url || '/', `https://${req.headers?.host || 'localhost'}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers || {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
    else headers.set(name, value);
  }
  let body;
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (chunks.length) body = Buffer.concat(chunks);
  }
  return new Request(url.toString(), { method: req.method || 'GET', headers, body });
}

async function writeNodeResponse(res, webRes) {
  const headers = {};
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') headers[key] = value;
  });
  const cookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(webRes.status, headers);
  res.end(Buffer.from(await webRes.arrayBuffer()));
}

export default async function handler(request, response) {
  if (response && typeof response.writeHead === 'function' && request && typeof request.url === 'string' && typeof request.method === 'string') {
    await writeNodeResponse(response, await handleWeb(await nodeToRequest(request)));
    return;
  }
  return handleWeb(request);
}
