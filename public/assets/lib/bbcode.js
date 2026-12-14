/** BBCode helpers. */

import { renderSmilies } from './smilies.js';
import { restoreMedia } from './media.js';
import { restoreQuoteLinks } from './quotes.js';
import { restoreSpoilers } from './spoilers.js';
import { rewriteVozLinks } from './postLinks.js';
import { getAttachment, attachmentViewUrl, attachmentViewUrlForId } from './attachments.js';
import { getProxyImages, getImageOptimize } from './settings.js';

// Sanitize server HTML; image sizes re-applied from raw BBCode.
export function sanitizeHtml(html, bbcode, { groupImages = true } = {}) {
  const doc = new DOMParser().parseFromString(`<div id="root">${html || ''}</div>`, 'text/html');
  const root = doc.getElementById('root');
  restoreSpoilers(root, bbcode);
  root.querySelectorAll('script, style, object, embed, form, input, button').forEach((el) => el.remove());
  for (const el of root.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === 'A') {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener nofollow ugc');
    }
  }
  // After the _blank pass: in-app links navigate in place.
  rewriteVozLinks(root);
  restoreQuoteLinks(root, bbcode);
  restoreMedia(root);
  rewriteAttachmentImages(root);
  prepareImages(root, bbcode);
  if (groupImages && getImageOptimize()) groupPostImages(root);
  proxyRemoteImages(root);
  renderSmilies(root);
  return root.innerHTML;
}

// proxyImages on: route remaining remote <img> (embedded hotlinks) through
// the edge. Attachment images are already /api/* or imgSrc()-wrapped.
function proxyRemoteImages(root) {
  if (!getProxyImages()) return;
  for (const img of root.querySelectorAll('img[src^="http"]')) {
    img.setAttribute('src', `/api/image-download?url=${encodeURIComponent(img.getAttribute('src'))}`);
  }
}

function normalizeImgSrc(src) {
  const raw = String(src || '').trim();
  // Both attachment URL shapes key on the id.
  const attach = raw.match(/\/attachments\/(?:[^/?#]*\.)?(\d+)\/?/i);
  if (attach) return `attach:${attach[1]}`;
  return raw
    .replace(/^https?:\/\/voz\.vn/i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

// Extract size/width/height attrs from [IMG]/[ATTACH] tags.
function parseBbcodeImageSizes(bbcode) {
  const sizes = new Map();
  const re = /\[(IMG|ATTACH)([^\]]*)\]([\s\S]*?)\[\/\1\]/gi;
  let match;
  while ((match = re.exec(bbcode || ''))) {
    const tag = match[1].toUpperCase();
    const attrs = match[2];
    const inner = match[3].trim();
    let src;
    if (tag === 'IMG') {
      src = inner;
    } else {
      const id = inner.replace(/\D/g, '');
      if (!id) continue;
      src = `attach:${id}`;
    }
    const size = attrs.match(/size\s*=\s*"(\d+)\s*x\s*(\d+)"/i);
    const width = attrs.match(/width\s*=\s*"(\d+)/i);
    const height = attrs.match(/height\s*=\s*"(\d+)/i);
    const spec = {};
    if (size) {
      spec.width = Number(size[1]);
      spec.height = Number(size[2]);
    } else {
      if (width) spec.width = Number(width[1]);
      if (height) spec.height = Number(height[1]);
    }
    if (spec.width || spec.height) sizes.set(normalizeImgSrc(src), spec);
  }
  return sizes;
}

// voz.vn/attachments/<id>/ 403s for guests; point at CDN/edge URL.
function rewriteAttachmentImages(root) {
  for (const img of root.querySelectorAll('img[src*="/attachments/"]')) {
    const src = img.getAttribute('src') || '';
    if (/^https:\/\/data\.voz\.vn\//i.test(src)) continue;
    const id = src.match(/\/attachments\/(?:[^/?#]*\.)?(\d+)/)?.[1];
    if (!id) continue;
    const attachment = getAttachment(id);
    const url = attachment ? attachmentViewUrl(attachment) : attachmentViewUrlForId(id);
    if (url) img.setAttribute('src', url);
    const link = img.closest('a[href*="/attachments/"]');
    if (link) link.setAttribute('href', url || link.getAttribute('href'));
  }
}

// Lazy/size every image; blank Referer so hotlink guards don't 403.
// Consecutive standalone images get a shared 2-column grid.
function isPostImage(img) {
  if (img.classList.contains('smilie') || img.hasAttribute('data-smilie')) return false;
  if (img.classList.contains('bbCodeBlockUnfurl-image') || img.classList.contains('bbCodeBlockUnfurl-icon')) return false;
  return !img.closest('.bbCodeBlock--unfurl, .media-embed');
}

function imageBlockNode(node) {
  if (node.nodeType !== 1) return null;
  // oEmbed image embeds (Flickr now, future providers) behave like pictures.
  if (node.classList.contains('media-embed--oembed')
    || (node.hasAttribute('data-media-site-id') && node.dataset.mediaSiteId.toLowerCase() === 'flickr')) return node;
  if (node.matches('.bbCodeBlock--unfurl, .media-embed, blockquote')) return null;
  if (node.tagName === 'IMG') return isPostImage(node) ? node : null;
  if (!['A', 'P', 'DIV', 'SPAN', 'PICTURE'].includes(node.tagName)) return null;
  let count = 0;
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      if (child.textContent.trim()) return null;
      continue;
    }
    if (child.nodeType === 8) continue;
    if (child.nodeType !== 1) return null;
    if (child.tagName === 'IMG') {
      if (!isPostImage(child)) return null;
      count += 1;
    } else if (child.tagName === 'SOURCE' && node.tagName === 'PICTURE') {
      continue;
    } else if (imageBlockNode(child)) {
      count += 1;
    } else {
      return null;
    }
  }
  return count === 1 ? node : null;
}

function isImageSeparator(node) {
  if (node.nodeType === 3) return !node.textContent.trim();
  if (node.nodeType === 8) return true;
  return node.nodeType === 1 && node.tagName === 'BR';
}

function groupChildren(container) {
  const doc = container.ownerDocument;
  let run = [];
  let inner = [];
  let pending = [];
  const flush = () => {
    if (run.length >= 2) {
      const grid = doc.createElement('div');
      grid.className = 'post-image-grid';
      run[0].before(grid);
      for (const sep of inner) sep.remove();
      for (const node of run) grid.append(node);
    }
    run = [];
    inner = [];
    pending = [];
  };
  for (const node of [...container.childNodes]) {
    if (isImageSeparator(node)) {
      if (run.length) pending.push(node);
      continue;
    }
    if (imageBlockNode(node)) {
      if (run.length) inner.push(...pending);
      pending = [];
      run.push(node);
      continue;
    }
    flush();
  }
  flush();
}

// Quotes and spoilers wrap their content, so group their images too.
function groupPostImages(root) {
  groupChildren(root);
  for (const nested of root.querySelectorAll('details.post-spoiler, blockquote.xfBb-quote')) {
    groupChildren(nested);
  }
}

function prepareImages(root, bbcode) {
  const sizes = parseBbcodeImageSizes(bbcode);
  for (const img of root.querySelectorAll('img')) {
    img.setAttribute('referrerpolicy', 'no-referrer');
    if (img.closest('.bbCodeBlock--unfurl')) continue;
    img.classList.add('bbImage');
    // Lazy so off-screen posts don't pull multi-MB originals.
    img.loading = 'lazy';
    img.decoding = 'async';
    if (!sizes.size) continue;
    const spec = sizes.get(normalizeImgSrc(img.getAttribute('src')));
    if (!spec) continue;
    if (spec.width) img.setAttribute('width', String(spec.width));
    if (spec.height) img.setAttribute('height', String(spec.height));
  }
}

export function bbcodeToPlain(bbcode) {
  return String(bbcode || '')
    .replace(/\[quote(?:=[^\]]*)?\][\s\S]*?\[\/quote\]/gi, '')
    .replace(/\[\/?[a-z*][^\]]*\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function stripQuotes(bbcode) {
  let depth = 0;
  let out = '';
  let last = 0;
  const re = /\[(\/?)quote(?:=[^\]]*)?\]/gi;
  let match;
  while ((match = re.exec(bbcode))) {
    if (depth === 0) out += bbcode.slice(last, match.index);
    depth += match[1] ? -1 : 1;
    if (depth < 0) depth = 0;
    last = re.lastIndex;
  }
  if (depth === 0) out += bbcode.slice(last);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export function quoteBlock(post) {
  const author = String(post.username || '').replace(/"/g, '');
  const member = post.user_id ? `, member: ${post.user_id}` : '';
  const body = stripQuotes(post.message || '');
  // Caller adds the trailing blank line; two rendered as three.
  return `[QUOTE="${author}, post: ${post.post_id}${member}"]\n${body}\n[/QUOTE]`;
}
