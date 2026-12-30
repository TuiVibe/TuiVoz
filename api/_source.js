/** REST ↔ HTML-scrape source switch: mode resolution, 24h retry breaker, scrape bridge. */

import { scrapeXf, isChallenge } from './_scrape.js';

export const API_SOURCE_MODES = ['auto', 'api', 'scrape'];
// Auto is the default: REST first (HTTP/2 + app UA via _vozapi), Cloudflare block
// trips the breaker and falls back to the HTML scraper, retrying REST after 24h.
export const API_SOURCE_DEFAULT = 'auto';
// "Tự động" retries voz's REST API once a day after Cloudflare starts blocking it.
export const BLOCK_RETRY_MS = 24 * 60 * 60 * 1000;
const TRANSIENT_RETRY_MS = 5 * 60 * 1000;

// Per-isolate breaker; one 403 probe per cold start is the worst case.
const breaker = { restDownUntil: 0, lastRestStatus: 0, reason: '', checkedAt: 0 };

function envValue(name) {
  return globalThis.process?.env?.[name] || '';
}

function cookieValue(header, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`, 'i').exec(String(header || ''));
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]).trim();
  } catch {
    return m[1].trim();
  }
}

// Header (web SPA) > cookie > env pin > 'auto'.
export function resolveSourceMode(request) {
  const header = String(request?.headers?.get('x-tuivoz-source') || '').trim().toLowerCase();
  if (API_SOURCE_MODES.includes(header)) return header;
  const cookie = cookieValue(request?.headers?.get('cookie'), 'tuivoz_source').toLowerCase();
  if (API_SOURCE_MODES.includes(cookie)) return cookie;
  const fromEnv = String(envValue('VOZ_API_SOURCE')).trim().toLowerCase();
  if (API_SOURCE_MODES.includes(fromEnv)) return fromEnv;
  return API_SOURCE_DEFAULT;
}

export function breakerOpen() {
  return Date.now() < breaker.restDownUntil;
}

export function retryAfterSeconds() {
  return breaker.restDownUntil > Date.now() ? Math.ceil((breaker.restDownUntil - Date.now()) / 1000) : 0;
}

// '' = looks like a real XenForo API reply; 'blocked' = Cloudflare/removed API; 'transient' = blip.
export function restFailureKind(status, text) {
  const body = String(text || '').slice(0, 4000);
  if (status === 403 || status === 429) {
    if (isChallenge(status, body) || /cloudflare|cf-ray|__cf_chl|attention required/i.test(body)) return 'blocked';
  }
  if (status >= 500) return 'transient';
  if (status === 404 && !/^\s*[{[]/.test(body)) return 'blocked';
  return '';
}

export function noteRestSuccess() {
  breaker.restDownUntil = 0;
  breaker.lastRestStatus = 200;
  breaker.reason = '';
  breaker.checkedAt = Date.now();
}

export function noteRestFailure(kind, status) {
  breaker.lastRestStatus = Number(status) || 0;
  breaker.checkedAt = Date.now();
  if (kind === 'blocked') {
    breaker.restDownUntil = Date.now() + BLOCK_RETRY_MS;
    breaker.reason = 'blocked';
  } else if (kind === 'transient' && !breakerOpen()) {
    breaker.restDownUntil = Date.now() + TRANSIENT_RETRY_MS;
    breaker.reason = 'transient';
  }
}

// Classify a REST reply and update the breaker; '' means the API answered properly.
export function noteRestResponse(status, text) {
  const kind = restFailureKind(status, text);
  if (!kind) {
    noteRestSuccess();
    return '';
  }
  noteRestFailure(kind, status);
  return kind;
}

export function resetSourceBreaker() {
  breaker.restDownUntil = 0;
  breaker.reason = '';
  breaker.checkedAt = Date.now();
}

export function sourceStatus(mode = API_SOURCE_DEFAULT) {
  const retryAfter = retryAfterSeconds();
  // 'scrape' mode never touches REST; 'auto' only when the breaker tripped; 'api' always REST.
  const usingScrape = mode === 'scrape' || (mode === 'auto' && retryAfter > 0);
  return {
    active: usingScrape ? 'scrape' : 'rest',
    restDownUntil: breaker.restDownUntil || 0,
    retryAfterSeconds: retryAfter,
    lastRestStatus: breaker.lastRestStatus,
    reason: breaker.reason,
    checkedAt: breaker.checkedAt || 0,
  };
}

export function sourceHeaders(source) {
  const headers = { 'X-TuiVoz-Source': source };
  const retry = retryAfterSeconds();
  if (retry > 0) headers['X-TuiVoz-Rest-Retry-After'] = String(Math.floor((Date.now() + retry * 1000) / 1000));
  return headers;
}

// Which transport a request should try first: { mode, rest }.
export function resolveTransport(request) {
  const mode = resolveSourceMode(request);
  return { mode, rest: mode === 'api' || (mode === 'auto' && !breakerOpen()) };
}

// Scrape an XF path into an XF-REST-shaped result (never throws).
export async function scrapeCall({ request, xfPath, query, site = 'https://voz.vn', method = 'GET', body = null, forumCookie = '', rawBody = null, contentType = '' }) {
  try {
    const res = await scrapeXf({ request, xfPath, query, site, method, body, forumCookie, rawBody, contentType });
    return { ...res, source: 'scrape' };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      source: 'scrape',
      payload: { errors: [{ code: 'scrape_error', message: String(err?.message || err) }] },
    };
  }
}
