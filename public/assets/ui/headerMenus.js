/** Header menus. */
import { state } from '../core/dom.js';
import { esc, timeAgo } from '../core/utils.js';
import { dmPath, userPath } from '../core/paths.js';
import { navigate } from '../core/nav.js';
import { api } from '../api.js';
import { avatarMarkup } from '../lib/avatar.js';
import { ICON_CIRCLE, ICON_CHECK_CIRCLE } from '../core/icons.js';
import { alertTextMarkup } from './alertMarkup.js';
import { refreshUnreadCounts, wireUnreadCounts } from './unreadCounts.js';

const ALERT_TOGGLE_LABEL = { unread: 'Đánh dấu đã đọc', read: 'Đánh dấu chưa đọc' };

const alertToggleMarkup = (alertId, unread) =>
  `<button type="button" class="menu-alert-toggle${unread ? ' is-unread' : ''}" data-alert-toggle="${alertId}" title="${ALERT_TOGGLE_LABEL[unread ? 'unread' : 'read']}" aria-label="${ALERT_TOGGLE_LABEL[unread ? 'unread' : 'read']}">${unread ? ICON_CIRCLE : ICON_CHECK_CIRCLE}</button>`;

function setAlertToggleState(button, unread) {
  if (!button) return;
  const label = ALERT_TOGGLE_LABEL[unread ? 'unread' : 'read'];
  button.classList.toggle('is-unread', unread);
  button.innerHTML = unread ? ICON_CIRCLE : ICON_CHECK_CIRCLE;
  button.title = label;
  button.setAttribute('aria-label', label);
}

async function toggleAlertRead(button) {
  const row = button.closest('.menu-preview');
  if (!row || button.disabled) return;
  const markRead = row.classList.contains('is-unread');
  button.disabled = true;
  try {
    await api.markAlertRead(Number(row.dataset.alertId), markRead);
    row.classList.toggle('is-unread', !markRead);
    setAlertToggleState(button, !markRead);
    reorderAlertRows(row.parentElement);
  } catch {
    // Keep the old state so the user can retry.
  } finally {
    button.disabled = false;
    refreshUnreadCounts(true);
  }
}

// Unread first, time order kept within each group (matches the server order).
const sortAlerts = (items) => [...items].sort((a, b) =>
  Number(!!a.read_date) - Number(!!b.read_date) || (b.event_date || 0) - (a.event_date || 0));

function reorderAlertRows(body) {
  const rows = [...body.querySelectorAll('.menu-preview[data-alert-id]')];
  rows.sort((a, b) =>
    (a.classList.contains('is-unread') ? 0 : 1) - (b.classList.contains('is-unread') ? 0 : 1)
    || Number(b.dataset.eventDate) - Number(a.dataset.eventDate));
  for (const row of rows) body.append(row);
}

export function closeHeaderMenus() {
  document.querySelectorAll('.header-menu').forEach((menu) => {
    menu.hidden = true;
    document.querySelector(`[aria-controls="${menu.id}"]`)?.setAttribute('aria-expanded', 'false');
  });
}

export function wireHeaderMenus() {
  wireUnreadCounts();
  document.addEventListener('click', async (event) => {
    const readToggle = event.target.closest('[data-alert-toggle]');
    if (readToggle) {
      event.preventDefault();
      event.stopPropagation();
      toggleAlertRead(readToggle);
      return;
    }
    const alertLink = event.target.closest('[data-alert-link]');
    if (alertLink) {
      const row = alertLink.closest('.menu-preview');
      // Only the alert that was opened becomes read; the rest keep their state.
      if (row?.classList.contains('is-unread')) {
        row.classList.remove('is-unread');
        setAlertToggleState(row.querySelector('[data-alert-toggle]'), false);
        api.markAlertRead(Number(row.dataset.alertId), true).catch(() => {}).then(() => refreshUnreadCounts(true));
      }
    }
    const toggle = event.target.closest('[data-header-menu]');
    if (!toggle) {
      if (!event.target.closest('.header-menu') || event.target.closest('a')) closeHeaderMenus();
      return;
    }
    const menu = document.getElementById(toggle.getAttribute('aria-controls'));
    const opening = menu.hidden;
    closeHeaderMenus();
    if (!opening) return;
    menu.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    menu.querySelector('input, a, button')?.focus();
    const kind = toggle.dataset.headerMenu;
    if (!['alerts', 'dm'].includes(kind)) return;
    const body = menu.querySelector('.header-menu-body');
    if (!state.loggedIn) {
      body.innerHTML = '<div class="menu-empty"><a href="/login">Đăng nhập để xem</a></div>';
      return;
    }
    body.innerHTML = '<div class="menu-empty">Đang tải…</div>';
    try {
      const res = await (kind === 'dm' ? api.conversations() : api.alerts());
      if (!body.isConnected) return;
      const items = (kind === 'dm' ? res.conversations : res.alerts) || [];
      const visibleItems = (kind === 'alerts' ? sortAlerts(items) : items).slice(0, 6);
      body.innerHTML = (await Promise.all(visibleItems.map(async (item) => {
        const user = item.Starter || item.User || { user_id: item.user_id, username: item.username };
        const alertHref = item.content_type === 'post' && item.content_id
          ? `/p/${Number(item.content_id)}/`
          : item.alert_url ? item.alert_url.replace(/^https?:\/\/voz\.vn\/goto\/post\?id=(\d+).*$/, '/p/$1/').replace(/^https?:\/\/voz\.vn/, '') : userPath(user);
        const title = kind === 'dm'
          ? `<a href="${dmPath(item)}">${esc(item.title)}</a>`
          : `<a data-alert-link href="${alertHref}">${await alertTextMarkup(item)}</a>`;
        const unread = kind === 'dm' ? item.is_unread : !item.read_date;
        const rowAttrs = kind === 'dm' ? '' : ` data-alert-id="${item.alert_id}" data-event-date="${Number(item.event_date) || 0}"`;
        const readToggleHtml = kind === 'dm' ? '' : alertToggleMarkup(item.alert_id, !!unread);
        return `<div class="menu-preview${unread ? ' is-unread' : ''}"${rowAttrs}><a class="avatar" href="${userPath(user)}">${avatarMarkup(user, 's')}</a><div>${title}<div class="u-dimmed u-smaller">${esc(user.username || '')} · ${timeAgo(item.last_message_date || item.event_date)}</div></div>${readToggleHtml}</div>`;
      }))).join('') || '<div class="menu-empty">Chưa có mục nào.</div>';
      // DM previews have no read toggle; opening the menu still marks them read.
      if (kind === 'dm') {
        try {
          await Promise.all(visibleItems.filter((item) => item.is_unread).map((item) =>
            api.markConversationRead(item.conversation_id, item.last_message_date)));
        } catch {
          if (body.isConnected) body.insertAdjacentHTML('beforeend', '<div class="menu-empty">Không đánh dấu đã xem được. Hãy mở lại menu để thử lại.</div>');
        }
        refreshUnreadCounts(true);
      }
    } catch (err) {
      body.textContent = err.message;
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const toggle = document.querySelector('[data-header-menu][aria-expanded="true"]');
    closeHeaderMenus();
    toggle?.focus();
  });
  window.addEventListener('popstate', closeHeaderMenus);
  document.addEventListener('submit', (event) => {
      if (event.target.id !== 'header-search') return;
      event.preventDefault();
    const data = new FormData(event.target);
    const q = String(data.get('q') || '').trim();
    const member = String(data.get('member') || '').trim();
    if (!q && !member) return;
    closeHeaderMenus();
    navigate(`/search?${new URLSearchParams({ q, member })}`);
  });
}
