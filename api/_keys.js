/** Stable Muse API keys: server-side session store (KV REST or Vercel Blob). */

// A stable key (tvk_…) maps to the latest voz session kept server-side, so
// refresh rotation updates the store instead of killing the client's token.
// Only the SHA-256 hash of the key is stored; the session is AES-GCM
// encrypted with TUIVOZ_KEY_SECRET. Without storage/secret env this module
// reports unconfigured and callers fall back to stateless session tokens.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function env(name) {
  return globalThis.process?.env?.[name] || '';
}

function kvConfig() {
  const url = env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
  const token = env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null;
}

function blobToken() {
  return env('BLOB_READ_WRITE_TOKEN');
}

export function keyStoreConfigured() {
  return Boolean(env('TUIVOZ_KEY_SECRET') && (kvConfig() || blobToken()));
}

export function isStableKey(token) {
  return typeof token === 'string' && /^tvk_[A-Za-z0-9_-]{40,}$/.test(token);
}

function b64u(bytes) {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function encryptionKey() {
  const secret = env('TUIVOZ_KEY_SECRET');
  if (!secret) return null;
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptSession(session) {
  const key = await encryptionKey();
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(JSON.stringify(session)),
  );
  return { iv: b64u(iv), data: b64u(new Uint8Array(cipher)) };
}

async function decryptSession(record) {
  const key = await encryptionKey();
  if (!key || !record?.iv || !record?.data) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64u(record.iv) },
      key,
      unb64u(record.data),
    );
    return JSON.parse(decoder.decode(plain));
  } catch {
    return null;
  }
}

// ── Storage backends: Upstash/Vercel KV REST, else Vercel Blob (private) ──

async function kvCommand(command, key, value) {
  const kv = kvConfig();
  const init = {
    method: 'POST',
    headers: { Authorization: `Bearer ${kv.token}` },
  };
  if (value !== undefined) init.body = value;
  const res = await fetch(`${kv.url}/${command}/${encodeURIComponent(key)}`, init);
  if (!res.ok) throw new Error(`kv_${command}_failed_${res.status}`);
  const payload = await res.json().catch(() => null);
  return payload?.result ?? null;
}

const BLOB_API = 'https://blob.vercel-storage.com';

function blobHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${blobToken()}`,
    'x-api-version': '10',
    ...extra,
  };
}

function blobPathname(key) {
  return `tuivoz-keys/${key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
}

// Direct private URL from the store id inside the token: a plain GET is a
// simple operation, while list() is an advanced one (Hobby: 2,000/month —
// list-per-request suspended the store, §7.31).
function blobDirectUrl(pathname) {
  const match = /^vercel_blob_rw_([A-Za-z0-9]+)_/.exec(blobToken());
  if (!match) return null;
  return `https://${match[1].toLowerCase()}.private.blob.vercel-storage.com/${pathname}`;
}

async function storeGet(key) {
  if (kvConfig()) return kvCommand('get', key);
  const pathname = blobPathname(key);
  const url = blobDirectUrl(pathname);
  if (!url) throw new Error('blob_token_unrecognized');
  // cache=0: overwritten blobs may serve a cached copy for up to 60s.
  const res = await fetch(`${url}?cache=0`, { headers: blobHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`blob_get_failed_${res.status}`);
  return res.text();
}

async function storeSet(key, value) {
  if (kvConfig()) {
    await kvCommand('set', key, value);
    return;
  }
  const pathname = blobPathname(key);
  const res = await fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
    method: 'PUT',
    headers: blobHeaders({
      'Content-Type': 'application/json',
      access: 'private',
      'x-vercel-blob-access': 'private',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '0',
    }),
    body: value,
  });
  if (!res.ok) throw new Error(`blob_put_failed_${res.status}`);
}

async function storeDelete(key) {
  if (kvConfig()) {
    await kvCommand('del', key);
    return;
  }
  const url = blobDirectUrl(blobPathname(key));
  if (!url) return;
  const res = await fetch(`${BLOB_API}/delete`, {
    method: 'POST',
    headers: blobHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ urls: [url] }),
  });
  if (!res.ok) throw new Error(`blob_delete_failed_${res.status}`);
}

// ── Key records ────────────────────────────────────────────────────────────

const keyRecordId = (hash) => `tuivoz:key:${hash}`;
const userIndexId = (userId) => `tuivoz:user:${userId}`;

async function readRecord(hash) {
  const raw = await storeGet(keyRecordId(hash));
  if (!raw) return null;
  try {
    const record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return record && timingSafeEqual(record.hash || '', hash) ? record : null;
  } catch {
    return null;
  }
}

async function writeRecord(hash, session, meta) {
  const encrypted = await encryptSession(session);
  if (!encrypted) throw new Error('key_secret_missing');
  const now = new Date().toISOString();
  const record = {
    v: 1,
    hash,
    ...encrypted,
    user_id: meta.user_id,
    username: meta.username || '',
    created_at: meta.created_at || now,
    updated_at: now,
  };
  // Forum session cookie (HTML scrape fallback) stays sealed like the session.
  const forum = meta.forum_cookie ? await encryptSession({ cookie: meta.forum_cookie }) : meta.forum;
  if (forum) record.forum = forum;
  await storeSet(keyRecordId(hash), JSON.stringify(record));
  return record;
}

export async function hasStableKey(userId) {
  if (!keyStoreConfigured() || !userId) return false;
  try {
    return Boolean(await storeGet(userIndexId(userId)));
  } catch {
    return false;
  }
}

// Create (or replace) the stable key for a user; the key is shown once.
export async function createStableKey(session, me, extra = {}) {
  if (!keyStoreConfigured()) return null;
  const userId = me?.user_id;
  if (!userId) return null;
  const previousHash = await storeGet(userIndexId(userId)).catch(() => null);
  const key = `tvk_${b64u(crypto.getRandomValues(new Uint8Array(32)))}`;
  const hash = await sha256Hex(key);
  await writeRecord(hash, session, { user_id: userId, username: me.username, forum_cookie: extra?.forumCookie || '' });
  await storeSet(userIndexId(userId), hash);
  if (previousHash && previousHash !== hash) {
    resolveCache.delete(previousHash);
    await storeDelete(keyRecordId(previousHash)).catch(() => {});
  }
  return key;
}

export async function revokeStableKey(userId) {
  if (!keyStoreConfigured() || !userId) return false;
  const hash = await storeGet(userIndexId(userId)).catch(() => null);
  if (hash) resolveCache.delete(hash);
  if (hash) await storeDelete(keyRecordId(hash)).catch(() => {});
  await storeDelete(userIndexId(userId)).catch(() => {});
  return Boolean(hash);
}

// Short in-isolate cache so request bursts don't burn store quota (§7.31).
const resolveCache = new Map();
const RESOLVE_CACHE_MS = 30_000;

// Resolve a stable key to its latest stored session, or null.
export async function resolveStableKey(token) {
  if (!keyStoreConfigured() || !isStableKey(token)) return null;
  try {
    const hash = await sha256Hex(token);
    const cached = resolveCache.get(hash);
    if (cached && Date.now() - cached.at < RESOLVE_CACHE_MS) return cached.value;
    const record = await readRecord(hash);
    if (!record) return null;
    const session = await decryptSession(record);
    if (!session?.accounts?.[session.active]) return null;
    const value = { hash, record, session };
    resolveCache.set(hash, { at: Date.now(), value });
    return value;
  } catch {
    return null;
  }
}

// Persist a rotated session back under the same key hash.
export async function persistKeySession(hash, session) {
  if (!keyStoreConfigured() || !hash || !session?.accounts?.[session.active]) return false;
  try {
    const existing = await readRecord(hash);
    if (!existing) return false;
    await writeRecord(hash, session, existing);
    resolveCache.delete(hash);
    return true;
  } catch {
    return false;
  }
}

// Forum cookies saved with the key (HTML scrape fallback); never returned to clients.
export async function readKeyForumCookie(record) {
  if (!record?.forum) return '';
  try {
    const data = await decryptSession(record.forum);
    return typeof data?.cookie === 'string' ? data.cookie : '';
  } catch {
    return '';
  }
}
