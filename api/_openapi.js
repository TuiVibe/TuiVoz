/** OpenAPI 3.1 spec for the TuiVoz JSON API v1 + MCP endpoint. */

const ok = (description = 'Envelope { ok: true, data }') => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } },
});
const err = { description: 'Envelope { ok: false, error }', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } };
const page = { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } };
const idParam = (name) => ({ name, in: 'path', required: true, schema: { type: 'integer', minimum: 1 } });
const jsonBody = (properties, required = []) => ({
  required: true,
  content: {
    'application/json': {
      schema: { type: 'object', properties, required, additionalProperties: true },
    },
  },
});
const str = { type: 'string' };
const int = { type: 'integer' };

export function openApiSpec(origin) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'TuiVoz API',
      version: '1.0.0',
      description: 'JSON API v1 for voz.vn via TuiVoz, plus an MCP (Model Context Protocol) '
        + 'Streamable HTTP endpoint at POST /api/mcp for Muse and other MCP clients. '
        + 'Public reads work without auth; account endpoints need a stable API key from '
        + `${origin}/connect-muse sent as Authorization: Bearer <key>.`,
    },
    servers: [{ url: origin }],
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/mcp': {
        post: {
          operationId: 'mcp',
          summary: 'MCP Streamable HTTP endpoint (JSON-RPC 2.0, stateless)',
          description: 'Methods: initialize, ping, tools/list, tools/call. Tools: forum_stats, '
            + 'list_nodes, list_threads, list_forum_threads, get_thread, search, get_me, '
            + 'list_alerts, list_conversations, get_conversation, reply_to_thread, '
            + 'create_thread, react_to_post, get_profile_post, comment_profile_post. Notifications return HTTP 202.',
          requestBody: jsonBody({ jsonrpc: str, id: {}, method: str, params: { type: 'object' } }, ['jsonrpc', 'method']),
          responses: { 200: ok('JSON-RPC response'), 202: { description: 'Notification accepted' }, 405: err },
        },
      },
      '/api/v1/config': { get: { operationId: 'getConfig', summary: 'OAuth/API config', security: [], responses: { 200: ok() } } },
      '/api/v1/source': {
        get: {
          operationId: 'getSourceStatus',
          summary: 'Data source status (REST API vs HTML scrape fallback)',
          description: 'Reports whether voz.vn REST API is usable or the server is scraping HTML instead. '
            + 'Request header X-TuiVoz-Source: auto|api|scrape picks the mode per request; '
            + 'response header X-TuiVoz-Source echoes the transport used.',
          security: [],
          responses: { 200: ok('{ mode, active, restDownUntil, retryAfterSeconds, lastRestStatus, reason }') },
        },
      },
      '/api/v1/source/reset': {
        post: {
          operationId: 'resetSourceBreaker',
          summary: 'Clear the REST-failure breaker so the next call retries the REST API',
          security: [],
          responses: { 200: ok() },
        },
      },
      '/api/v1/auth/token': {
        get: {
          operationId: 'getSessionToken',
          summary: 'Stable-key status from the web login cookie (browser only)',
          description: 'Requires the voz_session cookie from a TuiVoz web login and header '
            + 'X-TuiVoz-Token-Page: 1. Used by the /connect-muse page; bearer tokens are not accepted here.',
          security: [],
          parameters: [{ name: 'X-TuiVoz-Token-Page', in: 'header', required: true, schema: { type: 'string', enum: ['1'] } }],
          responses: { 200: ok('{ token, stable, has_key, me, accounts }'), 401: err },
        },
      },
      '/api/v1/auth/key': {
        post: {
          operationId: 'createStableKey',
          summary: 'Create/replace the stable API key (browser cookie only, shown once)',
          security: [],
          parameters: [{ name: 'X-TuiVoz-Token-Page', in: 'header', required: true, schema: { type: 'string', enum: ['1'] } }],
          responses: { 200: ok('{ token, stable, has_key, me }'), 401: err },
        },
      },
      '/api/v1/auth/key/revoke': {
        post: {
          operationId: 'revokeStableKey',
          summary: 'Revoke the stable API key (browser cookie only)',
          security: [],
          parameters: [{ name: 'X-TuiVoz-Token-Page', in: 'header', required: true, schema: { type: 'string', enum: ['1'] } }],
          responses: { 200: ok('{ revoked, stable, has_key, me }'), 401: err },
        },
      },
      '/api/v1/auth/status': { get: { operationId: 'authStatus', summary: 'Session status', responses: { 200: ok() } } },
      '/api/v1/me': { get: { operationId: 'getMe', summary: 'Current account (guest without token)', responses: { 200: ok() } } },
      '/api/v1/stats': { get: { operationId: 'getStats', summary: 'Forum statistics', security: [], responses: { 200: ok() } } },
      '/api/v1/nodes': { get: { operationId: 'listNodes', summary: 'Forum node tree', security: [], responses: { 200: ok() } } },
      '/api/v1/threads': {
        get: {
          operationId: 'listThreads',
          summary: 'Newest threads feed',
          security: [],
          parameters: [page, { name: 'order', in: 'query', schema: { type: 'string', default: 'post_date' } }],
          responses: { 200: ok() },
        },
        post: {
          operationId: 'createThread',
          summary: 'Create thread (login required)',
          requestBody: jsonBody({ node_id: int, title: str, message: str, prefix_id: int }, ['node_id', 'title', 'message']),
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/forums/{id}/threads': {
        get: {
          operationId: 'listForumThreads',
          summary: 'Threads in a forum',
          security: [],
          parameters: [idParam('id'), page],
          responses: { 200: ok() },
        },
      },
      '/api/v1/threads/{id}': {
        get: {
          operationId: 'getThread',
          summary: 'Thread + posts page',
          security: [],
          parameters: [idParam('id'), page],
          responses: { 200: ok() },
        },
      },
      '/api/v1/posts': {
        post: {
          operationId: 'createPost',
          summary: 'Reply to a thread (login required)',
          requestBody: jsonBody({ thread_id: int, message: str }, ['thread_id', 'message']),
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/posts/{id}/react': {
        post: {
          operationId: 'reactToPost',
          summary: 'React to a post (login required)',
          parameters: [idParam('id')],
          requestBody: jsonBody({ reaction_id: int }, ['reaction_id']),
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/search': {
        post: {
          operationId: 'search',
          summary: 'Create a search (returns search_id; fetch results via GET /api/v1/search/{id})',
          requestBody: jsonBody({ keywords: str, search_type: str, order: str }, ['keywords']),
          responses: { 200: ok() },
        },
      },
      '/api/v1/search/{id}': {
        get: { operationId: 'getSearchResults', summary: 'Search results page', parameters: [idParam('id'), page], responses: { 200: ok() } },
      },
      '/api/v1/alerts': {
        get: {
          operationId: 'listAlerts',
          summary: 'Alerts (login required)',
          parameters: [page, { name: 'unread', in: 'query', schema: { type: 'integer', enum: [0, 1] } }],
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/conversations': {
        get: {
          operationId: 'listConversations',
          summary: 'DM conversations (login required)',
          parameters: [page, { name: 'unread', in: 'query', schema: { type: 'integer', enum: [0, 1] } }],
          responses: { 200: ok(), 401: err },
        },
        post: {
          operationId: 'createConversation',
          summary: 'Start a DM conversation (login required)',
          requestBody: jsonBody({ recipient_ids: { type: 'array', items: int }, title: str, message: str }, ['recipient_ids', 'title', 'message']),
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/conversations/{id}': {
        get: {
          operationId: 'getConversation',
          summary: 'Conversation + messages (login required)',
          parameters: [idParam('id'), page],
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/conversation-messages': {
        post: {
          operationId: 'replyConversation',
          summary: 'Reply in a DM conversation (login required)',
          requestBody: jsonBody({ conversation_id: int, message: str }, ['conversation_id', 'message']),
          responses: { 200: ok(), 401: err },
        },
      },
      '/api/v1/users/find': {
        get: {
          operationId: 'findUser',
          summary: 'Find user by username',
          parameters: [{ name: 'username', in: 'query', required: true, schema: str }],
          responses: { 200: ok() },
        },
      },
      '/api/v1/users/{id}': {
        get: { operationId: 'getUser', summary: 'Member profile', parameters: [idParam('id')], responses: { 200: ok() } },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Stable TuiVoz API key from /connect-muse (tvk_…; session kept server-side). '
            + 'X-Voz-Session header is also accepted by the API.',
        },
      },
      schemas: {
        Envelope: {
          type: 'object',
          properties: { ok: { type: 'boolean', const: true }, data: { type: 'object', additionalProperties: true } },
          required: ['ok', 'data'],
        },
        ErrorEnvelope: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: false },
            error: {
              type: 'object',
              properties: { code: str, message: str, status: int, details: {} },
              required: ['code', 'message', 'status'],
            },
          },
          required: ['ok', 'error'],
        },
      },
    },
  };
}
