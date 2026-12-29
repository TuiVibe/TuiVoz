/** HTML scraper: voz.vn pages → XenForo REST-shaped payloads (fallback when /api is blocked). */

const PER_PAGE = 20;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PREFIX_CLASS = {
  primary: 12, accent: 13, red: 14, green: 15, orange: 16, royalBlue: 17, gray: 18, olive: 19,
};

// voz.vn only has two reactions (Ưng / Gạch); the catalogue is normally /voz/reactions.
const REACTION_CATALOGUE = [
  { reaction_id: 1, title: 'Ưng', image_url: 'https://statics.voz.tech/styles/next/xenforo/reactions/popo/sweet_kiss.png', active: true },
  { reaction_id: 2, title: 'Gạch', image_url: 'https://statics.voz.tech/styles/next/xenforo/reactions/popo/beat_brick.png', active: true },
];

// ── Generic helpers ──────────────────────────────────────────────────────────

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const single = new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i');
  const m = re.exec(tag) || single.exec(tag);
  return m ? decodeEntities(m[1]) : '';
}

// XenForo abbreviates big counts per locale: "3,4K" (vi) / "74.5K" (en) / "118.502" (vi raw).
function parseCount(raw) {
  const text = String(raw || '').replace(/[^\d.,KMB+]/gi, '');
  if (!text) return 0;
  const m = /^([\d.,]+)\s*([KMB])?/i.exec(text);
  if (!m) return 0;
  const numText = m[1];
  const suffix = m[2];
  if (suffix) {
    // Last separator is the decimal mark whichever locale wrote it.
    const lastSep = Math.max(numText.lastIndexOf('.'), numText.lastIndexOf(','));
    let normalized = numText;
    if (lastSep >= 0) {
      normalized = numText.slice(0, lastSep).replace(/[.,]/g, '') + '.' + numText.slice(lastSep + 1);
    }
    const n = parseFloat(normalized) * ({ k: 1e3, m: 1e6, b: 1e9 }[suffix.toLowerCase()] || 1);
    return Number.isFinite(n) ? Math.round(n) : 0;
  }
  const n = parseInt(numText.replace(/[.,]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

function timeFromTag(tag) {
  const stamp = /\bdata-timestamp="(\d+)"/.exec(tag || '');
  if (stamp) return Number(stamp[1]);
  const iso = /\bdatetime="([^"]+)"/.exec(tag || '');
  if (!iso) return 0;
  const ms = Date.parse(iso[1]);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

// Inner HTML of a <div> whose opening tag starts at `start`.
function balancedDiv(html, start) {
  const gt = html.indexOf('>', start);
  if (gt < 0) return '';
  let depth = 1;
  const re = /<\/?div\b/gi;
  re.lastIndex = gt + 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth--;
      if (!depth) return html.slice(gt + 1, m.index);
    } else {
      depth++;
    }
  }
  return '';
}

function findPagination(html) {
  let current = 0;
  let last = 0;
  // Desktop pager marks the current page as a bare number in the active <li>.
  const cur = /pageNav-page--current[\s\S]{0,400}?<(?:a|span)[^>]*>\s*(\d+)\s*<\/(?:a|span)>/.exec(html);
  if (cur) current = Number(cur[1]);
  // Mobile pager prints "1/34" (vi) or "1 of 34" (en).
  const simple = /pageNavSimple-el--current[\s\S]{0,400}?(\d+)\s*(?:of|\/|trên)\s*(\d+)/.exec(html);
  if (simple) {
    if (!current) current = Number(simple[1]);
    last = Math.max(last, Number(simple[2]));
  }
  // The jump box pre-fills the NEXT page, so only its max is trustworthy.
  const jump = /js-pageJumpPage[^>]*min="\d+"[^>]*max="(\d+)"/.exec(html)
    || /js-pageJumpPage[^>]*value="\d+"[^>]*min="\d+"[^>]*max="(\d+)"/.exec(html);
  if (jump) last = Math.max(last, Number(jump[1]));
  return { current_page: current || 1, last_page: Math.max(last, current || 1) };
}

function withTotal(pagination, total) {
  return { ...pagination, per_page: PER_PAGE, total: Math.max(Number(total) || 0, 0) };
}

// ── Cookies / fetching ───────────────────────────────────────────────────────

// Forward only XenForo cookies (xf_session, xf_user, xf_csrf...) to voz.vn.
export function forumCookieHeader(request) {
  if (!request) return '';
  const custom = (request.headers.get('x-forum-cookie') || '').trim();
  const raw = custom || (request.headers.get('cookie') || '');
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => /^xf_[a-z0-9_]+=/i.test(part))
    .join('; ');
}

export function hasForumSession(request) {
  return /(?:^|;\s*)xf_(?:session|user)=/i.test(forumCookieHeader(request));
}

export function isChallenge(status, text) {
  if (status !== 403 && status !== 429 && status !== 503) return false;
  return /just a moment|attention required|cf-error-details|__cf_chl|cloudflare/i.test(String(text || '').slice(0, 6000));
}

async function fetchPage(site, request, path, { headers: extra } = {}) {
  const target = `${site}${path}`;
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    Referer: `${site}/`,
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
    ...(extra || {}),
  };
  const cookie = forumCookieHeader(request);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(target, { headers, redirect: 'follow' });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, url: res.url || target };
  } catch (err) {
    return { ok: false, status: 502, text: '', url: target, error: String(err?.message || err) };
  }
}

// ── Parsers: home / nodes ────────────────────────────────────────────────────

function parseNodeExtra(extra) {
  const data = {};
  if (!extra) return data;
  const linkTag = /<a\b[^>]*class="node-extra-title"[^>]*>/i.exec(extra)?.[0] || '';
  const href = attr(linkTag, 'href');
  const lm = /\/t\/(?:[^/"]*\.)?(\d+)\/post-(\d+)/.exec(href) || /\/t\/(?:[^/"]*\.)?(\d+)\/?/.exec(href);
  if (lm) {
    data.last_thread_id = Number(lm[1]);
    if (lm[2]) data.last_post_id = Number(lm[2]);
  }
  let title = attr(linkTag, 'title');
  if (!title) {
    const inner = /<a\b[^>]*class="node-extra-title"[^>]*>([\s\S]*?)<\/a>/i.exec(extra)?.[1] || '';
    title = stripTags(inner.replace(/<span class="label[^"]*"[^>]*>[\s\S]*?<\/span>/gi, '').replace(/<span class="label-append">[\s\S]*?<\/span>/gi, ''));
  }
  if (title) data.last_thread_title = title;
  const time = /<time\b[^>]*>/i.exec(extra)?.[0] || '';
  const ts = timeFromTag(time);
  if (ts) data.last_post_date = ts;
  const user = /<li class="node-extra-user">([\s\S]*?)<\/li>/i.exec(extra)?.[1] || '';
  const userTag = /<a\b[^>]*>/i.exec(user)?.[0] || '';
  const uid = attr(userTag, 'data-user-id');
  if (uid) data.last_post_user_id = Number(uid);
  const uname = stripTags(user.replace(/<a\b[^>]*>/i, '').replace(/<\/a>/i, ''));
  if (uname) data.last_post_username = uname;
  const avatar = /<img\b[^>]*src="([^"]*avatars[^"]*)"/i.exec(extra)?.[1] || '';
  if (avatar) data.last_post_avatar_urls = { s: decodeEntities(avatar) };
  return data;
}

export function parseNodes(html) {
  const nodes = [];
  const treeMap = {};
  const chunks = String(html).split(/<div class="block block--category/).slice(1);
  const catIds = [];
  for (const chunk of chunks) {
    const anchor = /<span class="u-anchorTarget" id="([^"]+)"/.exec(chunk);
    const header = /<h2 class="block-header">([\s\S]*?)<\/h2>/.exec(chunk);
    const catId = anchor ? Number(String(anchor[1]).slice(String(anchor[1]).lastIndexOf('.') + 1)) : 0;
    if (!catId) continue;
    catIds.push(catId);
    treeMap[String(catId)] = [];
    nodes.push({
      node_id: catId,
      title: header ? stripTags(header[1]) : '',
      node_type_id: 'Category',
      description: '',
      display_in_list: true,
      type_data: {},
    });
    const parts = chunk.split(/(?=<div class="node node--id\d+ )/).slice(1);
    const lastAtDepth = {};
    for (const part of parts) {
      const head = /^<div class="node node--id(\d+) node--depth(\d+) node--(\w+)([^"]*)"/.exec(part);
      if (!head) continue;
      const nodeId = Number(head[1]);
      const depth = Number(head[2]);
      const kind = head[3];
      const parentId = depth <= 2 ? catId : (lastAtDepth[depth - 1] || catId);
      if (!treeMap[String(parentId)]) treeMap[String(parentId)] = [];
      if (!treeMap[String(parentId)].includes(nodeId)) treeMap[String(parentId)].push(nodeId);
      lastAtDepth[depth] = nodeId;

      const titleHtml = /<h3 class="node-title">([\s\S]*?)<\/h3>/.exec(part)?.[1] || '';
      const stats = {};
      for (const m of part.matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([^<]+)<\/dd>/g)) {
        const label = stripTags(m[1]);
        if (/chủ đề|threads?/i.test(label)) stats.discussion_count = parseCount(m[2]);
        else if (/bài viết|messages?/i.test(label)) stats.message_count = parseCount(m[2]);
      }
      const extraAt = part.indexOf('<div class="node-extra">');
      const extra = extraAt >= 0 ? part.slice(extraAt) : '';
      const extraData = parseNodeExtra(extra);
      nodes.push({
        node_id: nodeId,
        title: stripTags(titleHtml),
        node_type_id: kind === 'search' ? 'SearchForum' : 'Forum',
        description: '',
        display_in_list: true,
        type_data: {
          discussion_count: stats.discussion_count || 0,
          message_count: stats.message_count || 0,
          is_unread: /node--unread/.test(head[0]),
          ...extraData,
        },
      });
    }
  }
  if (catIds.length) treeMap['0'] = catIds;
  return { nodes, tree_map: treeMap };
}

// ── Parsers: forum page + breadcrumbs ────────────────────────────────────────

function parseBreadcrumbs(html) {
  const crumbs = [];
  const block = /<ul class="p-breadcrumbs[^"]*"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] || '';
  for (const m of block.matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const href = m[1];
    const title = stripTags(m[2]);
    if (!title) continue;
    const idMatch = /(?:^|\/)f\/[^/]*?\.(\d+)\/?$/i.exec(href) || /#[-a-z0-9]+\.(\d+)/i.exec(href);
    const crumb = { title };
    if (idMatch) crumb.node_id = Number(idMatch[1]);
    crumbs.push(crumb);
  }
  return crumbs;
}

export function parseForum(html, nodeId) {
  const title = stripTags(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/.exec(html)?.[1] || '');
  return {
    forum: {
      node_id: Number(nodeId),
      title,
      description: '',
      breadcrumbs: parseBreadcrumbs(html),
    },
  };
}

// ── Parsers: thread lists (forum view + what's new) ─────────────────────────

function prefixFromPart(part) {
  const link = /<a href="([^"]*prefix_id=(\d+))"[^>]*class="labelLink"[^>]*>([\s\S]*?)<\/a>/.exec(part);
  if (link) {
    const label = /<span class="label label--(\w+)[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(link[3]);
    return {
      prefix_id: Number(link[2]),
      prefix: stripTags(link[3]),
      prefixClass: label ? label[1] : '',
    };
  }
  const label = /<div class="structItem-title">[\s\S]{0,300}?<span class="label label--(\w+)[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(part);
  if (label) return { prefix_id: PREFIX_CLASS[label[1]] || 0, prefix: stripTags(label[2]), prefixClass: label[1] };
  return null;
}

function parseThreadItem(part) {
  const idMatch = /js-threadListItem-(\d+)/.exec(part) || /\/t\/(?:[^/"]*\.)?(\d+)\//.exec(part);
  if (!idMatch) return null;
  const thread_id = Number(idMatch[1]);
  const titleHtml = /<div class="structItem-title">([\s\S]*?)<\/div>/.exec(part)?.[1] || '';
  const titleAnchor = /<a\b[^>]*>([\s\S]*?)<\/a>/.exec(titleHtml.replace(/<a\b[^>]*class="labelLink"[^>]*>[\s\S]*?<\/a>/i, ''))?.[1] || '';
  const title = stripTags(titleAnchor) || attr(/<a\b[^>]*>/.exec(titleHtml)?.[0] || '', 'title');
  const prefix = prefixFromPart(part);

  // Starter: the first username link + the avatar in the icon cell.
  const iconCell = /<div class="structItem-iconContainer">([\s\S]{0,900}?)<\/div>/.exec(part)?.[1] || '';
  const avatarUrl = /\bsrc="([^"]+)"/.exec(iconCell)?.[1] || '';
  const firstUser = /<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(part);
  const userTag = /<a\b[^>]*class="username[^"]*"[^>]*>/.exec(part)?.[0] || '';
  const username = firstUser ? stripTags(firstUser[1]) : '';
  const user_id = Number(attr(userTag, 'data-user-id')) || 0;
  const startTimeTag = /<li class="structItem-startDate">[\s\S]{0,600}?<time\b[^>]*>/i.exec(part)?.[0] || '';
  const post_date = timeFromTag(startTimeTag);

  const meta = /<div class="structItem-cell--meta"[\s\S]*?<\/div>\s*<\/div>/.exec(part)?.[0] || part;
  let reply_count = 0;
  let view_count = 0;
  for (const m of meta.matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([^<]+)<\/dd>/g)) {
    const label = stripTags(m[1]);
    if (/trả lời|replies|replies?/i.test(label)) reply_count = parseCount(m[2]);
    else if (/lượt xem|views?/i.test(label)) view_count = parseCount(m[2]);
  }

  const latest = /<div class="structItem-cell--latest">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/.exec(part)?.[1] || part.slice(-3000);
  const latestTimeTag = /<time\b[^>]*>/i.exec(latest)?.[0] || '';
  const last_post_date = timeFromTag(latestTimeTag);
  const latestUser = /<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(latest);
  const latestUserTag = /<a\b[^>]*class="username[^"]*"[^>]*>/.exec(latest)?.[0] || '';
  const last_post_username = latestUser ? stripTags(latestUser[1]) : '';
  const last_post_user_id = Number(attr(latestUserTag, 'data-user-id')) || 0;

  // Forum link (what's new list shows it as a plain link in the minor row).
  const forumLink = /<li><a href="([^"]*\/f\/(?:[^/"]*\.)?(\d+)\/?)"[^>]*>([^<]+)<\/a><\/li>/.exec(part);
  const Forum = forumLink ? { node_id: Number(forumLink[2]), title: stripTags(forumLink[3]) } : undefined;

  const thread = {
    thread_id,
    title,
    username,
    user_id,
    post_date,
    reply_count,
    view_count,
    last_post_date,
    last_post_user_id,
    last_post_username,
    discussion_open: !/structItem-status--locked/.test(part),
    sticky: /structItem-status--sticky/.test(part),
    is_unread: /structItem--thread[^"]*\bis-unread\b/.test(part),
    User: { user_id, username, avatar_urls: avatarUrl ? { s: decodeEntities(avatarUrl) } : {} },
  };
  if (prefix) {
    thread.prefix = prefix.prefix;
    thread.prefix_title = prefix.prefix;
    if (prefix.prefix_id) thread.prefix_id = prefix.prefix_id;
  }
  if (Forum) thread.Forum = Forum;
  return thread;
}

export function parseThreadList(html, { forumId = 0, forumTitle = '' } = {}) {
  const text = String(html);
  const parts = text.split(/(?=<(?:div|li)\s+class="structItem structItem--thread)/).slice(1);
  const threads = [];
  const sticky = [];
  for (const part of parts) {
    const thread = parseThreadItem(part);
    if (!thread) continue;
    if (forumId && !thread.Forum) thread.Forum = { node_id: Number(forumId), title: forumTitle };
    if (thread.sticky) sticky.push(thread);
    else threads.push(thread);
  }
  const page = findPagination(text);
  const count = sticky.length + threads.length;
  const total = page.last_page > 1
    ? (page.current_page === page.last_page ? (page.last_page - 1) * PER_PAGE + count : page.last_page * PER_PAGE)
    : count;
  return { threads, sticky, pagination: withTotal(page, total) };
}

// ── Parsers: thread page (metadata + posts) ──────────────────────────────────

function parseThreadMeta(html, threadId) {
  const head = /<h1 class="p-title-value">([\s\S]*?)<\/h1>/.exec(html)?.[1] || '';
  const labelMatch = /<span class="label label--(\w+)[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(head);
  const title = stripTags(head.replace(/<span class="label[^"]*"[^>]*>[\s\S]*?<\/span>/gi, '').replace(/<span class="label-append">[\s\S]*?<\/span>/gi, ''));
  const desc = /<div class="p-description">([\s\S]*?)<\/div>\s*<\/div>/.exec(html)?.[1] || /<div class="p-description">([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  const authorTag = /<a\b[^>]*class="username[^"]*"[^>]*>/i.exec(desc)?.[0] || '';
  const authorInner = /<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(desc)?.[1] || '';
  const timeTag = /<time\b[^>]*>/i.exec(desc)?.[0] || '';
  const crumbs = parseBreadcrumbs(html);
  const forumCrumb = [...crumbs].reverse().find((c) => c.node_id) || null;

  const statsBlock = /data-widget-key="thread_view__thread_statistics"[\s\S]*?<\/dl>\s*<\/div>\s*<\/div>/.exec(html)?.[0] || html;
  const replyMatch = /count--replies[\s\S]{0,200}?<dd>([^<]+)<\/dd>/.exec(statsBlock);
  const viewMatch = /count--views[\s\S]{0,200}?<dd>([^<]+)<\/dd>/.exec(statsBlock);

  const thread = {
    thread_id: Number(threadId),
    title,
    username: authorInner ? stripTags(authorInner) : '',
    user_id: Number(attr(authorTag, 'data-user-id')) || 0,
    post_date: timeFromTag(timeTag),
    reply_count: replyMatch ? parseCount(replyMatch[1]) : 0,
    view_count: viewMatch ? parseCount(viewMatch[1]) : 0,
    can_reply: /js-quickReply|quick-reply|\/add-reply\b|id="reply-message"/.test(html),
    is_unread: false,
  };
  if (labelMatch) {
    thread.prefix = stripTags(labelMatch[2]);
    thread.prefix_title = thread.prefix;
    thread.prefix_id = PREFIX_CLASS[labelMatch[1]] || 0;
  }
  if (forumCrumb) thread.Forum = { node_id: forumCrumb.node_id, title: forumCrumb.title };
  thread.User = { user_id: thread.user_id, username: thread.username, avatar_urls: {} };
  return thread;
}

function escAttr(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Lazy-loaded image wrappers: swap data-src in as the real src, drop placeholders.
function rewritePostImages(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const dataSrc = attr(tag, 'data-src');
      const src = attr(tag, 'src');
      const real = /^https?:\/\//i.test(dataSrc) ? dataSrc : (/^https?:\/\//i.test(src) ? src : '');
      if (!real) return '';
      const alt = attr(tag, 'alt');
      const w = attr(tag, 'width');
      const h = attr(tag, 'height');
      return `<img src="${escAttr(real)}"${alt ? ` alt="${escAttr(alt)}"` : ''}${w ? ` width="${w}"` : ''}${h ? ` height="${h}"` : ''} class="bbImage">`;
    });
}

function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|blockquote|li)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseAttachments(part) {
  const at = part.indexOf('<section class="message-attachments"');
  if (at < 0) return [];
  const section = /<section class="message-attachments"[\s\S]*?<\/section>/.exec(part.slice(at))?.[0] || '';
  const list = [];
  for (const item of section.split(/(?=<li class="file )/).slice(1)) {
    const idm = /id="attachment-(\d+)"/.exec(item) || /\/attachments\/[^"]*?\.(\d+)\//.exec(item);
    if (!idm) continue;
    const attachment_id = Number(idm[1]);
    const href = attr(/<a\b[^>]*class="file-preview[^"]*"[^>]*>/i.exec(item)?.[0] || '', 'href');
    const nameTag = /<span class="file-name"[^>]*>([\s\S]*?)<\/span>/.exec(item)?.[0] || '';
    const filename = attr(nameTag, 'title') || stripTags(/<span class="file-name"[^>]*>([\s\S]*?)<\/span>/.exec(item)?.[1] || '');
    const imgTag = /<img\b[^>]*>/i.exec(item)?.[0] || '';
    const thumb = attr(imgTag, 'src');
    const sizeMatch = /file-meta">\s*([\d.,]+)\s*(B|KB|MB|GB)/i.exec(item);
    let file_size = 0;
    if (sizeMatch) {
      const mult = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 }[sizeMatch[2].toLowerCase()] || 1;
      file_size = Math.round(parseFloat(sizeMatch[1].replace(',', '.')) * mult) || 0;
    }
    const url = href ? `https://voz.vn${href.startsWith('/') ? '' : '/'}${href.replace(/^\/+/, '/')}` : '';
    list.push({
      attachment_id,
      filename,
      file_size,
      url: href ? new URL(href, 'https://voz.vn').href : '',
      thumbnail_url: thumb && /^https?:\/\//.test(thumb) ? thumb : (url ? '' : ''),
      width: Number(attr(imgTag, 'width')) || 0,
      height: Number(attr(imgTag, 'height')) || 0,
      is_video: false,
      is_audio: false,
    });
  }
  return list;
}

function parsePostPart(part) {
  const idm = /data-content="post-(\d+)"/.exec(part) || /id="js-post-(\d+)"/.exec(part);
  if (!idm) return null;
  const post_id = Number(idm[1]);
  const openTag = /<article\b[^>]*>/i.exec(part)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const nameBlock = /<h4 class="message-name">([\s\S]*?)<\/h4>/.exec(part)?.[1] || '';
  const nameTag = /<a\b[^>]*>/i.exec(nameBlock)?.[0] || '';
  const user_id = Number(attr(nameTag, 'data-user-id')) || 0;
  const username = stripTags(nameBlock) || dataAuthor;
  const avatarTag = /<div class="message-avatar[\s\S]{0,900}?<img\b[^>]*>/i.exec(part)?.[0] || '';
  const avatarUrl = attr(avatarTag, 'src');
  const titleBlock = /<h5 class="userTitle message-userTitle"[^>]*>([\s\S]*?)<\/h5>/.exec(part)?.[1] || '';
  const banners = [...part.matchAll(/<div class="userBanner[^"]*message-userBanner[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)]
    .map((m) => ({ text: stripTags(m[1]) }))
    .filter((b) => b.text);

  const dateTag = /<time\b[^>]*>/i.exec(part)?.[0] || '';
  const post_date = timeFromTag(dateTag);

  let parsedHtml = '';
  const bodyIdx = part.indexOf('message-body js-selectToQuote');
  if (bodyIdx >= 0) {
    const wrap = part.indexOf('<div class="bbWrapper">', bodyIdx);
    if (wrap >= 0) parsedHtml = rewritePostImages(balancedDiv(part, wrap));
  }
  const message = htmlToText(parsedHtml);

  const numMatch = /rel="nofollow">\s*#(\d+)\s*<\/a>/.exec(part) || /class="message-postNumber"[^>]*>#(\d+)/.exec(part);
  const position = numMatch ? Number(numMatch[1]) - 1 : null;

  const reactionIds = [];
  for (const m of part.matchAll(/data-reaction-id="(\d+)"/g)) {
    const id = Number(m[1]);
    if (!reactionIds.includes(id)) reactionIds.push(id);
  }
  const totalReact = Number(/<meta\s+itemprop="userInteractionCount"\s+content="(\d+)"/.exec(part)?.[1]) || 0;
  const reaction_counts = {};
  if (reactionIds.length === 1) {
    reaction_counts[String(reactionIds[0])] = Math.max(1, totalReact);
  } else if (reactionIds.length > 1) {
    const rest = Math.max(1, totalReact - (reactionIds.length - 1));
    reactionIds.forEach((id, i) => { reaction_counts[String(id)] = i === 0 ? rest : 1; });
  }
  const ownReaction = /class="reaction[^"]*has-reaction[^"]*"[^>]*data-reaction-id="(\d+)"/.exec(part);
  const lastEdit = /message-lastEdit[\s\S]{0,400}?<time\b[^>]*>/i.exec(part)?.[0] || '';
  const last_edit_date = lastEdit ? timeFromTag(/<time\b[^>]*>/i.exec(lastEdit)?.[0] || '') : 0;

  return {
    post_id,
    thread_id: 0,
    user_id,
    username,
    post_date,
    message,
    message_parsed: parsedHtml,
    position,
    reaction_counts,
    visitor_reaction_id: ownReaction ? Number(ownReaction[1]) : 0,
    is_reacted_to: !!ownReaction,
    is_bookmarked: /bookmarkLink[^"]*is-bookmarked|is-bookmarked[^"]*bookmarkLink/.test(part),
    can_react: /data-xf-init="reaction"/.test(part),
    can_edit: /actionBar-action--edit|data-xf-click="edit"/.test(part),
    can_soft_delete: /actionBar-action--delete/.test(part),
    last_edit_date,
    Attachments: parseAttachments(part),
    User: {
      user_id,
      username,
      avatar_urls: avatarUrl ? { m: avatarUrl, l: avatarUrl, s: avatarUrl } : {},
      ...(titleBlock ? { user_title: stripTags(titleBlock) } : {}),
      ...(banners.length ? { banners } : {}),
    },
  };
}

export function parsePosts(html) {
  const text = String(html);
  const starts = [...text.matchAll(/<article\b[^>]*class="message message--post[^"]*"[^>]*>/gi)];
  const posts = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const post = parsePostPart(text.slice(start, end));
    if (post) posts.push(post);
  }
  return posts;
}

export function parseThread(html, threadId) {
  const text = String(html);
  const thread = parseThreadMeta(text, threadId);
  const posts = parsePosts(text);
  for (const post of posts) post.thread_id = thread.thread_id;
  const page = findPagination(text);
  const firstPos = posts.length && Number.isFinite(posts[0].position) ? Number(posts[0].position) : null;
  const lastPos = posts.length && Number.isFinite(posts[posts.length - 1].position) ? Number(posts[posts.length - 1].position) : null;
  const derived = lastPos !== null ? lastPos + 1 : (page.last_page > 1 ? page.last_page * PER_PAGE : posts.length);
  if (!thread.reply_count && derived > 1) thread.reply_count = derived - 1;
  const totalPosts = thread.reply_count ? thread.reply_count + 1 : (derived > 1 || page.last_page > 1 ? derived : posts.length);
  const pagination = withTotal(page, totalPosts);
  if (firstPos === null) posts.length && posts.forEach((p, i) => { p.position = (pagination.current_page - 1) * PER_PAGE + i; });
  return { thread, posts, pagination };
}

// ── Parsers: conversations (DM) ──────────────────────────────────────────────

// Username entries inside a container (list row or conversation description).
function parseParticipants(html) {
  const recipients = {};
  let starter = null;
  const re = /<(a|span)\b[^>]*class="username[^"]*"[^>]*>/g;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const uid = Number(attr(tag, 'data-user-id')) || 0;
    if (!uid) continue;
    const close = html.indexOf(`</${m[1]}>`, m.index + tag.length);
    if (close < 0) continue;
    const name = stripTags(html.slice(m.index + tag.length, close));
    if (!name) continue;
    if (!recipients[String(uid)]) recipients[String(uid)] = name;
    if (!starter) starter = { user_id: uid, username: name };
    // XF marks the conversation opener in the title attribute (en + vi).
    if (/starter|bắt đầu/i.test(attr(tag, 'title'))) starter = { user_id: uid, username: name };
  }
  return { recipients, starter };
}

function lastMessageDate(part) {
  const latest = /<time\b[^>]*class="[^"]*structItem-latestDate[^"]*"[^>]*>/.exec(part)?.[0]
    || /class="[^"]*structItem-latestDate[^"]*"[^>]*>\s*<time\b[^>]*>/.exec(part)?.[0];
  if (latest) return timeFromTag(latest);
  const start = /class="structItem-startDate"[\s\S]{0,500}?<time\b[^>]*>/.exec(part)?.[0] || '';
  return timeFromTag(start);
}

function parseConversationItem(part) {
  const href = /<a href="([^"]*\/direct-messages\/[^"]+)" class="structItem-title"/.exec(part)?.[1]
    || /<a href="([^"]*\/direct-messages\/[^"]+)"/.exec(part)?.[1] || '';
  const idMatch = /\.(\d+)\/(?:unread|latest)?\/?$/.exec(href.replace(/\/(unread|latest)\/?$/, '/'))
    || /\.(\d+)\//.exec(href)
    || /value="(\d+)" class="js-inlineModToggle"/.exec(part);
  const conversation_id = Number(idMatch?.[1]) || 0;
  if (!conversation_id) return null;
  const titleBlock = /class="structItem-title"[^>]*>([\s\S]*?)<\/a>/.exec(part)?.[1] || '';
  const partsBlock = /<ul class="structItem-parts">([\s\S]*?)<li class="structItem-startDate">/.exec(part)?.[1] || part;
  const { recipients, starter } = parseParticipants(partsBlock);
  const iconCell = /<div class="structItem-iconContainer">([\s\S]{0,900}?)<\/div>/.exec(part)?.[1] || '';
  const avatar = /\bsrc="([^"]+)"/.exec(iconCell)?.[1] || '';
  const repliesMatch = /<dt>\s*(?:Replies|Trả lời)\s*<\/dt>\s*<dd>([^<]+)<\/dd>/i.exec(part);
  return {
    conversation_id,
    title: stripTags(titleBlock),
    user_id: starter?.user_id || 0,
    username: starter?.username || '',
    Starter: { user_id: starter?.user_id || 0, username: starter?.username || '', avatar_urls: avatar ? { s: decodeEntities(avatar) } : {} },
    recipients,
    reply_count: repliesMatch ? parseCount(repliesMatch[1]) : 0,
    last_message_date: lastMessageDate(part),
    is_unread: /structItem--conversation[^"]*\bis-unread\b/.test(part),
    can_reply: true,
  };
}

function pageTotal(page, count) {
  return page.last_page > 1
    ? (page.current_page === page.last_page ? (page.last_page - 1) * PER_PAGE + count : page.last_page * PER_PAGE)
    : count;
}

export function parseConversations(html) {
  const text = String(html);
  const parts = text.split(/(?=<div class="structItem structItem--conversation)/).slice(1);
  const conversations = [];
  for (const part of parts) {
    const conv = parseConversationItem(part);
    if (conv) conversations.push(conv);
  }
  const page = findPagination(text);
  return { conversations, pagination: withTotal(page, pageTotal(page, conversations.length)) };
}

function parseConversationMessagePart(part) {
  const idm = /id="convMessage-(\d+)"/.exec(part) || /data-content="message-(\d+)"/.exec(part);
  if (!idm) return null;
  const message_id = Number(idm[1]);
  const openTag = /<article\b[^>]*>/i.exec(part)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const nameBlock = /<h4 class="message-name">([\s\S]*?)<\/h4>/.exec(part)?.[1] || '';
  const nameInner = /<a\b[^>]*data-user-id[^>]*>([\s\S]*?)<\/a>/i.exec(nameBlock)?.[0] || nameBlock;
  const user_id = Number(attr(nameInner, 'data-user-id')) || 0;
  const username = stripTags(nameBlock) || dataAuthor;
  const avatarTag = /<div class="message-avatar[\s\S]{0,1200}?<img\b[^>]*>/i.exec(part)?.[0] || '';
  const avatarUrl = attr(avatarTag, 'src');
  const titleBlock = /<h5 class="userTitle message-userTitle"[^>]*>([\s\S]*?)<\/h5>/.exec(part)?.[1] || '';
  const dateTag = /<time\b[^>]*>/i.exec(part)?.[0] || '';
  let parsedHtml = '';
  const bodyIdx = part.indexOf('message-body js-selectToQuote');
  if (bodyIdx >= 0) {
    const wrap = part.indexOf('<div class="bbWrapper">', bodyIdx);
    if (wrap >= 0) parsedHtml = rewritePostImages(balancedDiv(part, wrap));
  }
  const lastEdit = /message-lastEdit[\s\S]{0,400}?<time\b[^>]*>/i.exec(part)?.[0] || '';
  return {
    message_id,
    conversation_id: 0,
    user_id,
    username,
    message_date: timeFromTag(dateTag),
    last_edit_date: lastEdit ? timeFromTag(/<time\b[^>]*>/i.exec(lastEdit)?.[0] || '') : 0,
    message: htmlToText(parsedHtml),
    message_parsed: parsedHtml,
    can_edit: /actionBar-action--edit|data-xf-click="edit"/.test(part),
    Attachments: parseAttachments(part),
    User: {
      user_id,
      username,
      avatar_urls: avatarUrl ? { m: avatarUrl, l: avatarUrl, s: avatarUrl } : {},
      ...(titleBlock ? { user_title: stripTags(titleBlock) } : {}),
    },
  };
}

export function parseConversation(html, convId) {
  const text = String(html);
  const lbid = /data-lb-id="conversation-(\d+)"/.exec(text) || /\.(\d+)\/add-reply/.exec(text);
  const conversation_id = Number(convId) || Number(lbid?.[1]) || 0;
  const title = stripTags(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/.exec(text)?.[1] || '');
  const desc = /<div class="p-description">([\s\S]*?)<\/div>\s*<\/div>/.exec(text)?.[1] || '';
  const { recipients, starter } = parseParticipants(desc);
  const starts = [...text.matchAll(/<article\b[^>]*class="message message--conversationMessage[^"]*"[^>]*>/gi)];
  const messages = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const msg = parseConversationMessagePart(text.slice(start, end));
    if (msg) {
      msg.conversation_id = conversation_id;
      messages.push(msg);
    }
  }
  const page = findPagination(text);
  const total = pageTotal(page, messages.length);
  const last_message_date = messages.reduce((max, m) => Math.max(max, Number(m.message_date) || 0), 0);
  const conversation = {
    conversation_id,
    title,
    user_id: starter?.user_id || 0,
    username: starter?.username || '',
    reply_count: Math.max(0, total - 1),
    last_message_date,
    is_unread: false,
    can_reply: /js-quickReply|\/add-reply\b|quick-reply/.test(text),
  };
  if (starter) conversation.Starter = { user_id: starter.user_id, username: starter.username, avatar_urls: {} };
  conversation.recipients = recipients;
  return { conversation, messages, pagination: withTotal(page, total) };
}

// ── Parsers: alerts ──────────────────────────────────────────────────────────

function parseAlertItem(part) {
  const idm = /data-alert-id="(\d+)"/.exec(part);
  if (!idm) return null;
  const alert_id = Number(idm[1]);
  const openTag = /<li\b[^>]*data-alert-id[^>]*>/i.exec(part)?.[0] || '';
  const isUnread = /\bis-unread\b/.test(openTag);
  const dateTag = /<time\b[^>]*>/i.exec(part)?.[0] || '';
  const event_date = timeFromTag(dateTag);
  const figure = /contentRow-figure--user(["\s\S]*?)<\/div>/i.exec(part)?.[1] || '';
  const figureLink = /<a\b[^>]*>/i.exec(figure)?.[0] || '';
  const user_id = Number(attr(figureLink, 'data-user-id')) || 0;
  const avatar = attr(/<img\b[^>]*>/i.exec(figure)?.[0] || '', 'src');
  const userBlock = /<div class="contentRow-main[^"]*">([\s\S]*?)<div class="contentRow-minor/i.exec(part)?.[1] || part;
  const username = stripTags(/<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(userBlock)?.[1] || '');
  const reactionTag = /<span\b[^>]*class="reaction[^"]*"[^>]*data-reaction-id="(\d+)"[^>]*>[\s\S]*?<img\b[^>]*alt="([^"]*)"/i.exec(userBlock);
  const reaction_title = reactionTag ? decodeEntities(reactionTag[2]) : '';

  let alert_url = '';
  let content_type = '';
  let content_id = 0;
  for (const m of userBlock.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>/gi)) {
    const href = m[1];
    let cm = /^\/p\/(\d+)\//.exec(href);
    if (cm) { content_type = 'post'; content_id = Number(cm[1]); alert_url = `https://voz.vn/p/${cm[1]}/`; break; }
    cm = /^\/profile-posts\/comments\/(\d+)\//.exec(href);
    if (cm) { content_type = 'profile_post_comment'; content_id = Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
    cm = /^\/profile-posts\/(\d+)\//.exec(href);
    if (cm) { content_type = 'profile_post'; content_id = Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
    cm = /^\/direct-messages\/replies\/(\d+)\//.exec(href);
    if (cm) { content_type = 'conversation_message'; content_id = Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
    cm = /^\/t\/(?:[^/"]*\.)?(\d+)\/(?:post-)?(\d+)/.exec(href);
    if (cm) { content_type = 'post'; content_id = Number(cm[2]) || Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
  }

  // Thread title follows the prefix label markup ("<span class=label>..</span><span class=label-append>..</span>Title").
  let content_title = '';
  const labelled = /<span class="label-append">[^<]*<\/span>([\s\S]*)$/.exec(userBlock);
  if (labelled) content_title = stripTags(labelled[1]);
  else {
    const plain = stripTags(userBlock);
    const tm = /(?:trong chủ đề|in the thread|in thread)\s+(.+)$/i.exec(plain);
    if (tm) content_title = tm[1].trim();
  }

  return {
    alert_id,
    user_id,
    username,
    User: { user_id, username, avatar_urls: avatar ? { s: decodeEntities(avatar) } : {} },
    content_type,
    content_id,
    content_title,
    content_action: '',
    event_date,
    read_date: isUnread ? 0 : event_date,
    alert_url,
    alert_text: stripTags(userBlock),
    reaction_title,
    action: reaction_title ? 'reaction' : '',
  };
}

export function parseAlerts(html, { unread = false } = {}) {
  const text = String(html);
  const parts = text.split(/(?=<li\b[^>]*data-alert-id=")/).slice(1);
  let alerts = [];
  for (const part of parts) {
    const alert = parseAlertItem(part);
    if (alert) alerts.push(alert);
  }
  if (unread) alerts = alerts.filter((a) => !a.read_date);
  const page = findPagination(text);
  return { alerts, pagination: withTotal(page, pageTotal(page, alerts.length)) };
}

// ── Parsers: account identity ────────────────────────────────────────────────

// Best-effort identity from a logged-in voz page (account page carries the
// username input; every page carries userId). Null when the visitor is a guest.
export function parseMe(html) {
  const text = String(html || '');
  const loggedIn = /data-logged-in="true"/i.test(text);
  const userId = Number(/(?:^|[\s,{//])userId:\s*(\d+)/.exec(text)?.[1]) || 0;
  if (!loggedIn && !userId) return null;
  if (!userId || userId <= 0) return null;
  let username = '';
  const accountField = /<input\b[^>]*name="username"[^>]*>/i.exec(text)?.[0]
    || /<input\b[^>]*value="[^"]*"[^>]*name="username"[^>]*>/i.exec(text)?.[0]
    || '';
  if (accountField) username = attr(accountField, 'value');
  if (!username) {
    const nav = /<a\b[^>]*class="p-navgroup-link[^"]*p-navgroup-link--user[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(text)?.[1] || '';
    const textSpan = /<span class="p-navgroup-linkText">([\s\S]*?)<\/span>/.exec(nav)?.[1] || '';
    username = stripTags(textSpan || nav);
  }
  if (!username) {
    const menu = /id="menu--account"[\s\S]{0,1500}?<h2[^>]*>([\s\S]*?)<\/h2>/.exec(text)?.[1] || '';
    username = stripTags(menu);
  }
  const bucket = Math.floor(userId / 1000);
  const avatar = `https://data.voz.vn/avatars/m/${bucket}/${userId}.jpg`;
  return {
    user_id: userId,
    username,
    avatar_urls: { s: avatar, m: avatar, l: avatar },
    can_warn: /warning_definition|canWarn/i.test(text),
    is_staff: /p-navgroup-link--user[\s\S]{0,2000}?username--staff|username--staff/.test(text),
  };
}

export function parseReactions() {
  return { reactions: REACTION_CATALOGUE.map((r) => ({ ...r })) };
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

function fail(status, code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, status, payload: { errors: [error] } };
}

function challengeOrFail(res, request) {
  if (isChallenge(res.status, res.text)) {
    if (!hasForumSession(request)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để cào dữ liệu này.');
    }
    return fail(403, 'scrape_blocked', 'voz.vn chặn cào trang này (Cloudflare).');
  }
  if (res.status === 404) return fail(404, 'not_found', 'voz.vn trả về 404.');
  if (!res.ok) return fail(res.status || 502, 'scrape_failed', `Không tải được trang voz.vn (HTTP ${res.status}).`);
  return null;
}

// Normalise "/threads/123?x=1" + query object into a voz HTML path.
export async function scrapeXf({ request, xfPath, query, site = 'https://voz.vn', method = 'GET' }) {
  const verb = String(method || 'GET').toUpperCase();
  if (verb !== 'GET' && verb !== 'HEAD') {
    return fail(503, 'scrape_read_only', 'Chế độ cào HTML chỉ đọc được dữ liệu; REST API voz.vn đang bị chặn.');
  }
  const raw = String(xfPath || '/').split('?')[0].replace(/\/+$/, '') || '';
  const path = `${raw}/`;
  const page = Math.max(1, Number(query?.page) || 1);

  // /nodes/
  if (path === '/nodes/') {
    const res = await fetchPage(site, request, '/');
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseNodes(res.text) };
  }

  // /me/
  if (path === '/me/') {
    const res = await fetchPage(site, request, '/account/');
    if (res.status === 403 || res.status === 302 || /\/login\//.test(res.url || '') || isChallenge(res.status, res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để lấy thông tin tài khoản.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const me = parseMe(res.text);
    if (!me) return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để lấy thông tin tài khoản.');
    // Account page may not repeat the username; the home header does.
    if (!me.username) {
      const home = await fetchPage(site, request, '/');
      const fromHome = home.ok ? parseMe(home.text) : null;
      if (fromHome?.username) me.username = fromHome.username;
    }
    return { ok: true, status: 200, payload: { me } };
  }

  // /voz/reactions
  if (path === '/voz/reactions/') return { ok: true, status: 200, payload: parseReactions() };

  // /voz/app-config — the SPA only reads maintenance out of it; voz's REST app-config is unreachable here.
  if (path === '/voz/app-config/') {
    return { ok: true, status: 200, payload: { maintenance: { active: false, message: '' } } };
  }

  // /alerts/?page=N&unread=bool
  if (path === '/alerts/') {
    const unread = query?.unread === true || query?.unread === '1' || query?.unread === 'true';
    const qs = new URLSearchParams({ skip_summarize: '1', show_only: unread ? 'unread' : 'all' });
    if (page > 1) qs.set('page', String(page));
    const res = await fetchPage(site, request, `/account/alerts?${qs.toString()}`);
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem thông báo.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseAlerts(res.text, { unread }) };
  }

  // /conversations/?page=N&unread=bool — DM list
  if (path === '/conversations/') {
    const unread = query?.unread === true || query?.unread === '1' || query?.unread === 'true';
    const res = await fetchPage(site, request, page > 1 ? `/direct-messages/page-${page}` : '/direct-messages/');
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem hộp thư.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseConversations(res.text);
    if (unread) {
      const list = parsed.conversations.filter((conv) => conv.is_unread);
      return { ok: true, status: 200, payload: { conversations: list, pagination: { ...parsed.pagination, total: list.length } } };
    }
    return { ok: true, status: 200, payload: parsed };
  }

  // /conversations/{id}/messages?page=N — append pages use the same conversation HTML
  let m = /^\/conversations\/(\d+)\/messages\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/direct-messages/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseConversation(res.text, Number(m[1]));
    return { ok: true, status: 200, payload: { messages: parsed.messages, pagination: parsed.pagination } };
  }

  // /conversations/{id}/ — conversation + messages
  m = /^\/conversations\/(\d+)\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/direct-messages/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem hộp thư.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseConversation(res.text, Number(m[1])) };
  }

  // /forums/{id}/
  m = /^\/forums\/(\d+)\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/f/${m[1]}/`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseForum(res.text, Number(m[1])) };
  }

  // /forums/{id}/threads?page=N
  m = /^\/forums\/(\d+)\/threads\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/f/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const forum = parseForum(res.text, Number(m[1])).forum;
    return { ok: true, status: 200, payload: parseThreadList(res.text, { forumId: Number(m[1]), forumTitle: forum.title }) };
  }

  // /threads/?page=N&order=… — the "Bài mới" list
  if (path === '/threads/') {
    const res = await fetchPage(site, request, `/whats-new/${page > 1 ? `?page=${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseThreadList(res.text) };
  }

  // /threads/{id}/posts?page=N
  m = /^\/threads\/(\d+)\/posts\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/t/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseThread(res.text, Number(m[1]));
    return { ok: true, status: 200, payload: { posts: parsed.posts, pagination: parsed.pagination } };
  }

  // /threads/{id}/ — with_posts=false asks for metadata only
  m = /^\/threads\/(\d+)\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/t/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseThread(res.text, Number(m[1]));
    const withPosts = query?.with_posts === undefined || query.with_posts === true || String(query.with_posts) === '1' || String(query.with_posts) === 'true';
    if (!withPosts) return { ok: true, status: 200, payload: { thread: parsed.thread } };
    return { ok: true, status: 200, payload: parsed };
  }

  // /posts/{id}/ — voz redirects to the owning thread page
  m = /^\/posts\/(\d+)\/$/.exec(path);
  if (m) {
    const postId = Number(m[1]);
    const res = await fetchPage(site, request, `/posts/${postId}/`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const threadId = Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(res.url || '')?.[1]) || Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(res.text)?.[1]) || 0;
    if (!threadId) return fail(404, 'not_found', 'Không tìm thấy bài viết.');
    const parsed = parseThread(res.text, threadId);
    const post = parsed.posts.find((p) => p.post_id === postId) || null;
    if (!post) return fail(404, 'not_found', 'Không tìm thấy bài viết.');
    post.Thread = parsed.thread;
    post.thread_id = threadId;
    return { ok: true, status: 200, payload: { post } };
  }

  return fail(501, 'scrape_unsupported', `Chế độ cào HTML chưa hỗ trợ: ${verb} ${xfPath}`);
}
