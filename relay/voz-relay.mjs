/** Relay chạy ở PC nhà (IP dân dụng): nhận /api/* từ Vercel rồi gọi voz.vn bằng HTTP/2 + UA VOZ/MA26. */

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { h2Fetch } from '../api/_vozapi.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const SECRET = (process.env.RELAY_SECRET || '').trim();
const MAX_BODY = 20 * 1024 * 1024;
const FORWARD = ['accept', 'accept-language', 'content-type', 'authorization', 'xf-api-key', 'cookie'];
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, accept, authorization, xf-api-key, cookie, x-relay-secret',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

function secretOk(req) {
  if (!SECRET) return true;
  const given = String(req.headers['x-relay-secret'] || '').trim();
  const a = Buffer.from(given);
  const b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://relay.local');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
  if (url.pathname === '/health') { json(res, 200, { ok: true, worker: 'node-relay', ts: Date.now() }); return; }
  if (!url.pathname.startsWith('/api/')) { json(res, 403, { error: 'only /api/* is proxied' }); return; }
  if (!secretOk(req)) { json(res, 401, { error: 'bad_secret' }); return; }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) { json(res, 413, { error: 'body_too_large' }); return; }
    chunks.push(chunk);
  }
  const body = chunks.length ? Buffer.concat(chunks) : null;
  const headers = new Headers();
  for (const name of FORWARD) {
    const value = req.headers[name];
    if (value) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  headers.set('user-agent', 'VOZ/MA26');
  const method = String(req.method || 'GET').toUpperCase();
  try {
    const up = await h2Fetch(`https://voz.vn${url.pathname}${url.search}`, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? null : body,
      redirect: 'manual',
    });
    const text = Buffer.from(await up.arrayBuffer());
    console.log(new Date().toISOString(), method, url.pathname, '=>', up.status); // no headers/body logged
    const out = { 'content-type': up.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'no-store', 'x-relay': 'node', ...CORS };
    const loc = up.headers.get('location');
    if (loc) out.location = loc;
    res.writeHead(up.status, out);
    res.end(text);
  } catch (err) {
    console.error(new Date().toISOString(), method, url.pathname, '=> relay_error', String(err?.message || err).slice(0, 120));
    json(res, 502, { error: 'upstream_unreachable', detail: String(err?.message || err).slice(0, 200) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`voz relay listening on http://${HOST}:${PORT} (secret: ${SECRET ? 'on' : 'off'})`);
});
