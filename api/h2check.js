/** Probe: can this deployment reach voz.vn/api over HTTP/2 with the app UA? (temporary; delete after check) */

import { vozApiFetch } from './_vozapi.js';

const GUEST_KEY = '5tYQHu6ETKPFQ4W-fQGd_78ttL1LyZpD';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

async function probe(label, run) {
  try {
    const res = await run();
    const text = await res.text();
    return {
      label,
      status: res.status,
      ct: (res.headers.get('content-type') || '').split(';')[0],
      len: text.length,
      head: text.replace(/\s+/g, ' ').slice(0, 140),
    };
  } catch (err) {
    return { label, error: String(err?.message || err) };
  }
}

export async function runCheck() {
  const nodes = await probe('nodes', () => vozApiFetch('https://voz.vn/api/nodes', { headers: { 'xf-api-key': GUEST_KEY } }));
  const token = await probe('token', () => vozApiFetch('https://voz.vn/api/oauth2/token', {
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
  const html = await probe('html', () => vozApiFetch('https://voz.vn/', { headers: { 'user-agent': CHROME_UA, accept: 'text/html' } }));
  return { nodes, token, html };
}

export default async function handler(request, response) {
  const result = await runCheck();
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
