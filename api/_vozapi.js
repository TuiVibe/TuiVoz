/** HTTP/2 transport for voz.vn (Node runtime): Cloudflare challenges Node's HTTP/1.1 fetch and any Referer header. */

import http2 from 'node:http2';

const APP_UA = 'VOZ/MA26';
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
// h2-illegal headers, plus the ones that break on voz: referer trips Cloudflare's
// challenge, accept-encoding is not auto-decoded here, content-length is recomputed.
const SKIPPED_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade',
  'host', 'http2-settings', 'te', 'referer', 'accept-encoding', 'content-length',
]);

const sessions = new Map();

function h2Session(origin) {
  const current = sessions.get(origin);
  if (current && !current.closed && !current.destroyed) return current;
  const session = http2.connect(origin);
  sessions.set(origin, session);
  const drop = () => { if (sessions.get(origin) === session) sessions.delete(origin); };
  session.on('error', drop);
  session.on('close', drop);
  session.on('goaway', drop);
  return session;
}

function dropSession(origin) {
  const session = sessions.get(origin);
  sessions.delete(origin);
  try { session?.destroy(); } catch { /* already gone */ }
}

function toBuffer(body) {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(String(body), 'utf8');
}

// FormData must be serialized here: `fetch` used to set the multipart boundary itself.
async function prepareBody(headers, rawBody) {
  if (rawBody === undefined || rawBody === null) return null;
  if (typeof FormData !== 'undefined' && rawBody instanceof FormData) {
    const probe = new Request('https://voz.vn/', { method: 'POST', body: rawBody });
    if (!headers.has('content-type')) headers.set('content-type', probe.headers.get('content-type') || '');
    return Buffer.from(await probe.arrayBuffer());
  }
  return toBuffer(rawBody);
}

function headFor(method, url, headers, body) {
  const out = { ':method': method, ':path': `${url.pathname}${url.search}` };
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (SKIPPED_HEADERS.has(key)) continue;
    out[key] = value;
  }
  if (body) out['content-length'] = String(body.byteLength);
  return out;
}

function responseFrom(status, rawHeaders, buffer, url) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (name.startsWith(':')) continue;
    if (name === 'set-cookie') {
      for (const item of Array.isArray(value) ? value : [value]) headers.append('set-cookie', item);
      continue;
    }
    if (value !== undefined) headers.set(name, String(Array.isArray(value) ? value.join(', ') : value));
  }
  const empty = status === 204 || status === 205 || status === 304 || buffer.byteLength === 0;
  const res = new Response(empty ? null : buffer, { status, headers });
  // callers read res.url (redirect targets) like with fetch
  try { Object.defineProperty(res, 'url', { value: url, configurable: true }); } catch { /* frozen */ }
  return res;
}

function sendOnce(target, method, headers, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    let req;
    try {
      req = h2Session(url.origin).request(headFor(method, url, headers, body));
    } catch (err) {
      reject(err);
      return;
    }
    let status = 0;
    let raw = null;
    const chunks = [];
    const timer = setTimeout(() => {
      try { req.close(); } catch { /* torn down */ }
      reject(new Error('h2Fetch timeout'));
    }, TIMEOUT_MS);
    req.on('response', (h) => { status = Number(h[':status']) || 0; raw = h; });
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      clearTimeout(timer);
      if (!raw || !status) { reject(new Error('h2Fetch empty response')); return; }
      resolve(responseFrom(status, raw, Buffer.concat(chunks), target));
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end(body || undefined);
  });
}

async function sendWithRetry(target, method, headers, body) {
  const origin = new URL(target).origin;
  try {
    return await sendOnce(target, method, headers, body);
  } catch (err) {
    // A reused h2 session may be dead after an isolate resume; retry once on a fresh one.
    dropSession(origin);
    return sendOnce(target, method, headers, body);
  }
}

// fetch-like Response over HTTP/2 for voz.vn; headers are passed through except the
// stripped ones above (notably Referer).
export async function h2Fetch(target, init = {}) {
  const headers = new Headers(init.headers || {});
  const body = await prepareBody(headers, init.body);
  let url = String(target);
  let method = String(init.method || 'GET').toUpperCase();
  let payload = body;
  for (let hop = 0; ; hop++) {
    const response = await sendWithRetry(url, method, headers, payload);
    const location = response.headers.get('location');
    const follow = (init.redirect || 'follow') !== 'manual';
    if (!follow || !REDIRECT_STATUS.has(response.status) || !location || hop >= MAX_REDIRECTS) return response;
    const next = new URL(location, url);
    if (next.protocol !== 'https:' && next.protocol !== 'http:') return response;
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      payload = null;
      headers.delete('content-type');
    }
    url = next.toString();
  }
}

// Forward a voz /api/* call through an external relay (Cloudflare Worker or a small
// Node relay) running on an IP Cloudflare does not block. Same path pass-through the
// relay publishes, with the shared secret in x-relay-secret.
const RELAY_FORWARD_HEADERS = ['accept', 'accept-language', 'content-type', 'authorization', 'xf-api-key', 'cookie', 'user-agent'];

export async function relayFetch(relayBase, target, init = {}) {
  if (!relayBase) throw new Error('relay_missing');
  const url = new URL(target);
  if (!/^(?:[a-z0-9-]+\.)*voz\.vn$/i.test(url.hostname)) throw new Error('relay_target_not_voz');
  const headers = new Headers();
  const source = new Headers(init.headers || {});
  for (const name of RELAY_FORWARD_HEADERS) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  const secret = (globalThis.process?.env?.VOZ_RELAY_SECRET || '').trim();
  if (secret) headers.set('x-relay-secret', secret);
  const body = toBuffer(init.body);
  if (body) headers.set('content-type', headers.get('content-type') || 'application/octet-stream');
  const relayUrl = `${String(relayBase).replace(/\/+$/, '')}${url.pathname}${url.search}`;
  const method = String(init.method || 'GET').toUpperCase();
  const res = await fetch(relayUrl, {
    method,
    headers,
    body: body && method !== 'GET' && method !== 'HEAD' ? body : undefined,
    redirect: 'manual',
  });
  return res;
}

// voz.vn /api/*: defaults to the official app UA (Cloudflare only lets that pair through).
export async function vozApiFetch(target, init = {}) {
  const headers = new Headers(init.headers || {});
  if (!headers.has('user-agent')) headers.set('user-agent', APP_UA);
  if (!headers.has('accept')) headers.set('accept', 'application/json');
  const next = { ...init, headers };
  const relay = (globalThis.process?.env?.VOZ_RELAY_URL || '').trim();
  if (relay) return relayFetch(relay, target, next);
  return h2Fetch(target, next);
}
