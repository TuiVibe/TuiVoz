/** Scrape transport: forum cookie forwarding, fetchPage/fetchAttachment and the XF write helpers (cookie jar, token, JSON POST). */

import { BROWSER_UA, decodeEntities, stripTags } from './base.js';
import { h2Fetch } from '../_vozapi.js';

// ── Cookies / fetching ───────────────────────────────────────────────────────

// Forward the voz session cookies (xf_* plus the voz_m remember cookie — Cloudflare
// wants voz_m on /t/* from Vercel egress; the forum proxy forwards it too).
export function forumCookieHeader(request) {
  if (!request) return '';
  const custom = (request.headers.get('x-forum-cookie') || '').trim();
  const raw = custom || (request.headers.get('cookie') || '');
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => /^xf_[a-z0-9_]+=/i.test(part) || /^voz_m=/i.test(part))
    .join('; ');
}

export function hasForumSession(request) {
  return /(?:^|;\s*)xf_(?:session|user)=/i.test(forumCookieHeader(request));
}

export function isChallenge(status, text) {
  if (status !== 403 && status !== 429 && status !== 503) return false;
  return /just a moment|attention required|cf-error-details|__cf_chl|cloudflare/i.test(String(text || '').slice(0, 6000));
}

export async function fetchPage(site, request, path, { headers: extra } = {}) {
  const target = `${site}${path}`;
  // No Referer: Cloudflare challenges a Referer over Node's non-browser TLS.
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
    ...(extra || {}),
  };
  const cookie = forumCookieHeader(request);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await h2Fetch(target, { headers, redirect: 'follow' });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, url: res.url || target };
  } catch (err) {
    return { ok: false, status: 502, text: '', url: target, error: String(err?.message || err) };
  }
}

// Inline post images link to /attachments/<id>/; voz 301s to the slug URL and
// serves the bytes only with the member's session cookies (guest → Cloudflare/login).
export async function fetchAttachment(site, request, id) {
  const target = `${site}/attachments/${encodeURIComponent(id)}/`;
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
  };
  const cookie = forumCookieHeader(request);
  const attempt = async (withCookie) => {
    const h = withCookie && cookie ? { ...headers, Cookie: cookie } : headers;
    try {
      const res = await h2Fetch(target, { headers: h, redirect: 'follow' });
      const type = res.headers.get('content-type') || '';
      const good = res.ok && !/text\/html/i.test(type);
      return { res, status: res.status, url: res.url || target, hasCookie: Boolean(cookie), good };
    } catch (err) {
      return { res: null, status: 502, url: target, hasCookie: Boolean(cookie), good: false, error: String(err?.message || err) };
    }
  };
  let out = await attempt(true);
  // A stale/invalid session bounces to /login/two-step (414/HTML); guests can still read attachments.
  if (!out.good && cookie) {
    try { await out.res?.body?.cancel?.(); } catch {}
    const guest = await attempt(false);
    if (guest.good) out = { ...guest, hasCookie: false };
  }
  return out;
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

export function fail(status, code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, status, payload: { errors: [error] } };
}

export function challengeOrFail(res, request) {
  if (isChallenge(res.status, res.text)) {
    if (!hasForumSession(request)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để cào dữ liệu này.');
    }
    return fail(403, 'scrape_blocked', 'voz.vn chặn cào trang này (Cloudflare).');
  }
  if (res.status === 404) return fail(404, 'not_found', 'voz.vn trả về 404.');
  if (!res.ok) return fail(res.status || 502, 'scrape_failed', `Không tải được trang voz.vn (HTTP ${res.status}).`);
  return null;
}

// ── Scrape writes: reply, reaction, direct message ───────────────────────────

// Cloudflare's bot check blocks non-GET requests from a plain fetch unless the
// browser's Origin + sec-fetch-* headers are sent; voz then answers 403 text/plain.
export const XHR_HEADERS = {
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'X-Requested-With': 'XMLHttpRequest',
  Accept: 'application/json',
  'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
};

export function cookieJarFrom(request) {
  const jar = new Map();
  for (const part of forumCookieHeader(request).split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return jar;
}

// voz rotates xf_session/xf_csrf on every response; a write must send back the
// pair that came with the page whose _xfToken it uses.
export function absorbSetCookies(res, jar) {
  const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of lines) {
    const pair = String(line).split(';')[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (/^(?:xf_[a-z0-9_]+|voz_m)$/i.test(name)) jar.set(name, pair.slice(eq + 1).trim());
  }
}

export function jarHeader(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

export function xfTokenFrom(html) {
  const m = /name="_xfToken"\s+value="([^"]+)"/.exec(html)
    || /csrf:\s*'([^']+)'/.exec(html)
    || /"csrf"\s*:\s*"([^"]+)"/.exec(html);
  return m ? decodeEntities(m[1]) : '';
}

export async function writeDoc(site, path, jar) {
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    'sec-ch-ua': XHR_HEADERS['sec-ch-ua'],
    'sec-ch-ua-mobile': XHR_HEADERS['sec-ch-ua-mobile'],
    'sec-ch-ua-platform': XHR_HEADERS['sec-ch-ua-platform'],
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await h2Fetch(`${site}${path}`, { headers, redirect: 'follow' });
    const text = await res.text();
    absorbSetCookies(res, jar);
    return { ok: res.ok, status: res.status, text, url: res.url || `${site}${path}` };
  } catch {
    return { ok: false, status: 502, text: '', url: `${site}${path}` };
  }
}

// `referer` is kept for callers but never sent: CF challenges a Referer over Node's TLS.
export async function writePost(site, path, payload, jar, referer) {
  void referer;
  const headers = {
    'User-Agent': BROWSER_UA,
    // Exactly this: with "application/json; charset=utf-8" XenForo ignores the
    // JSON body (message/_xfToken/_xfResponseType all read as empty) and answers HTML.
    'Content-Type': 'application/json',
    Origin: site,
    ...XHR_HEADERS,
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await h2Fetch(`${site}${path}`, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual' });
    const text = await res.text();
    absorbSetCookies(res, jar);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, text, json, location: res.headers.get('location') || '' };
  } catch {
    return { ok: false, status: 502, text: '', json: null, location: '' };
  }
}

export async function writeUpload(site, path, formData, jar, referer) {
  void referer;
  const headers = {
    'User-Agent': BROWSER_UA,
    Origin: site,
    ...XHR_HEADERS,
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await h2Fetch(`${site}${path}`, { method: 'POST', headers, body: formData, redirect: 'manual' });
    const text = await res.text();
    absorbSetCookies(res, jar);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, text, json, location: res.headers.get('location') || '' };
  } catch {
    return { ok: false, status: 502, text: '', json: null, location: '' };
  }
}

// XF's non-ajax error page: last blockMessage outside <noscript>.
export function htmlErrorText(text) {
  const clean = String(text || '').replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
  const all = [...clean.matchAll(/class="blockMessage[^"]*"[^>]*>([\s\S]*?)<\/div>/g)]
    .map((m) => stripTags(m[1]).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return all.length ? all[all.length - 1].slice(0, 200) : '';
}

// XF answers ajax errors as {errors: [...] | {message}} or {errorHtml: {content}}.
export function writeError(result) {
  const j = result && result.json;
  if (!j && result && !result.ok) {
    const fromHtml = htmlErrorText(result.text);
    if (fromHtml) return fromHtml;
  }
  if (!j && result && result.ok && /<html/i.test(result.text || '')) {
    const fromHtml = htmlErrorText(result.text);
    if (fromHtml) return fromHtml;
  }
  if (j && typeof j === 'object') {
    const errors = j.errors;
    if (Array.isArray(errors) && errors.length) return stripTags(errors[0]);
    if (errors && typeof errors === 'object') {
      const first = Object.values(errors).find((v) => typeof v === 'string' && v);
      if (first) return stripTags(first);
    }
    if (typeof errors === 'string' && errors) return stripTags(errors);
    if (j.errorHtml && typeof j.errorHtml === 'object') {
      const text = stripTags(j.errorHtml.content || '');
      if (text) return text.slice(0, 200);
    }
  }
  if (!result || result.ok) return '';
  if (result.status === 403) return 'voz.vn từ chối thao tác này (403).';
  return `voz.vn trả về HTTP ${result.status || 502}.`;
}

export function writeFailure(result, message) {
  if (/cookies are required|security error|must be logged in/i.test(message)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để thực hiện thao tác này.');
  }
  const status = result && result.status && result.status !== 200 ? result.status : 400;
  return fail(status, 'scrape_write_failed', message);
}

// ── Profile wall: reads (wall post view + comments) ──────────────────────────

// fetchPage/loadProfileWallPost run on a request-shaped object; after a write the
// cookie jar has fresh xf_* values, so wrap it as a request for the follow-up reads.
export function jarRequest(jar) {
  return { headers: new Headers({ cookie: jarHeader(jar) }) };
}
