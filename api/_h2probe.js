/** Shared probe for /h2check*: can this Vercel region reach voz.vn/api over HTTP/2? (temporary; delete after check) */

import { h2Fetch, relayFetch, vozApiFetch } from './_vozapi.js';

const GUEST_KEY = '5tYQHu6ETKPFQ4W-fQGd_78ttL1LyZpD';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
const BOGUS_BEARER = 'Bearer bogus-access-token-123';

// Only allow the test relay URL passed by the caller if it is a *.workers.dev https link.
export function relayFrom(request) {
  // Test-only override: a relay URL in ?relay= is honoured only while no VOZ_RELAY_SECRET is set
  // (so the shared secret can never be sent to a caller-supplied host).
  const secretSet = Boolean((process.env.VOZ_RELAY_SECRET || '').trim());
  let raw = '';
  try { raw = new URL(request?.url || '/', 'http://x').searchParams.get('relay') || ''; } catch { raw = ''; }
  if (raw && !secretSet) {
    raw = String(raw).trim().replace(/\/+$/, '');
    return /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(?:workers\.dev|trycloudflare\.com|lhr\.life|localhost\.run)$/i.test(raw) ? raw : '';
  }
  const envRelay = String(process.env.VOZ_RELAY_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(envRelay) ? envRelay : '';
}

async function probe(run) {
  try {
    const res = await run();
    const text = await res.text();
    return {
      status: res.status,
      ct: (res.headers.get('content-type') || '').split(';')[0],
      len: text.length,
      cf: /you have been blocked|just a moment|attention required/i.test(text),
      head: text.replace(/\s+/g, ' ').slice(0, 90),
    };
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

export async function runCheck(relay = '') {
  const region = process.env.VERCEL_REGION || '';
  const egress = await fetch('https://api.ipify.org?format=json').then((r) => r.json()).then((j) => j.ip || '').catch(() => '');
  // With a relay URL, /api probes go Vercel → relay (Cloudflare Worker) → voz; HTML stays direct h2.
  const api = relay ? (target, init) => relayFetch(relay, target, init) : vozApiFetch;
  const nodes = await probe(() => api('https://voz.vn/api/nodes', { headers: { 'xf-api-key': GUEST_KEY } }));
  const token = await probe(() => api('https://voz.vn/api/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: '2424906941304717',
      redirect_uri: 'vozma26://oauth',
      code: 'bogus',
      code_verifier: 'bogusverifierbogusverifierbogusverifierbogusverifier000000',
    }),
  }));
  // HTML always goes direct h2 from Vercel (the relay only proxies /api/*).
  const html = await probe(() => h2Fetch('https://voz.vn/', { headers: { 'user-agent': CHROME_UA, accept: 'text/html' } }));
  const relayHealth = relay ? await probe(() => fetch(`${relay}/health`, { headers: { accept: 'application/json' } })) : null;
  // Does a Bearer-authenticated request change Cloudflare's verdict from Vercel?
  // At home IP these answer 401 JSON {errors:[{code:"unauthorized"}]}; if Vercel sees the same JSON,
  // Cloudflare lets Bearer traffic through and OAuth-elsewhere + API-from-Vercel can work.
  const bearerMe = await probe(() => api('https://voz.vn/api/me/', { headers: { authorization: BOGUS_BEARER } }));
  const bearerNodes = await probe(() => api('https://voz.vn/api/nodes', { headers: { authorization: BOGUS_BEARER } }));
  const bearerPost = await probe(() => api('https://voz.vn/api/posts/', {
    method: 'POST',
    headers: { authorization: BOGUS_BEARER, 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: 1283658, message: 'x' }),
  }));
  const cookieMe = await probe(() => api('https://voz.vn/api/me/', { headers: { cookie: 'xf_user=1%2Cabc; voz_m=abc' } }));
  const result = { region, egress, relay: relay || '', nodes, token, html, bearerMe, bearerNodes, bearerPost, cookieMe };
  if (relayHealth) result.relayHealth = relayHealth;
  return result;
}

export function reply(result, response) {
  const body = JSON.stringify(result);
  // Vercel Node runtime calls (req, res); the Web signature gets a Response back.
  if (response && typeof response.status === 'function' && typeof response.send === 'function') {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    response.status(200).send(body);
    return;
  }
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
