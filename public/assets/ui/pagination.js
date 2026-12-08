/** Pagination. */

import { app } from '../core/dom.js';
import { esc } from '../core/utils.js';
import { navigate } from '../core/nav.js';
import { getInfiniteScroll } from '../lib/settings.js';
import { armInfiniteScroll } from './infiniteScroll.js';

export function pagination(p, makeHref, extraHtml = '', { scrollArm = true, scrollArmed = false } = {}) {
  if (!p || !p.last_page || p.last_page <= 1) return '';
  const current = p.current_page || 1;
  const last = p.last_page;
  const pages = new Set([1, last, current, current - 1, current + 1, current - 2, current + 2]);
  const list = [...pages].filter((n) => n >= 1 && n <= last).sort((a, b) => a - b);

  let items = '';
  let prev = 0;
  for (const n of list) {
    if (prev && n - prev > 1) {
      items += `<li class="pageNav-skip"><button type="button" class="pageNav-jumpBtn" data-last="${last}" title="Đi tới trang">…</button></li>`;
    }
    // `--edge`: first/last page; `--far`: 2+ steps out (dropped on narrow screens).
    const classes = ['pageNav-page'];
    if (n === current) classes.push('is-current');
    if (n === 1 || n === last) classes.push('pageNav-page--edge');
    else if (Math.abs(n - current) > 1) classes.push('pageNav-page--far');
    const cls = classes.join(' ');
    items +=
      n === current
        ? `<li class="${cls}"><span class="current">${n}</span></li>`
        : `<li class="${cls}"><a href="${esc(makeHref(n))}">${n}</a></li>`;
    prev = n;
  }

  // Per-page opt-in for continuous scroll; only the bottom pager carries it.
  const scrollBtn =
    scrollArm && current < last && getInfiniteScroll() === 'manual'
      ? `<button type="button" class="pageNav-scrollBtn${scrollArmed ? ' is-active' : ''}" data-scroll-arm${scrollArmed ? ' disabled' : ''} title="${scrollArmed ? 'Đang cuộn liên tục' : 'Bật cuộn liên tục cho trang này'}" aria-label="${scrollArmed ? 'Đang cuộn liên tục' : 'Bật cuộn liên tục cho trang này'}"><span class="pageNav-scrollIcon" aria-hidden="true">⇣</span></button>`
      : '';

  return `<div class="pageNav">
    ${current > 1 ? `<a href="${esc(makeHref(current - 1))}" class="pageNav-jump" data-page-dir="prev">‹ Trước</a>` : ''}
    <ul class="pageNav-main">${items}</ul>
    ${current < last ? `<a href="${esc(makeHref(current + 1))}" class="pageNav-jump" data-page-dir="next">Sau ›</a>` : ''}
    ${scrollBtn}
    ${extraHtml ? `<span class="pageNav-extra">${extraHtml}</span>` : ''}
  </div>`;
}

// ←/→ follow the pager's "Trước"/"Sau" links; bottom pager wins since infinite scroll keeps it current.
window.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  if (document.querySelector('[aria-modal="true"]')) return; // lightbox/modal own the arrows
  const pagers = app.querySelectorAll('.pageNav');
  const pager = pagers[pagers.length - 1];
  const link = pager?.querySelector(`[data-page-dir="${event.key === 'ArrowLeft' ? 'prev' : 'next'}"]`);
  if (!link) return;
  event.preventDefault();
  navigate(link.getAttribute('href'));
});

// Arms infinite scrolling for this page.
export function wireScrollArm() {
  for (const btn of app.querySelectorAll('[data-scroll-arm]')) {
    if (btn.dataset.wired) continue;
    btn.dataset.wired = '1';
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      if (!armInfiniteScroll()) return;
      btn.disabled = true;
      btn.classList.add('is-active');
      btn.innerHTML = '<span class="pageNav-scrollIcon" aria-hidden="true">⇣</span>';
      btn.title = 'Đang cuộn liên tục';
      btn.setAttribute('aria-label', 'Đang cuộn liên tục');
    });
  }
}

// Clicking "…" swaps it for a page-number input.
export function wirePageJump(makeHref) {
  for (const btn of app.querySelectorAll('.pageNav-jumpBtn')) {
    if (btn.dataset.wired) continue;
    btn.dataset.wired = '1';
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      if (btn.dataset.active === '1') return;
      btn.dataset.active = '1';
      const last = Number(btn.dataset.last) || 1;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '1';
      input.max = String(last);
      input.className = 'pageNav-input';
      input.placeholder = `1-${last}`;
      btn.replaceWith(input);
      input.focus();
      const go = () => {
        const n = Math.min(Math.max(Number(input.value) || 0, 1), last);
        if (n) navigate(makeHref(n));
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          go();
        } else if (e.key === 'Escape') {
          input.replaceWith(btn);
          btn.dataset.active = '0';
        }
      });
      input.addEventListener('blur', () => {
        if (input.isConnected) {
          input.replaceWith(btn);
          btn.dataset.active = '0';
        }
      });
    });
  }
}

// Re-renders the bottom pager slot after infinite scroll appends a page.
export function updatePager(slot, p, makeHref, options = {}) {
  if (!slot) return;
  const host = slot.querySelector('.block-outer-main') || slot;
  host.innerHTML = pagination(p, makeHref, '', options);
  wirePageJump(makeHref);
  wireScrollArm();
}
