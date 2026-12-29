/** MCP server (Streamable HTTP, stateless) + Muse connect page; wraps JSON API v1. */

// Protocol revisions this stateless endpoint can speak.
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER_INFO = { name: 'tuivoz', title: 'TuiVoz (voz.vn)', version: '1.0.0' };
// Verbose upstream fields that bloat LLM context without adding meaning.
const DROP_KEYS = new Set([
  'avatar_urls', 'message_parsed', 'signature', 'custom_fields', 'user_title',
  'view_url', 'icon_url', 'banner_url', 'about', 'location', 'website',
  'permissions', 'can_edit', 'can_delete', 'can_reply', 'can_view',
  'is_ignored', 'is_followed', 'visitor_post_count', 'trophy_points',
]);

function mcpCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-Voz-Session, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Access-Control-Max-Age': '86400',
  };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store, max-age=0', ...mcpCorsHeaders() },
  });
}

// Deep-trim upstream payloads: drop verbose keys, cap arrays/strings.
function trim(value, depth = 0) {
  if (typeof value === 'string') return value.length > 4000 ? `${value.slice(0, 4000)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => trim(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  if (depth > 6) return undefined;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (DROP_KEYS.has(key)) continue;
    const trimmed = trim(item, depth + 1);
    if (trimmed !== undefined) out[key] = trimmed;
  }
  return out;
}

function pick(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null && obj[key] !== '') out[key] = trim(obj[key]);
  }
  return out;
}

const THREAD_KEYS = [
  'thread_id', 'title', 'username', 'user_id', 'node_id', 'prefix_id',
  'post_date', 'last_post_date', 'last_post_username', 'last_post_id',
  'reply_count', 'view_count', 'sticky', 'discussion_open', 'first_post_id',
];
const POST_KEYS = [
  'post_id', 'thread_id', 'username', 'user_id', 'post_date', 'position',
  'message', 'reaction_score', 'is_first_post',
];

function slimThreads(data) {
  const out = pick(data, ['pagination']);
  if (Array.isArray(data?.sticky)) out.sticky = data.sticky.slice(0, 30).map((t) => pick(t, THREAD_KEYS));
  if (Array.isArray(data?.threads)) out.threads = data.threads.slice(0, 30).map((t) => pick(t, THREAD_KEYS));
  return Object.keys(out).length ? out : trim(data);
}

function slimThread(data) {
  const out = {};
  if (data?.thread) out.thread = pick(data.thread, [...THREAD_KEYS, 'forum', 'can_reply']);
  if (Array.isArray(data?.posts)) out.posts = data.posts.slice(0, 30).map((p) => pick(p, POST_KEYS));
  if (data?.pagination) out.pagination = data.pagination;
  return Object.keys(out).length ? out : trim(data);
}

function slimNodes(data) {
  const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
  if (!nodes.length) return trim(data);
  return {
    nodes: nodes.slice(0, 200).map((n) => pick(n, [
      'node_id', 'title', 'node_type_id', 'parent_node_id', 'description', 'display_order',
    ])),
  };
}

function slimSearch(data) {
  const out = pick(data, ['pagination']);
  if (data?.search) out.search = pick(data.search, ['search_id', 'search_date', 'result_count']);
  if (Array.isArray(data?.results)) {
    out.results = data.results.slice(0, 30).map((r) => {
      // Upstream shape is { type, id, result }; older shape used content.
      const content = r?.result || r?.content || {};
      const slim = content.post_id ? pick(content, POST_KEYS) : pick(content, THREAD_KEYS);
      const threadTitle = content?.Thread?.title;
      return {
        content_type: r?.type || r?.content_type,
        ...slim,
        ...(threadTitle ? { thread_title: threadTitle } : {}),
      };
    });
  }
  return Object.keys(out).length ? out : trim(data);
}

function intArg(args, name, { required = false, fallback } = {}) {
  const value = args?.[name];
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`Missing required argument: ${name}`);
    return fallback;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) throw new Error(`Argument ${name} must be a non-negative integer`);
  return num;
}

function strArg(args, name, { required = false } = {}) {
  const value = typeof args?.[name] === 'string' ? args[name].trim() : '';
  if (!value && required) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function pageQuery(args) {
  const page = intArg(args, 'page', { fallback: 1 });
  return page > 1 ? `?page=${page}` : '';
}

const idProp = (description) => ({ type: 'integer', minimum: 1, description });
const pageProp = { type: 'integer', minimum: 1, default: 1, description: '1-based page number' };
const messageProp = { type: 'string', description: 'Message text (BBCode supported)' };

// Each tool maps to one (or two, for search) internal /api/v1 calls.
const TOOLS = [
  {
    name: 'forum_stats',
    title: 'Forum statistics',
    description: 'Get voz.vn forum statistics (members, threads, posts, online users). Public, no login needed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => trim((await call('GET', '/api/v1/stats')).data),
  },
  {
    name: 'list_nodes',
    title: 'List forum nodes',
    description: 'List voz.vn forum nodes (categories/forums) with node_id and title. Use node_id for list_forum_threads and create_thread. Public.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => slimNodes((await call('GET', '/api/v1/nodes')).data),
  },
  {
    name: 'list_threads',
    title: 'List newest threads',
    description: 'List threads across the forum, newest first by default. Public.',
    inputSchema: {
      type: 'object',
      properties: {
        page: pageProp,
        order: { type: 'string', enum: ['post_date', 'last_post_date', 'reply_count', 'view_count'], default: 'post_date' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const params = new URLSearchParams();
      const page = intArg(args, 'page', { fallback: 1 });
      if (page > 1) params.set('page', String(page));
      if (args?.order) params.set('order', String(args.order));
      const qs = params.toString();
      return slimThreads((await call('GET', `/api/v1/threads${qs ? `?${qs}` : ''}`)).data);
    },
  },
  {
    name: 'list_forum_threads',
    title: 'List threads in a forum',
    description: 'List threads inside one forum node (sticky threads included). Public for public forums.',
    inputSchema: {
      type: 'object',
      properties: { forum_id: idProp('Forum node_id from list_nodes'), page: pageProp },
      required: ['forum_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const forumId = intArg(args, 'forum_id', { required: true });
      return slimThreads((await call('GET', `/api/v1/forums/${forumId}/threads${pageQuery(args)}`)).data);
    },
  },
  {
    name: 'get_thread',
    title: 'Read a thread',
    description: 'Read a thread and one page of its posts (BBCode message text, author, date, position). Public for public threads.',
    inputSchema: {
      type: 'object',
      properties: { thread_id: idProp('Thread ID'), page: pageProp },
      required: ['thread_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const threadId = intArg(args, 'thread_id', { required: true });
      return slimThread((await call('GET', `/api/v1/threads/${threadId}${pageQuery(args)}`)).data);
    },
  },
  {
    name: 'search',
    title: 'Search posts',
    description: 'Search voz.vn posts by keywords, optionally restricted to one member via username (empty keywords + username lists that member\'s newest posts). Returns the first page of results. Login may be required by voz for search.',
    inputSchema: {
      type: 'object',
      properties: {
        keywords: { type: 'string', description: 'Search keywords (may be empty when username is given)' },
        username: { type: 'string', description: 'Only posts by this member' },
        page: pageProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const keywords = strArg(args, 'keywords');
      const username = strArg(args, 'username');
      if (!keywords && !username) throw new Error('Missing required argument: keywords or username');
      const body = { keywords };
      if (username) body.c = { users: username };
      const created = (await call('POST', '/api/v1/search', body)).data;
      if (Array.isArray(created?.results)) return slimSearch(created);
      const searchId = created?.search?.search_id || created?.search_id;
      if (!searchId) return slimSearch(created);
      return slimSearch((await call('GET', `/api/v1/search/${searchId}${pageQuery(args)}`)).data);
    },
  },
  {
    name: 'get_me',
    title: 'Current account',
    description: 'Get the logged-in voz.vn account for the bearer session token (guest info when no token).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => trim((await call('GET', '/api/v1/me')).data),
  },
  {
    name: 'list_alerts',
    title: 'List alerts',
    description: 'List account alerts/notifications. Requires login token.',
    inputSchema: {
      type: 'object',
      properties: { page: pageProp, unread_only: { type: 'boolean', default: false } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const params = new URLSearchParams();
      const page = intArg(args, 'page', { fallback: 1 });
      if (page > 1) params.set('page', String(page));
      if (args?.unread_only) params.set('unread', '1');
      const qs = params.toString();
      return trim((await call('GET', `/api/v1/alerts${qs ? `?${qs}` : ''}`)).data);
    },
  },
  {
    name: 'list_conversations',
    title: 'List conversations (DMs)',
    description: 'List direct-message conversations. Requires login token.',
    inputSchema: {
      type: 'object',
      properties: { page: pageProp, unread_only: { type: 'boolean', default: false } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const params = new URLSearchParams();
      const page = intArg(args, 'page', { fallback: 1 });
      if (page > 1) params.set('page', String(page));
      if (args?.unread_only) params.set('unread', '1');
      const qs = params.toString();
      return trim((await call('GET', `/api/v1/conversations${qs ? `?${qs}` : ''}`)).data);
    },
  },
  {
    name: 'get_conversation',
    title: 'Read a conversation',
    description: 'Read one DM conversation and a page of its messages. Requires login token.',
    inputSchema: {
      type: 'object',
      properties: { conversation_id: idProp('Conversation ID'), page: pageProp },
      required: ['conversation_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const conversationId = intArg(args, 'conversation_id', { required: true });
      return trim((await call('GET', `/api/v1/conversations/${conversationId}${pageQuery(args)}`)).data);
    },
  },
  {
    name: 'reply_to_thread',
    title: 'Reply to a thread',
    description: 'Post a reply in a thread as the logged-in account. Requires login token. This publishes publicly.',
    inputSchema: {
      type: 'object',
      properties: { thread_id: idProp('Thread ID'), message: messageProp },
      required: ['thread_id', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (args, call) => {
      const threadId = intArg(args, 'thread_id', { required: true });
      const message = strArg(args, 'message', { required: true });
      const data = (await call('POST', '/api/v1/posts', { thread_id: threadId, message })).data;
      return data?.post ? pick(data.post, POST_KEYS) : trim(data);
    },
  },
  {
    name: 'create_thread',
    title: 'Create a thread',
    description: 'Create a new thread in a forum node as the logged-in account. Requires login token. This publishes publicly.',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: idProp('Forum node_id from list_nodes'),
        title: { type: 'string', description: 'Thread title' },
        message: messageProp,
        prefix_id: { type: 'integer', minimum: 0, description: 'Optional thread prefix ID' },
      },
      required: ['node_id', 'title', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (args, call) => {
      const body = {
        node_id: intArg(args, 'node_id', { required: true }),
        title: strArg(args, 'title', { required: true }),
        message: strArg(args, 'message', { required: true }),
      };
      const prefixId = intArg(args, 'prefix_id');
      if (prefixId) body.prefix_id = prefixId;
      const data = (await call('POST', '/api/v1/threads', body)).data;
      return data?.thread ? pick(data.thread, THREAD_KEYS) : trim(data);
    },
  },
  {
    name: 'react_to_post',
    title: 'React to a post',
    description: 'Add/change/remove a reaction on a post (reaction_id 1 = like on voz). Requires login token.',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: idProp('Post ID'),
        reaction_id: { type: 'integer', minimum: 1, description: 'Reaction ID (1 = like)' },
      },
      required: ['post_id', 'reaction_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args, call) => {
      const postId = intArg(args, 'post_id', { required: true });
      const reactionId = intArg(args, 'reaction_id', { required: true });
      return trim((await call('POST', `/api/v1/posts/${postId}/react`, { reaction_id: reactionId })).data);
    },
  },
  {
    name: 'get_profile_post',
    title: 'Read a profile post',
    description: 'Read a profile wall post and its comments by profile_post_id (from a mention alert URL). Requires login token.',
    inputSchema: {
      type: 'object',
      properties: { profile_post_id: idProp('Profile post ID'), page: pageProp },
      required: ['profile_post_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, call) => {
      const id = intArg(args, 'profile_post_id', { required: true });
      return trim((await call('GET', `/api/v1/profile-posts/${id}${pageQuery(args)}`)).data);
    },
  },
  {
    name: 'comment_profile_post',
    title: 'Comment on a profile post',
    description: 'Post a comment on a profile wall post as the logged-in account. Requires login token. This publishes publicly.',
    inputSchema: {
      type: 'object',
      properties: { profile_post_id: idProp('Profile post ID'), message: messageProp },
      required: ['profile_post_id', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (args, call) => {
      const id = intArg(args, 'profile_post_id', { required: true });
      const message = strArg(args, 'message', { required: true });
      return trim((await call('POST', `/api/v1/profile-posts/${id}/comments`, { message })).data);
    },
  },
];

function publicTool(tool) {
  const { run, ...rest } = tool;
  return rest;
}

// Internal /api/v1 call forwarding the MCP caller's auth headers.
function makeCaller(request, url, ctx) {
  return async (method, path, body) => {
    const headers = new Headers({ Accept: 'application/json' });
    for (const name of ['authorization', 'x-voz-session', 'x-tuivoz-key-hash', 'cookie', 'x-forum-cookie', 'x-tuivoz-source']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const init = { method, headers };
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(body);
    }
    const target = new URL(path, url.origin);
    const res = await ctx.handleV1(new Request(target, init), target, ctx.v1Ctx);
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!payload || payload.ok !== true) {
      const err = payload?.error || {};
      const message = err.message || `TuiVoz API HTTP ${res.status}`;
      throw new Error(err.code ? `${err.code}: ${message}` : message);
    }
    return payload;
  };
}

async function callTool(request, url, ctx, params) {
  const tool = TOOLS.find((t) => t.name === params?.name);
  if (!tool) throw Object.assign(new Error(`Unknown tool: ${params?.name || '(none)'}`), { rpcCode: -32602 });
  const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  try {
    const data = await tool.run(args, makeCaller(request, url, ctx));
    return {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data && typeof data === 'object' ? data : { value: data },
      isError: false,
    };
  } catch (err) {
    if (err?.rpcCode) throw err;
    // Tool failures are results, not protocol errors.
    return {
      content: [{ type: 'text', text: `Error: ${err?.message || err}` }],
      isError: true,
    };
  }
}

async function handleRpc(request, url, ctx, msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid Request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  try {
    switch (msg.method) {
      case 'initialize': {
        const wanted = msg.params?.protocolVersion;
        return rpcResult(msg.id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'TuiVoz MCP: read and post on voz.vn. Public reads work without auth; '
            + 'account tools need Authorization: Bearer <stable API key> from the /connect-muse page. '
            + 'When voz.vn blocks its REST API, TuiVoz scrapes HTML instead and account reads reuse the forum session saved with the key. '
        });
      }
      case 'ping':
        return rpcResult(msg.id, {});
      case 'tools/list':
        return rpcResult(msg.id, { tools: TOOLS.map(publicTool) });
      case 'tools/call':
        return rpcResult(msg.id, await callTool(request, url, ctx, msg.params));
      default:
        if (isNotification) return null;
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    if (isNotification) return null;
    return rpcError(msg.id, err?.rpcCode || -32603, err?.message || 'Internal error');
  }
}

export async function handleMcp(request, url, ctx) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: mcpCorsHeaders() });
  }
  // Stateless server: no SSE stream (GET) and no session to delete.
  if (request.method !== 'POST') {
    return new Response(JSON.stringify(rpcError(null, -32000, 'Method Not Allowed: use POST')), {
      status: 405,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'POST, OPTIONS',
        ...mcpCorsHeaders(),
      },
    });
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, 'Parse error'), 400);
  }
  if (Array.isArray(payload)) {
    const replies = [];
    for (const msg of payload) {
      const reply = await handleRpc(request, url, ctx, msg);
      if (reply) replies.push(reply);
    }
    if (!replies.length) return new Response(null, { status: 202, headers: mcpCorsHeaders() });
    return jsonResponse(replies);
  }
  const reply = await handleRpc(request, url, ctx, payload);
  if (!reply) return new Response(null, { status: 202, headers: mcpCorsHeaders() });
  return jsonResponse(reply);
}

// Standalone page: mint/copy the session token for Muse's Secure Vault.
export function connectPage(origin) {
  const mcpUrl = `${origin}/api/mcp`;
  const html = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Kết nối Muse — TuiVoz</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; background: #101418; color: #e8edf2; }
  main { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 22px; }
  .card { background: #1a2129; border: 1px solid #2c3644; border-radius: 12px; padding: 16px; margin: 16px 0; }
  textarea { width: 100%; box-sizing: border-box; min-height: 88px; background: #0c0f13; color: #e8edf2;
    border: 1px solid #2c3644; border-radius: 8px; padding: 10px; font-family: monospace; font-size: 12px; }
  button, a.btn { display: inline-block; background: #2f81f7; color: #fff; border: 0; border-radius: 8px;
    padding: 10px 16px; font-size: 15px; cursor: pointer; text-decoration: none; margin-top: 10px; }
  code { background: #0c0f13; padding: 2px 6px; border-radius: 6px; word-break: break-all; }
  .warn { color: #ffb86b; }
  .muted { color: #9fb0c3; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <h1>Kết nối Muse với TuiVoz</h1>
  <p class="muted">Trang này cấp <b>API key ổn định</b> cho tài khoản voz đang đăng nhập trên trình duyệt này,
  để Muse (hoặc client MCP/API khác) gọi TuiVoz thay bạn. Key không đổi khi phiên voz tự làm mới.</p>

  <div class="card" id="login-card" hidden>
    <p>Bạn chưa đăng nhập TuiVoz trên trình duyệt này.</p>
    <a class="btn" href="/login">Đăng nhập voz.vn</a>
    <p class="muted">Đăng nhập xong quay lại trang này.</p>
  </div>

  <div class="card" id="token-card" hidden>
    <p id="who"></p>
    <p class="muted" id="key-state"></p>
    <div id="key-box" hidden>
      <label for="token">API key (Bearer) — chỉ hiện lần này:</label>
      <textarea id="token" readonly autocomplete="off" spellcheck="false"></textarea>
      <button id="copy" type="button">Sao chép key</button>
    </div>
    <button id="create" type="button">Tạo API key mới</button>
    <button id="revoke" type="button" hidden>Thu hồi key</button>
    <p class="warn">⚠️ Key này tương đương mật khẩu đăng nhập voz của bạn (đọc/ghi bài, DM, thông báo).
    Chỉ dán vào Secure Vault của Muse, không chia sẻ cho ai khác. Tạo key mới sẽ huỷ key cũ;
    muốn thu hồi hẳn thì bấm Thu hồi key hoặc đăng xuất TuiVoz.</p>
  </div>

  <div class="card">
    <p><b>Cách kết nối Muse:</b></p>
    <ol>
      <li>MCP endpoint: <code>${mcpUrl}</code> (Streamable HTTP)</li>
      <li>Auth: API key dạng Bearer header <code>Authorization: Bearer &lt;key&gt;</code> — dán key ở trên vào Secure Vault khi Muse hỏi. Chỉ cần dán một lần.</li>
      <li>Không có token vẫn đọc được bài công khai (stats/nodes/threads); có token mới dùng được alerts, DM, đăng bài.</li>
    </ol>
    <p class="muted">Tài liệu API: <a href="/api/openapi.json">/api/openapi.json</a></p>
  </div>
  <p class="muted" id="status">Đang kiểm tra phiên đăng nhập…</p>
</main>
<script>
  const statusEl = document.getElementById('status');
  const headers = { 'X-TuiVoz-Token-Page': '1' };
  const call = (path, method) => fetch(path, { method, headers, credentials: 'same-origin' })
    .then(async (res) => ({ res, payload: await res.json().catch(() => null) }));
  const errorText = (res, payload, fallback) => {
    const err = payload && payload.error;
    if (!err) return fallback + ' (HTTP ' + (res ? res.status : '?') + ')';
    let text = err.message || fallback;
    if (err.code) text += ' [' + err.code + (err.status ? ' ' + err.status : '') + ']';
    if (err.details && err.details.reason) text += ' — ' + err.details.reason;
    return text;
  };
  const showKey = (key) => {
    document.getElementById('key-box').hidden = !key;
    if (key) document.getElementById('token').value = key;
  };
  const render = (data) => {
    document.getElementById('token-card').hidden = false;
    document.getElementById('who').textContent =
      'Tài khoản: ' + (data.me && data.me.username ? data.me.username : '(không rõ)');
    document.getElementById('revoke').hidden = !data.has_key;
    document.getElementById('create').hidden = !data.stable;
    document.getElementById('key-state').textContent = data.stable
      ? (data.has_key
        ? 'Đã có API key ổn định. Tạo key mới sẽ huỷ key cũ (Muse sẽ cần key mới).'
        : 'Chưa có API key. Bấm nút dưới để tạo.')
      : 'Server chưa bật kho lưu trữ: key bên dưới là session token tạm, sẽ hết hạn sau vài giờ.';
    if (data.token) showKey(data.token);
  };
  call('/api/v1/auth/token', 'GET')
    .then(({ res, payload }) => {
      if (!res.ok || !payload || !payload.ok) {
        document.getElementById('login-card').hidden = false;
        statusEl.textContent = errorText(res, payload, 'Chưa kiểm tra được phiên đăng nhập.');
        return;
      }
      render(payload.data);
      statusEl.textContent = '';
    })
    .catch(() => { statusEl.textContent = 'Không gọi được API — thử tải lại trang.'; });
  document.getElementById('create').addEventListener('click', async () => {
    statusEl.textContent = 'Đang tạo key…';
    const { res, payload } = await call('/api/v1/auth/key', 'POST').catch(() => ({}));
    if (!res || !res.ok || !payload || !payload.ok) {
      statusEl.textContent = errorText(res, payload, 'Không tạo được key.');
      return;
    }
    render(payload.data);
    statusEl.textContent = 'Đã tạo key mới. Hãy sao chép và dán vào Secure Vault của Muse ngay, key chỉ hiện lần này.';
  });
  document.getElementById('revoke').addEventListener('click', async () => {
    if (!confirm('Thu hồi API key? Muse sẽ không gọi TuiVoz được nữa cho tới khi bạn tạo key mới.')) return;
    const { res, payload } = await call('/api/v1/auth/key/revoke', 'POST').catch(() => ({}));
    if (!res || !res.ok || !payload || !payload.ok) {
      statusEl.textContent = errorText(res, payload, 'Không thu hồi được key.');
      return;
    }
    showKey(null);
    render(payload.data);
    statusEl.textContent = 'Đã thu hồi key.';
  });
  document.getElementById('copy').addEventListener('click', async () => {
    const box = document.getElementById('token');
    box.select();
    try {
      await navigator.clipboard.writeText(box.value);
      statusEl.textContent = 'Đã sao chép key.';
    } catch {
      document.execCommand('copy');
      statusEl.textContent = 'Đã sao chép key.';
    }
  });
</script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
