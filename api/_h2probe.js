/** Shared probe for /h2check*: can this Vercel region reach voz.vn/api over HTTP/2? (temporary; delete after check) */

import { vozApiFetch } from './_vozapi.js';

const GUEST_KEY = '5tYQHu6ETKPFQ4W-fQGd_78ttL1LyZpD';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
const BOGUS_BEARER = 'Bearer bogus-access-token-123';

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

export async function runCheck() {
  const region = process.env.VERCEL_REGION || '';
  const egress = await fetch('https://api.ipify.org?format=json').then((r) => r.json()).then((j) => j.ip || '').catch(() => '');
  const nodes = await probe(() => vozApiFetch('https://voz.vn/api/nodes', { headers: { 'xf-api-key': GUEST_KEY } }));
  const token = await probe(() => vozApiFetch('https://voz.vn/api/oauth2/token', {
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
  const html = await probe(() => vozApiFetch('https://voz.vn/', { headers: { 'user-agent': CHROME_UA, accept: 'text/html' } }));
  // Does a Bearer-authenticated request change Cloudflare's verdict from Vercel?
  // At home IP these answer 401 JSON {errors:[{code:"unauthorized"}]}; if Vercel sees the same JSON,
  // Cloudflare lets Bearer traffic through and OAuth-elsewhere + API-from-Vercel can work.
  const bearerMe = await probe(() => vozApiFetch('https://voz.vn/api/me/', { headers: { authorization: BOGUS_BEARER } }));
  const bearerNodes = await probe(() => vozApiFetch('https://voz.vn/api/nodes', { headers: { authorization: BOGUS_BEARER } }));
  const bearerPost = await probe(() => vozApiFetch('https://voz.vn/api/posts/', {
    method: 'POST',
    headers: { authorization: BOGUS_BEARER, 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: 1283658, message: 'x' }),
  }));
  const cookieMe = await probe(() => vozApiFetch('https://voz.vn/api/me/', { headers: { cookie: 'xf_user=1%2Cabc; voz_m=abc' } }));
  return { region, egress, nodes, token, html, bearerMe, bearerNodes, bearerPost, cookieMe };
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
