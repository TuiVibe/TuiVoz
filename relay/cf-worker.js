/** Cloudflare Worker relay: forwards voz.vn /api/* with the official app's exact header set. */

const UA_APP = 'VOZ/MA26';
const UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
const GUEST_KEY = '5tYQHu6ETKPFQ4W-fQGd_78ttL1LyZpD';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, accept, authorization, xf-api-key, cookie, x-relay-secret',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

// The official app sends exactly: User-Agent VOZ/MA26, then either
// Authorization: Bearer <token> or XF-Api-Key: <guest key>, plus Content-Type
// when there is a body. No Accept, Accept-Language, Cookie, Origin or Referer.
export function appHeaders(incoming, hasBody) {
  const out = new Headers();
  out.set('user-agent', UA_APP);
  const auth = incoming.get('authorization');
  if (auth) {
    out.set('authorization', auth);
  } else {
    const key = incoming.get('xf-api-key');
    if (key) out.set('xf-api-key', key);
  }
  if (hasBody) {
    const raw = (incoming.get('content-type') || '').trim();
    const base = raw.split(';')[0].trim().toLowerCase();
    if (base) out.set('content-type', base === 'multipart/form-data' ? raw : base);
  }
  return out;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

async function probe(url, init) {
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    return {
      status: res.status,
      ct: (res.headers.get('content-type') || '').split(';')[0],
      len: text.length,
      cf: /you have been blocked|just a moment|attention required/i.test(text),
      head: text.replace(/\s+/g, ' ').slice(0, 120),
    };
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

async function selftest() {
  const egress = await fetch('https://api.ipify.org?format=json')
    .then((r) => r.json()).then((j) => j.ip || '').catch(() => '');
  return {
    egress,
    appNodes: await probe('https://voz.vn/api/nodes', {
      headers: { 'User-Agent': UA_APP, 'XF-Api-Key': GUEST_KEY },
    }),
    appToken: await probe('https://voz.vn/api/oauth2/token', {
      method: 'POST',
      headers: { 'User-Agent': UA_APP, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=authorization_code&client_id=2424906941304717&redirect_uri=vozma26://oauth&code=bogus&code_verifier=bogusverifierbogusverifierbogusverifierbogusverifier000000',
    }),
    html: await probe('https://voz.vn/', { headers: { 'User-Agent': UA_CHROME, Accept: 'text/html' } }),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === '/health') return json({ ok: true, worker: 'voz-relay', ts: Date.now() });
    if (url.pathname === '/selftest') return json(await selftest());
    if (!url.pathname.startsWith('/api/')) return json({ error: 'only /api/* is proxied' }, 403);
    if (env && env.RELAY_SECRET && request.headers.get('x-relay-secret') !== env.RELAY_SECRET) {
      return json({ error: 'bad_secret' }, 401);
    }
    const method = request.method.toUpperCase();
    const hasBody = !['GET', 'HEAD'].includes(method);
    const headers = appHeaders(request.headers, hasBody);
    try {
      const upstream = await fetch(`https://voz.vn${url.pathname}${url.search}`, {
        method,
        headers,
        body: hasBody ? await request.arrayBuffer() : undefined,
        redirect: 'manual',
      });
      const out = new Headers(CORS);
      const ct = upstream.headers.get('content-type');
      if (ct) out.set('content-type', ct);
      const location = upstream.headers.get('location');
      if (location) out.set('location', location);
      out.set('x-relay', 'cf-worker');
      out.set('cache-control', 'no-store');
      return new Response(upstream.body, { status: upstream.status, headers: out });
    } catch (err) {
      return json({ error: 'upstream_unreachable', detail: String(err?.message || err) }, 502);
    }
  },
};
