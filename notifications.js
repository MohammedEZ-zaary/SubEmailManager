// In-app notification center: the bell button in the top bar.
// Every status message the app shows (setStatus in renderer.js), every error, and the events of remote
// actions and the action queue are kept here, so the user can read them again after the small pop-up is gone.
// The list is saved in localStorage (the latest 200) and survives a restart.
//
//   notifications.init({ button, badge, onOpenLink })   once, after the page is built
//   notifications.add({ level, title, message, link })  level: 'info' | 'success' | 'warn' | 'error'
//   notifications.clear()
//
// "link" is a short name for a place in the app (for example "remote"); onOpenLink(link) takes the user there.

const STORAGE_KEY = 'appNotifications';
const MAX_ITEMS = 200;
const LEVELS = ['error', 'warn', 'success', 'info'];
const LEVEL_LABELS = { error: 'Error', warn: 'Needs attention', success: 'Done', info: '' };

let items = [];
let ui = null;
let panel = null;
let list = null;
let empty = null;
let countText = null;
let tabs = {};
let isOpen = false;
let filter = 'all';
let fresh = new Set();
let openLink = () => {};
let ageTimer = null;
let errorHooks = false;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function load() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    items = Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.id === 'string' && typeof item.message === 'string').slice(0, MAX_ITEMS)
      : [];
  } catch (error) {
    items = [];
  }
}

function save() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(items)); } catch (error) { /* storage is only a convenience */ }
}

load();

function ago(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(time).toLocaleString();
}

function add(entry) {
  const source = entry && typeof entry === 'object' ? entry : { message: entry };
  const message = String(source.message || '').trim().slice(0, 600);
  const title = String(source.title || '').trim().slice(0, 120);
  if (!message && !title) return null;
  const level = LEVELS.includes(source.level) ? source.level : 'info';
  const link = typeof source.link === 'string' ? source.link : '';

  // The same message twice in a row (for example a retry) is shown once.
  const last = items[0];
  if (last && last.message === message && last.title === title && last.level === level
    && Date.now() - Date.parse(last.time) < 1500) {
    return last;
  }

  const item = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    time: new Date().toISOString(),
    level,
    title,
    message: message || title,
    link,
    read: isOpen
  };
  if (isOpen) fresh.add(item.id);
  items.unshift(item);
  if (items.length > MAX_ITEMS) items.length = MAX_ITEMS;
  save();
  paint();
  return item;
}

function clear() {
  items = [];
  fresh = new Set();
  save();
  paint();
}

function remove(id) {
  items = items.filter((item) => item.id !== id);
  fresh.delete(id);
  save();
  paint();
}

// ---------- drawing ----------

function updateBadge() {
  if (!ui) return;
  const unread = items.filter((item) => !item.read);
  ui.badge.hidden = unread.length === 0;
  ui.badge.textContent = unread.length > 99 ? '99+' : String(unread.length);
  ui.badge.classList.toggle('has-error', unread.some((item) => item.level === 'error'));
  ui.button.setAttribute('aria-label', unread.length ? `Notifications, ${unread.length} unread` : 'Notifications');
  ui.button.title = unread.length ? `Notifications (${unread.length} unread)` : 'Notifications';
}

function renderList() {
  if (!list) return;
  const shown = filter === 'error' ? items.filter((item) => item.level === 'error') : items;
  const errors = items.filter((item) => item.level === 'error').length;
  tabs.all.textContent = `All (${items.length})`;
  tabs.error.textContent = `Errors (${errors})`;
  tabs.all.setAttribute('aria-pressed', String(filter === 'all'));
  tabs.error.setAttribute('aria-pressed', String(filter === 'error'));
  countText.textContent = '';

  list.replaceChildren();
  empty.hidden = shown.length > 0;
  empty.textContent = filter === 'error'
    ? 'No errors. Anything that goes wrong is listed here.'
    : 'Nothing yet. Status messages, errors and finished actions are listed here.';

  shown.forEach((item) => {
    const row = el('li', `notif-item notif-${item.level}${fresh.has(item.id) ? ' is-new' : ''}`);
    const bar = el('span', 'notif-bar');
    bar.setAttribute('aria-hidden', 'true');
    const body = el('div', 'notif-body');
    const label = LEVEL_LABELS[item.level];
    if (item.title || label) {
      const head = el('div', 'notif-head-line');
      if (label && item.level !== 'success') head.append(el('span', 'notif-level', label));
      if (item.title) head.append(el('strong', 'notif-title', item.title));
      body.append(head);
    }
    if (item.message && item.message !== item.title) body.append(el('p', 'notif-text', item.message));
    const meta = el('div', 'notif-meta');
    const time = el('time', 'notif-time', ago(item.time));
    time.dateTime = item.time;
    time.title = new Date(item.time).toLocaleString();
    meta.append(time);
    if (item.link) {
      const go = el('button', 'ra-link notif-open', 'Open');
      go.type = 'button';
      go.addEventListener('click', () => {
        closePanel(false);
        openLink(item.link);
      });
      meta.append(go);
    }
    body.append(meta);
    const dismiss = el('button', 'notif-dismiss', '×');
    dismiss.type = 'button';
    dismiss.title = 'Remove this notification';
    dismiss.setAttribute('aria-label', 'Remove this notification');
    dismiss.addEventListener('click', () => remove(item.id));
    row.append(bar, body, dismiss);
    list.append(row);
  });
}

function paint() {
  updateBadge();
  if (isOpen) renderList();
}

function place() {
  if (!ui || !panel) return;
  const box = ui.button.getBoundingClientRect();
  panel.style.top = `${Math.round(box.bottom + 8)}px`;
  panel.style.right = `${Math.max(12, Math.round(window.innerWidth - box.right))}px`;
}

function buildPanel() {
  panel = el('div', 'notif-panel');
  panel.id = 'notifPanel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Notifications');
  panel.hidden = true;

  const head = el('div', 'notif-header');
  head.append(el('h2', 'notif-heading', 'Notifications'));
  countText = el('span', 'notif-count');
  const clearBtn = el('button', 'button button-quiet', 'Clear all');
  clearBtn.type = 'button';
  clearBtn.addEventListener('click', clear);
  const closeBtn = el('button', 'notif-close', '×');
  closeBtn.type = 'button';
  closeBtn.title = 'Close';
  closeBtn.setAttribute('aria-label', 'Close notifications');
  closeBtn.addEventListener('click', () => closePanel(true));
  head.append(countText, clearBtn, closeBtn);

  const bar = el('div', 'notif-tabs');
  tabs.all = el('button', 'notif-tab', 'All');
  tabs.error = el('button', 'notif-tab', 'Errors');
  [['all', tabs.all], ['error', tabs.error]].forEach(([name, button]) => {
    button.type = 'button';
    button.addEventListener('click', () => { filter = name; renderList(); });
    bar.append(button);
  });

  list = el('ul', 'notif-list');
  empty = el('p', 'notif-empty');
  panel.append(head, bar, list, empty);
  document.body.append(panel);
}

function openPanel() {
  if (!ui || isOpen) return;
  isOpen = true;
  fresh = new Set(items.filter((item) => !item.read).map((item) => item.id));
  items.forEach((item) => { item.read = true; });
  save();
  panel.hidden = false;
  place();
  ui.button.setAttribute('aria-expanded', 'true');
  renderList();
  updateBadge();
  ageTimer = setInterval(renderList, 30000);
  const close = panel.querySelector('.notif-close');
  if (close) close.focus();
}

function closePanel(returnFocus) {
  if (!isOpen) return;
  isOpen = false;
  fresh = new Set();
  clearInterval(ageTimer);
  ageTimer = null;
  panel.hidden = true;
  ui.button.setAttribute('aria-expanded', 'false');
  if (returnFocus) ui.button.focus();
}

function reasonText(reason) {
  if (reason && typeof reason === 'object' && reason.message) return String(reason.message);
  return String(reason || 'A background task failed.');
}

function init(options) {
  const settings = options || {};
  if (typeof settings.onOpenLink === 'function') openLink = settings.onOpenLink;
  if (!settings.button || !settings.badge) return;
  if (ui) return;
  ui = { button: settings.button, badge: settings.badge };
  buildPanel();

  ui.button.addEventListener('click', () => { if (isOpen) closePanel(false); else openPanel(); });
  document.addEventListener('mousedown', (event) => {
    if (!isOpen) return;
    if (panel.contains(event.target) || ui.button.contains(event.target)) return;
    closePanel(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen) closePanel(true);
  });
  window.addEventListener('resize', () => { if (isOpen) place(); });

  // Errors nobody caught are listed too, so they are not lost.
  if (!errorHooks) {
    errorHooks = true;
    window.addEventListener('error', (event) => {
      add({ level: 'error', title: 'Unexpected error', message: event.message || 'An unexpected error happened.' });
    });
    window.addEventListener('unhandledrejection', (event) => {
      add({ level: 'error', title: 'Unexpected error', message: reasonText(event.reason) });
    });
  }
  updateBadge();
}

module.exports = { init, add, clear, open: openPanel, close: closePanel };
