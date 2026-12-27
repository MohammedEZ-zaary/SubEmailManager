// Proxies page (markup: proxies.html, styles: proxies.css, data file: proxyData.json through proxyStore.js).
//
// Every email record has proxy + proxy_port. This page groups the emails by proxy ("ip:port") and adds:
//  - health: every global check of a custom action tells which proxies gave Bad proxy (recordCheck below),
//  - data checks: invalid, missing or differently written proxies, overuse, banned proxies still in use,
//  - replacement: a plan that moves the emails of failing or banned proxies to spares from a pool. Nothing is
//    changed until the user presses Apply; each change goes into the email's change_history and the latest
//    replacement can be undone.
//
//   init({ container, getLists, setStatus, confirm, dataChanged })   once
//   show()                                                           every time the section is opened
//   recordCheck(entry)                                               after a global check (entry.check)
// getLists() returns [{ id, name, tag, emails: [record, ...] }] with the real record objects, so a replacement
// edits them in place; dataChanged() tells the app to redraw and save.

const fs = require('fs');
const { fileURLToPath } = require('url');
const { ipcRenderer } = require('electron');
const dataUtils = require('./data-utils');
const notifications = require('./notifications');

let ctx = {
  container: null,
  getLists: () => [],
  setStatus: () => {},
  confirm: (options) => Promise.resolve(window.confirm(options.message)),
  dataChanged: () => {}
};

let store = null;            // proxyData.json (settings, health, spares, batches)
let loadPromise = null;
let loadFailed = '';
let mounted = false;
const ui = {};
const view = { tab: 'proxies', search: '', status: 'all', tag: 'all', overusedOnly: false, sort: { key: 'status', dir: 1 }, limit: 200, expanded: '' };
let plan = null;             // { items: [...], notes: [...] }
let data = null;             // the last result of collect()

const STATUS_LABELS = { unknown: 'Not checked', ok: 'OK', bad: 'Bad', failing: 'Failing', banned: 'Banned' };
const STATUS_ORDER = { banned: 0, failing: 1, bad: 2, unknown: 3, ok: 4 };
const MAX_RUNS = 50;
const SHOW_ROWS = 100;

// ---------- small helpers ----------

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const byId = (id) => document.getElementById(id);
const plural = (count, word) => `${Number(count).toLocaleString()} ${count === 1 ? word : word.replace(/proxy$/, 'proxie') + 's'}`;
const lower = (value) => String(value || '').trim().toLowerCase();

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ago(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 31 ? `${days} d ago` : new Date(time).toLocaleDateString();
}

function say(text, isError) {
  if (!ui.message) return;
  ui.message.textContent = text || '';
  ui.message.classList.toggle('is-error', Boolean(isError));
}

async function copyText(text, what) {
  await ipcRenderer.invoke('clipboard:write', text);
  say(`Copied ${what}.`);
  ctx.setStatus(`Copied ${what}.`);
}

// ---------- reading a proxy ----------

const HOSTNAME = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

// Reads the proxy and port fields of a record. key is the standard "host:port" form (no leading zeros, lower
// case), so the same proxy written two ways is one proxy. issues: invalid | noPort | badPort | format.
function parseProxy(rawHost, rawPort) {
  const host = String(rawHost === undefined || rawHost === null ? '' : rawHost).trim();
  const port = String(rawPort === undefined || rawPort === null ? '' : rawPort).trim();
  if (!host) return { empty: true, issues: [] };
  const issues = [];
  let normHost = host.toLowerCase();
  let hostOk = false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (parts.every((part) => part <= 255)) { hostOk = true; normHost = parts.join('.'); }
  } else if (HOSTNAME.test(host)) {
    hostOk = true;
  }
  if (!hostOk) issues.push('invalid');
  let normPort = '';
  // 0000 is the normal default port, so only an empty field counts as missing.
  if (!port) issues.push('noPort');
  else if (/^0+$/.test(port)) normPort = '0000';
  else if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) issues.push('badPort');
  else normPort = String(Number(port));
  if (hostOk && (host !== normHost || (normPort && port !== normPort))) issues.push('format');
  return {
    empty: false,
    host,
    port,
    normHost,
    normPort,
    key: `${normHost}:${normPort || port || '0000'}`,
    ok: hostOk && Boolean(normPort),
    issues
  };
}

// "ip:port", "ip;port", "ip,port" or "ip port" (extra columns such as a user name are ignored).
function parseTarget(text) {
  const tokens = String(text || '').trim().split(/[\s;,:]+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const parsed = parseProxy(tokens[0], tokens[1]);
  return parsed.empty || !parsed.ok ? null : parsed;
}

// The IP (or host name) of a "host:port" key, without the port.
const hostOf = (key) => key.replace(/:[^:]*$/, '');

const subnetOf = (key) => {
  const match = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}:/.exec(key);
  return match ? match[1] : '';
};

// ---------- proxyData.json ----------

function ensureLoaded() {
  if (!loadPromise) {
    loadPromise = ipcRenderer.invoke('proxy:get').then((reply) => {
      if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'Could not read the proxy data.');
      store = reply.data;
    }).catch((error) => {
      loadFailed = error.message;
      store = { settings: { maxPerProxy: 5, failingAfter: 2, autoPlan: false }, health: {}, spares: [], batches: [] };
    });
  }
  return loadPromise;
}

let saveTimer = null;
let saving = Promise.resolve();

function saveNow() {
  clearTimeout(saveTimer);
  saving = saving.catch(() => {}).then(async () => {
    // A file that could not be read is never overwritten: it may hold data the page could not show.
    if (loadFailed) throw new Error(`The proxy data was not saved because it could not be read: ${loadFailed}`);
    const reply = await ipcRenderer.invoke('proxy:save', { data: store });
    if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'Could not save the proxy data.');
  });
  return saving;
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveNow().catch((error) => say(error.message, true)); }, 400);
}

const healthOf = (key) => {
  if (!store.health[key]) store.health[key] = { banned: false, bannedAt: '', replacedAt: '', note: '', runs: [] };
  return store.health[key];
};

// Status of one proxy, worked out from its global check history.
//   runs: oldest first. A run is "bad" when the emails on this proxy only got Bad proxy, "mixed" when some got
//   Bad proxy and some got OK or Not OK (the proxy did connect), and "good" otherwise.
function deriveHealth(key) {
  const h = store.health[key];
  const runs = (h && h.runs) || [];
  let streak = 0;
  for (let i = runs.length - 1; i >= 0 && runs[i].result === 'bad'; i -= 1) streak += 1;
  const lastBad = [...runs].reverse().find((run) => run.bad > 0);
  const lastWorked = [...runs].reverse().find((run) => run.ok + run.notOk > 0);
  let status = 'unknown';
  if (h && h.banned) status = 'banned';
  else if (runs.length === 0) status = 'unknown';
  else if (streak >= store.settings.failingAfter) status = 'failing';
  else if (runs[runs.length - 1].result === 'bad') status = 'bad';
  else status = 'ok';
  return {
    status,
    streak,
    runs,
    banned: Boolean(h && h.banned),
    note: (h && h.note) || '',
    lastBadAt: lastBad ? lastBad.at : '',
    lastWorkedAt: lastWorked ? lastWorked.at : ''
  };
}

// Called after every global check (remoteSetupAction). The emails found in Bad proxy, Not OK and OK are
// counted per proxy and added to that proxy's history. Checking the same run twice replaces its entry.
async function recordCheck(entry) {
  await ensureLoaded();
  const check = entry && entry.check;
  if (!check) return;
  // Without a readable Bad proxy file nothing can be said about the proxies.
  if (!check.badProxy || check.badProxy.error) return;
  const sections = [['badProxy', 'bad'], ['notOk', 'notOk'], ['ok', 'ok']];
  const perProxy = new Map();
  sections.forEach(([section, field]) => {
    const part = check[section];
    if (!part || part.error || !Array.isArray(part.records)) return;
    part.records.forEach((record) => {
      const parsed = parseProxy(record.proxy, record.proxy_port);
      if (parsed.empty) return;
      const counts = perProxy.get(parsed.key) || { bad: 0, ok: 0, notOk: 0 };
      counts[field] += 1;
      perProxy.set(parsed.key, counts);
    });
  });
  if (perProxy.size === 0) return;

  const at = check.ranAt || new Date().toISOString();
  const newlyFailing = [];
  const badThisRun = [];
  perProxy.forEach((counts, key) => {
    const h = healthOf(key);
    const before = deriveHealth(key);
    const worked = counts.ok + counts.notOk;
    const run = {
      id: String(entry.id || ''),
      at,
      bad: counts.bad,
      ok: counts.ok,
      notOk: counts.notOk,
      result: counts.bad > 0 && worked === 0 ? 'bad' : (counts.bad > 0 ? 'mixed' : 'good'),
      worker: String(entry.workertag || ''),
      action: String(entry.actionName || '')
    };
    const index = run.id ? h.runs.findIndex((item) => item.id === run.id) : -1;
    if (index >= 0) h.runs[index] = run;
    else h.runs.push(run);
    if (h.runs.length > MAX_RUNS) h.runs.splice(0, h.runs.length - MAX_RUNS);
    const after = deriveHealth(key);
    if (run.result === 'bad') badThisRun.push(key);
    if (after.status === 'failing' && before.status !== 'failing') newlyFailing.push(key);
  });
  scheduleSave();

  if (newlyFailing.length > 0) {
    const shown = newlyFailing.slice(0, 4).join(', ');
    notifications.add({
      level: 'warn',
      title: 'Proxies failing',
      message: `${plural(newlyFailing.length, 'proxy')} failed ${store.settings.failingAfter} global check${store.settings.failingAfter === 1 ? '' : 's'} in a row: ${shown}${newlyFailing.length > 4 ? ', …' : ''}. Open Proxies > Replacement to move their emails to spares.`,
      link: 'proxies'
    });
  }
  const outage = outageSubnets(badThisRun, [...perProxy.keys()]);
  if (outage.length > 0) {
    notifications.add({
      level: 'warn',
      title: 'Possible proxy provider problem',
      message: `Several proxies in ${outage.join(', ')}.x failed in the same run. Check with the provider before replacing them.`,
      link: 'proxies'
    });
  }
  if (mounted && !ctx.container.hidden) render();
}

// Subnets (first three numbers) where at least three proxies failed together and at least half of the proxies
// seen there failed: more likely a provider problem than dead proxies.
function outageSubnets(badKeys, allKeys) {
  const bad = new Map();
  const all = new Map();
  badKeys.forEach((key) => { const net = subnetOf(key); if (net) bad.set(net, (bad.get(net) || 0) + 1); });
  allKeys.forEach((key) => { const net = subnetOf(key); if (net) all.set(net, (all.get(net) || 0) + 1); });
  return [...bad.entries()].filter(([net, count]) => count >= 3 && count / all.get(net) >= 0.5).map(([net]) => net);
}

// ---------- collecting the proxies of the emails ----------

function collect() {
  const lists = ctx.getLists();
  const rows = new Map();
  const found = { noProxy: [], invalid: [], noPort: [], badPort: [], format: [] };
  const tags = new Set();
  let emailTotal = 0;

  lists.forEach((list) => {
    if (list.tag) tags.add(list.tag);
    list.emails.forEach((record) => {
      emailTotal += 1;
      const parsed = parseProxy(record.proxy, record.proxy_port);
      const ref = { record, list };
      if (parsed.empty) { found.noProxy.push(ref); return; }
      let row = rows.get(parsed.key);
      if (!row) {
        row = { key: parsed.key, host: parsed.normHost, port: parsed.normPort || parsed.port, refs: [], listCounts: new Map(), raws: new Set(), parsedOk: parsed.ok };
        rows.set(parsed.key, row);
      }
      row.refs.push(ref);
      row.raws.add(`${parsed.host}:${parsed.port}`);
      const listInfo = row.listCounts.get(list.id) || { name: list.name || 'Untitled list', tag: list.tag || '', count: 0 };
      listInfo.count += 1;
      row.listCounts.set(list.id, listInfo);
      parsed.issues.forEach((issue) => { if (found[issue]) found[issue].push({ ...ref, parsed }); });
    });
  });

  const max = store.settings.maxPerProxy;
  const list = [...rows.values()].map((row) => {
    const health = deriveHealth(row.key);
    return {
      ...row,
      health,
      status: health.status,
      emails: row.refs.length,
      overused: row.refs.length > max,
      tags: [...new Set([...row.listCounts.values()].map((info) => info.tag).filter(Boolean))]
    };
  });
  const byKey = new Map(list.map((row) => [row.key, row]));
  // The same proxy written in more than one way also counts as a format problem.
  const inFormat = new Set(found.format.map((item) => item.record));
  list.forEach((row) => {
    if (row.raws.size > 1) {
      row.refs.forEach((ref) => {
        if (inFormat.has(ref.record)) return;
        inFormat.add(ref.record);
        found.format.push({ ...ref, parsed: parseProxy(ref.record.proxy, ref.record.proxy_port) });
      });
    }
  });
  return { rows: list, byKey, found, tags: [...tags].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })), emailTotal };
}

const inUse = (key) => (data && data.byKey.get(key) ? data.byKey.get(key).emails : 0);
const isCandidate = (row) => row.health.banned || row.status === 'failing';

// ---------- drawing: summary cards and tabs ----------

function renderCards() {
  const failing = data.rows.filter((row) => row.status === 'failing' || row.status === 'bad').length;
  const banned = data.rows.filter((row) => row.health.banned).length;
  const overused = data.rows.filter((row) => row.overused).length;
  const withProxy = data.rows.reduce((sum, row) => sum + row.emails, 0);
  const freeSpares = freeSpareList().length;
  const average = data.rows.length ? (withProxy / data.rows.length).toFixed(1) : '0';
  const cards = [
    ['Proxies in use', data.rows.length.toLocaleString(), '', `${average} emails per proxy on average`],
    ['Emails with a proxy', withProxy.toLocaleString(), '', `of ${data.emailTotal.toLocaleString()} emails`],
    ['Bad or failing', failing.toLocaleString(), failing ? 'bad' : '', 'from the global checks'],
    ['Banned in use', banned.toLocaleString(), banned ? 'bad' : '', 'proxies you banned'],
    ['Overused', overused.toLocaleString(), overused ? 'warn' : '', `more than ${store.settings.maxPerProxy} emails`],
    ['No proxy', data.found.noProxy.length.toLocaleString(), data.found.noProxy.length ? 'warn' : '', 'emails with an empty proxy'],
    ['Free spares', freeSpares.toLocaleString(), '', 'ready in the pool']
  ];
  ui.cards.replaceChildren(...cards.map(([label, value, tone, hint]) => {
    const card = el('div', `px-card${tone ? ` px-card-${tone}` : ''}`);
    card.append(el('span', 'px-card-label', label), el('strong', 'px-card-value', value), el('span', 'px-card-hint', hint));
    return card;
  }));
}

function renderTabs() {
  const issueCount = checkDefinitions().reduce((sum, check) => sum + check.items.length, 0);
  const candidates = data.rows.filter(isCandidate).length;
  const badges = { proxies: '', replace: candidates ? String(candidates) : '', pool: '', checks: issueCount ? String(issueCount > 999 ? '999+' : issueCount) : '' };
  ui.tabs.forEach((button) => {
    const tab = button.dataset.tab;
    button.setAttribute('aria-selected', String(tab === view.tab));
    button.querySelector('.px-tab-badge')?.remove();
    if (badges[tab]) button.append(el('span', `px-tab-badge${tab === 'replace' ? ' is-alert' : ''}`, badges[tab]));
  });
  ui.panels.forEach((panel) => { panel.hidden = panel.dataset.tabPanel !== view.tab; });
}

function setTab(tab) {
  view.tab = tab;
  render();
  if (tab === 'replace' && !plan && store.settings.autoPlan) suggest(true);
}

// ---------- drawing: proxies table ----------

// Health of one proxy from 0 to 100, or null when it has never been checked.
//   Bad in a row > 0: 70% at most, falling to 0% when it reaches the "Failing after" setting.
//   Worked since its last bad run: starts at 60% and recovers to 100% over 7 days.
function healthScore(health) {
  if (health.banned) return 0;
  if (health.runs.length === 0) return null;
  if (health.streak > 0) return Math.max(0, Math.round(70 * (1 - health.streak / store.settings.failingAfter)));
  const lastBad = Date.parse(health.lastBadAt);
  if (Number.isNaN(lastBad)) return 100;
  const days = Math.max(0, Date.now() - lastBad) / 86400000;
  return Math.round(60 + 40 * Math.min(1, days / 7));
}

// Color group of a score, used by the health bar and the copy buttons.
const toneOf = (score) => (score === null ? 'none' : score >= 80 ? 'good' : score >= 30 ? 'warn' : 'bad');

function copyGroup(tone, label) {
  const found = [...new Set(data.rows.filter((row) => toneOf(healthScore(row.health)) === tone).map((row) => hostOf(row.key)))];
  if (found.length === 0) { say(`There is no ${label} proxy to copy.`); return; }
  copyText(found.join('\n'), plural(found.length, `${label} IP`)).catch((error) => say(error.message, true));
}

function healthBar(row) {
  const score = healthScore(row.health);
  const tone = toneOf(score);
  const box = el('div', `px-health px-health-${tone}`);
  const top = el('div', 'px-health-top');
  top.append(el('span', '', STATUS_LABELS[row.status]), el('strong', '', score === null ? '–' : `${score}%`));
  const track = el('div', 'px-health-track');
  const fill = el('div', 'px-health-fill');
  // A small red stub stays visible at 0%, so a failing proxy does not look unchecked.
  fill.style.width = score === null ? '0' : `${Math.max(6, score)}%`;
  track.append(fill);
  box.append(top, track);
  box.title = score === null
    ? 'No global check yet'
    : `Health ${score}% · bad in a row: ${row.health.streak} · last bad: ${row.health.lastBadAt ? ago(row.health.lastBadAt) : 'never'}`;
  return box;
}

function renderStatusChips() {
  ui.status.querySelectorAll('.px-chip').forEach((chip) => {
    const status = chip.dataset.status;
    const count = status === 'all' ? data.rows.length : data.rows.filter((row) => row.status === status).length;
    chip.querySelector('.px-chip-count').textContent = count.toLocaleString();
    chip.setAttribute('aria-pressed', String(view.status === status));
  });
}

function pill(status, extra) {
  return el('span', `px-pill px-pill-${status}`, extra || STATUS_LABELS[status] || status);
}

function visibleRows() {
  const query = lower(view.search);
  const rows = data.rows.filter((row) => {
    if (view.status !== 'all' && row.status !== view.status) return false;
    if (view.tag !== 'all' && !row.tags.includes(view.tag)) return false;
    if (view.overusedOnly && !row.overused) return false;
    if (!query) return true;
    if (row.key.includes(query)) return true;
    if (lower(row.health.note).includes(query)) return true;
    if ([...row.listCounts.values()].some((info) => lower(info.name).includes(query) || lower(info.tag).includes(query))) return true;
    return row.refs.some((ref) => lower(ref.record.email).includes(query));
  });
  const { key, dir } = view.sort;
  const value = (row) => {
    if (key === 'key') return row.key;
    if (key === 'emails') return row.emails;
    if (key === 'lists') return row.listCounts.size;
    // Same status order as before; inside one status, the lowest health comes first.
    if (key === 'status') return STATUS_ORDER[row.status] * 1000 + (healthScore(row.health) ?? 0);
    if (key === 'streak') return row.health.streak;
    if (key === 'lastBad') return Date.parse(row.health.lastBadAt) || 0;
    if (key === 'lastOk') return Date.parse(row.health.lastWorkedAt) || 0;
    return 0;
  };
  return rows.sort((a, b) => {
    const left = value(a);
    const right = value(b);
    const order = typeof left === 'string' ? left.localeCompare(right, undefined, { numeric: true }) : left - right;
    return (order || b.emails - a.emails || a.key.localeCompare(b.key, undefined, { numeric: true })) * (order ? dir : 1);
  });
}

function renderTagFilter() {
  const wanted = data.tags.includes(view.tag) ? view.tag : 'all';
  view.tag = wanted;
  ui.tag.replaceChildren(...[['all', 'All tags'], ...data.tags.map((tag) => [tag, tag])].map(([value, label]) => {
    const option = el('option', '', label);
    option.value = value;
    return option;
  }));
  ui.tag.value = wanted;
}

function renderTable() {
  renderStatusChips();
  const rows = visibleRows();
  const shown = rows.slice(0, view.limit);
  ui.tableHint.textContent = data.rows.length === 0
    ? 'No email has a proxy yet.'
    : `${plural(rows.length, 'proxy')} shown of ${data.rows.length.toLocaleString()}. Click a row for its lists, history and actions.`;
  ui.table.replaceChildren();
  const head = el('thead');
  const headRow = el('tr');
  [['key', 'Proxy'], ['emails', 'Emails'], ['lists', 'Lists'], ['status', 'Status'], ['streak', 'Bad in a row'], ['lastBad', 'Last bad'], ['lastOk', 'Last worked']].forEach(([key, label]) => {
    const th = el('th', 'px-sort');
    const button = el('button', 'px-sort-btn', label);
    button.type = 'button';
    if (view.sort.key === key) button.append(el('span', 'px-sort-arrow', view.sort.dir === 1 ? ' ▲' : ' ▼'));
    button.addEventListener('click', () => {
      view.sort = { key, dir: view.sort.key === key ? -view.sort.dir : (key === 'key' || key === 'status' ? 1 : -1) };
      render();
    });
    th.append(button);
    headRow.append(th);
  });
  headRow.append(el('th', '', ''));
  head.append(headRow);
  const body = el('tbody');
  if (shown.length === 0) {
    const row = el('tr');
    const cell = el('td', 'ra-empty-cell', data.rows.length === 0 ? 'Nothing to show.' : 'No proxy matches the filters.');
    cell.colSpan = 8;
    row.append(cell);
    body.append(row);
  }
  shown.forEach((row) => {
    const tr = el('tr', `px-row${view.expanded === row.key ? ' is-open' : ''}`);
    tr.tabIndex = 0;
    tr.setAttribute('aria-expanded', String(view.expanded === row.key));
    const toggle = () => { view.expanded = view.expanded === row.key ? '' : row.key; renderTable(); };
    tr.addEventListener('click', (event) => { if (!(event.target instanceof HTMLButtonElement)) toggle(); });
    tr.addEventListener('keydown', (event) => { if (event.key === 'Enter' && event.target === tr) toggle(); });
    const proxyCell = el('td', 'px-key');
    proxyCell.append(el('span', '', row.key));
    if (row.overused) proxyCell.append(el('span', 'px-flag', 'Overused'));
    if (row.raws.size > 1) proxyCell.append(el('span', 'px-flag', 'Written differently'));
    const listsCell = el('td', '', plural(row.listCounts.size, 'list') + (row.tags.length ? ` · ${row.tags.join(', ')}` : ''));
    const statusCell = el('td');
    statusCell.append(healthBar(row));
    const actions = el('td', 'px-actions');
    const replace = el('button', 'button button-quiet', 'Replace…');
    replace.type = 'button';
    replace.addEventListener('click', () => startSingle(row));
    actions.append(replace);
    [proxyCell, el('td', '', row.emails.toLocaleString()), listsCell, statusCell,
      el('td', '', row.health.streak ? String(row.health.streak) : '–'),
      el('td', '', row.health.lastBadAt ? ago(row.health.lastBadAt) : '–'),
      el('td', '', row.health.lastWorkedAt ? ago(row.health.lastWorkedAt) : '–'), actions].forEach((cell) => tr.append(cell));
    body.append(tr);
    if (view.expanded === row.key) body.append(detailRow(row));
  });
  ui.table.append(head, body);
  ui.more.hidden = rows.length <= shown.length;
  ui.more.textContent = `Show more (${(rows.length - shown.length).toLocaleString()} left)`;
}

function detailRow(row) {
  const tr = el('tr', 'px-detail');
  const cell = el('td');
  cell.colSpan = 8;
  const grid = el('div', 'px-detail-grid');

  const listsBox = el('div');
  listsBox.append(el('h4', '', 'Lists'));
  const ul = el('ul', 'px-plain-list');
  [...row.listCounts.values()].sort((a, b) => b.count - a.count).forEach((info) => {
    ul.append(el('li', '', `${info.name}${info.tag ? ` (${info.tag})` : ''} · ${plural(info.count, 'email')}`));
  });
  listsBox.append(ul);
  if (row.raws.size > 1) listsBox.append(el('p', 'ra-hint', `Written as: ${[...row.raws].join('  ·  ')}`));

  const historyBox = el('div');
  historyBox.append(el('h4', '', 'Global check history'));
  if (row.health.runs.length === 0) {
    historyBox.append(el('p', 'ra-hint', 'No global check has included this proxy yet. History is filled when an action finishes and its global check runs.'));
  } else {
    const hist = el('ul', 'px-plain-list');
    [...row.health.runs].reverse().slice(0, 8).forEach((run) => {
      hist.append(el('li', '', `${ago(run.at)} · ${run.result === 'bad' ? 'Bad' : run.result === 'mixed' ? 'Mixed' : 'Good'} · bad ${run.bad}, ok ${run.ok}, not OK ${run.notOk}${run.worker ? ` · ${run.worker}` : ''}${run.action ? ` · ${run.action}` : ''}`));
    });
    historyBox.append(hist);
  }

  const noteBox = el('div');
  noteBox.append(el('h4', '', 'Note'));
  const note = document.createElement('textarea');
  note.rows = 3;
  note.maxLength = 300;
  note.value = row.health.note;
  note.placeholder = 'For example: slow at night';
  note.addEventListener('change', () => { healthOf(row.key).note = note.value.trim(); scheduleSave(); say('Note saved.'); });
  noteBox.append(note);

  const tools = el('div', 'px-detail-tools');
  const button = (label, handler, className) => {
    const node = el('button', `button button-quiet ${className || ''}`.trim(), label);
    node.type = 'button';
    node.addEventListener('click', () => { Promise.resolve(handler()).catch((error) => say(error.message, true)); });
    return node;
  };
  tools.append(
    button('Copy proxy', () => copyText(hostOf(row.key), `IP ${hostOf(row.key)}`)),
    button('Copy its emails (raw text)', () => copyText(dataUtils.formatRawCopyData(row.refs.map((ref) => ref.record)), `${plural(row.emails, 'email')} using ${row.key}`)),
    button(row.health.banned ? 'Unban' : 'Ban this proxy', () => toggleBan(row), row.health.banned ? '' : 'button-danger'),
    button('Clear history', () => clearHistory(row))
  );
  grid.append(listsBox, historyBox, noteBox);
  cell.append(grid, tools);
  tr.append(cell);
  return tr;
}

async function toggleBan(row) {
  const h = healthOf(row.key);
  if (!h.banned) {
    const ok = await ctx.confirm({
      title: `Ban ${row.key}?`,
      message: `${plural(row.emails, 'email')} use it. A banned proxy is always picked by Suggest replacements, is never used as a spare and cannot be added to the pool.`,
      confirmLabel: 'Ban',
      kind: 'danger',
      danger: true
    });
    if (!ok) return;
    h.banned = true;
    h.bannedAt = new Date().toISOString();
  } else {
    h.banned = false;
    h.bannedAt = '';
  }
  await saveNow();
  say(h.banned ? `Banned ${row.key}.` : `Unbanned ${row.key}.`);
  render();
}

async function clearHistory(row) {
  const ok = await ctx.confirm({
    title: `Clear the history of ${row.key}?`,
    message: 'Its global check history is removed, so it shows as Not checked. The ban flag and the note stay.',
    confirmLabel: 'Clear',
    kind: 'danger',
    danger: true
  });
  if (!ok) return;
  healthOf(row.key).runs = [];
  await saveNow();
  render();
}

// ---------- replacement ----------

// Spares that can take emails: not banned, not failing themselves, and still valid.
function freeSpareList() {
  return store.spares.filter((spare) => {
    const h = store.health[spare.key];
    if (h && h.banned) return false;
    const status = deriveHealth(spare.key).status;
    return status !== 'failing' && status !== 'bad';
  });
}

// Builds the plan: for each proxy to replace, its emails are given to the spares with the fewest emails first,
// never above the limit. Emails that do not fit are shown with an empty new proxy, to be filled in by hand.
function buildPlan(rows) {
  const max = store.settings.maxPerProxy;
  const candidates = new Set(rows.map((row) => row.key));
  const load = new Map();
  const spares = freeSpareList().filter((spare) => !candidates.has(spare.key));
  spares.forEach((spare) => load.set(spare.key, inUse(spare.key)));
  const items = [];
  [...rows].sort((a, b) => b.emails - a.emails).forEach((row) => {
    const remaining = row.refs.slice();
    while (remaining.length > 0) {
      const open = spares.filter((spare) => load.get(spare.key) < max).sort((a, b) => load.get(a.key) - load.get(b.key));
      if (open.length === 0) {
        items.push({ id: `${row.key}#${items.length}`, oldKey: row.key, newText: '', refs: remaining.splice(0), checked: false, missing: true });
        break;
      }
      const spare = open[0];
      const take = Math.min(max - load.get(spare.key), remaining.length);
      load.set(spare.key, load.get(spare.key) + take);
      items.push({ id: `${row.key}#${items.length}`, oldKey: row.key, newText: spare.key, refs: remaining.splice(0, take), checked: true, missing: false });
    }
  });
  const notes = [];
  const bySubnet = new Map();
  rows.forEach((row) => { const net = subnetOf(row.key); if (net) bySubnet.set(net, (bySubnet.get(net) || 0) + 1); });
  bySubnet.forEach((count, net) => {
    if (count >= 3) notes.push(`${plural(count, 'proxy')} in ${net}.x are in this plan. When many proxies of one provider fail together it is often a provider problem, not dead proxies. It may be worth checking before you replace them.`);
  });
  if (items.some((item) => item.missing)) notes.push('There are not enough spare proxies with free room. Add spares in Spare pool & settings, or type a proxy yourself in the New proxy column.');
  return { items, notes };
}

function suggest(quiet) {
  const rows = data.rows.filter(isCandidate);
  if (rows.length === 0) {
    plan = null;
    if (!quiet) say(`No proxy needs replacing. A proxy is picked when it is banned or failed ${plural(store.settings.failingAfter, 'global check')} in a row.`);
    render();
    return;
  }
  plan = buildPlan(rows);
  view.tab = 'replace';
  say('');
  render();
}

function startSingle(row) {
  plan = buildPlan([row]);
  view.tab = 'replace';
  say(`Replacement plan for ${row.key}. Pick or type the new proxy, then press Apply.`);
  render();
}

function itemTarget(item) { return parseTarget(item.newText); }

function renderPlan() {
  ui.spareList.replaceChildren(...store.spares.map((spare) => {
    const option = el('option');
    option.value = spare.key;
    option.label = `${inUse(spare.key)} of ${store.settings.maxPerProxy} emails in use`;
    return option;
  }));
  const hasPlan = Boolean(plan && plan.items.length);
  ui.apply.hidden = !hasPlan;
  ui.cancelPlan.hidden = !hasPlan;
  ui.planWrap.hidden = !hasPlan;
  const candidates = data.rows.filter(isCandidate).length;
  ui.suggest.textContent = hasPlan ? 'Build the plan again' : 'Suggest replacements';
  ui.planIntro.textContent = hasPlan
    ? 'Untick a row to leave it out. In New proxy, choose a spare from the list or type any ip:port. Press Apply when it looks right.'
    : (candidates
      ? `${plural(candidates, 'proxy')} need replacing (banned, or failed ${plural(store.settings.failingAfter, 'global check')} in a row). Press Suggest replacements to see a plan.`
      : 'No proxy needs replacing now. You can still press Replace… on any row of the Proxies tab to move its emails by hand.');
  const notes = hasPlan ? plan.notes : [];
  ui.planWarn.hidden = notes.length === 0;
  ui.planWarn.replaceChildren(...notes.map((text) => el('p', '', text)));

  ui.planTable.replaceChildren();
  if (hasPlan) {
    const head = el('thead');
    const headRow = el('tr');
    ['', 'Old proxy', 'Emails', 'New proxy', 'Room on the new proxy'].forEach((label) => headRow.append(el('th', '', label)));
    head.append(headRow);
    const body = el('tbody');
    plan.items.forEach((item) => {
      const row = el('tr');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = item.checked;
      check.setAttribute('aria-label', `Include ${item.oldKey}`);
      const room = el('td', 'px-room');
      const updateRoom = () => {
        const target = itemTarget(item);
        if (!item.newText.trim()) { room.textContent = 'Type a proxy'; room.className = 'px-room is-warn'; return; }
        if (!target) { room.textContent = 'Not a valid ip:port'; room.className = 'px-room is-error'; return; }
        const banned = store.health[target.key] && store.health[target.key].banned;
        const planned = plan.items.filter((other) => other.checked && itemTarget(other) && itemTarget(other).key === target.key).reduce((sum, other) => sum + other.refs.length, 0);
        const total = inUse(target.key) + planned;
        const over = total > store.settings.maxPerProxy;
        room.textContent = banned ? 'This proxy is banned' : `${total} of ${store.settings.maxPerProxy} emails after this${over ? ' (over the limit)' : ''}`;
        room.className = `px-room${banned ? ' is-error' : over ? ' is-warn' : ''}`;
      };
      check.addEventListener('change', () => { item.checked = check.checked; ui.apply.disabled = !plan.items.some((entry) => entry.checked); updateRoom(); });
      const checkCell = el('td');
      checkCell.append(check);
      const oldCell = el('td', 'px-key');
      const oldRow = data.byKey.get(item.oldKey);
      oldCell.append(el('span', '', item.oldKey));
      if (oldRow) oldCell.append(pill(oldRow.status));
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'px-target';
      input.setAttribute('list', 'pxSpareList');
      input.placeholder = 'ip:port';
      input.spellcheck = false;
      input.value = item.newText;
      input.setAttribute('aria-label', `New proxy for ${item.oldKey}`);
      input.addEventListener('input', () => { item.newText = input.value; updateRoom(); });
      const inputCell = el('td');
      inputCell.append(input);
      row.append(checkCell, oldCell, el('td', '', `${item.refs.length.toLocaleString()} (${plural(new Set(item.refs.map((ref) => ref.list.id)).size, 'list')})`), inputCell, room);
      body.append(row);
      updateRoom();
    });
    ui.planTable.append(head, body);
    ui.apply.disabled = !plan.items.some((entry) => entry.checked);
  }
  renderBatches();
}

function renderBatches() {
  ui.batches.replaceChildren();
  if (store.batches.length === 0) {
    ui.batches.append(el('p', 'ra-empty', 'No replacements yet.'));
    return;
  }
  const firstOpen = store.batches.find((batch) => !batch.undone);
  const table = el('table', 'ra-table px-table');
  const head = el('thead');
  const headRow = el('tr');
  ['When', 'What', 'Emails', ''].forEach((label) => headRow.append(el('th', '', label)));
  head.append(headRow);
  const body = el('tbody');
  store.batches.forEach((batch) => {
    const row = el('tr');
    const buttons = el('td', 'px-actions');
    if (batch.undone) buttons.append(el('span', 'px-pill px-pill-unknown', 'Undone'));
    else if (batch === firstOpen) {
      const undo = el('button', 'button button-quiet', 'Undo last replacement');
      undo.type = 'button';
      undo.addEventListener('click', () => { undoBatch(batch).catch((error) => say(error.message, true)); });
      buttons.append(undo);
    }
    row.append(el('td', '', `${new Date(batch.at).toLocaleString()} (${ago(batch.at)})`), el('td', '', batch.summary), el('td', '', batch.items.length.toLocaleString()), buttons);
    body.append(row);
  });
  table.append(head, body);
  const wrap = el('div', 'ra-table-wrap');
  wrap.append(table);
  ui.batches.append(wrap);
}

// Writes the new proxy into a record the same way the app's own edits do: change_history for each changed
// field, the last-update key and the edit time.
function writeProxy(record, host, port, when) {
  if (String(record.proxy || '') !== host) {
    dataUtils.appendEmailChangeHistory(record, 'proxy', record.proxy, when, host);
    record.proxy = host;
    record.the_last_update_key = 'proxy';
  }
  if (String(record.proxy_port || '') !== port) {
    dataUtils.appendEmailChangeHistory(record, 'proxy_port', record.proxy_port, when, port);
    record.proxy_port = port;
    record.the_last_update_key = 'proxy_port';
  }
  record.last_time_edited = when;
}

async function applyPlan() {
  if (!plan) return;
  const items = plan.items.filter((item) => item.checked);
  if (items.length === 0) { say('Tick at least one row.', true); return; }
  const targets = new Map();
  for (const item of items) {
    const target = itemTarget(item);
    if (!target) { say(`The new proxy for ${item.oldKey} is not a valid ip:port (the port must be 0000 or 1 to 65535).`, true); return; }
    if (store.health[target.key] && store.health[target.key].banned) { say(`${target.key} is banned. Choose another new proxy for ${item.oldKey}.`, true); return; }
    if (target.key === item.oldKey) { say(`The new proxy for ${item.oldKey} is the same proxy.`, true); return; }
    targets.set(item, target);
  }
  const load = new Map();
  items.forEach((item) => { const key = targets.get(item).key; load.set(key, (load.get(key) || inUse(key)) + item.refs.length); });
  const over = [...load.entries()].filter(([, total]) => total > store.settings.maxPerProxy);
  const emailCount = items.reduce((sum, item) => sum + item.refs.length, 0);
  const proxyCount = new Set(items.map((item) => item.oldKey)).size;
  const ok = await ctx.confirm({
    title: 'Apply the replacement?',
    message: `${plural(emailCount, 'email')} will move from ${plural(proxyCount, 'proxy')} to ${plural(load.size, 'new proxy')}.${over.length ? ` ${plural(over.length, 'new proxy')} will go over the limit of ${store.settings.maxPerProxy} emails.` : ''} Each change is saved in the email's history, and you can undo the last replacement.`,
    confirmLabel: 'Apply',
    kind: 'question'
  });
  if (!ok) return;

  const when = stamp();
  const batchItems = [];
  items.forEach((item) => {
    const target = targets.get(item);
    item.refs.forEach(({ record, list }) => {
      const oldProxy = String(record.proxy || '');
      const oldPort = String(record.proxy_port || '');
      if (oldProxy === target.normHost && oldPort === target.normPort) return;
      writeProxy(record, target.normHost, target.normPort, when);
      batchItems.push({ recordId: record.id, listId: list.id, email: record.email, oldProxy, oldPort, newProxy: target.normHost, newPort: target.normPort });
    });
    const h = healthOf(item.oldKey);
    h.replacedAt = new Date().toISOString();
  });
  if (batchItems.length === 0) { say('Nothing changed: the emails already use those proxies.'); return; }
  store.batches.unshift({
    id: `batch-${Date.now().toString(36)}`,
    at: new Date().toISOString(),
    undone: false,
    summary: `${plural(proxyCount, 'proxy')} → ${plural(load.size, 'new proxy')}`,
    items: batchItems
  });
  if (store.batches.length > 20) store.batches.length = 20;
  await saveNow();
  plan = null;
  say(`Moved ${plural(batchItems.length, 'email')} to new proxies. You can undo it under Recent replacements.`);
  ctx.setStatus(`Proxy replacement applied to ${plural(batchItems.length, 'email')}.`);
  ctx.dataChanged();
  render();
}

async function undoBatch(batch) {
  const ok = await ctx.confirm({
    title: 'Undo the last replacement?',
    message: `The old proxies are put back on ${plural(batch.items.length, 'email')}. An email whose proxy was changed again since is left as it is.`,
    confirmLabel: 'Undo',
    kind: 'question'
  });
  if (!ok) return;
  const byId = new Map();
  ctx.getLists().forEach((list) => list.emails.forEach((record) => byId.set(record.id, record)));
  const when = stamp();
  let reverted = 0;
  let skipped = 0;
  batch.items.forEach((item) => {
    const record = byId.get(item.recordId);
    if (!record || String(record.proxy || '') !== item.newProxy || String(record.proxy_port || '') !== item.newPort) { skipped += 1; return; }
    writeProxy(record, item.oldProxy, item.oldPort, when);
    reverted += 1;
  });
  batch.undone = true;
  await saveNow();
  say(`Put the old proxy back on ${plural(reverted, 'email')}${skipped ? `; ${plural(skipped, 'email')} changed since and were left as they are` : ''}.`);
  ctx.setStatus(`Replacement undone for ${plural(reverted, 'email')}.`);
  ctx.dataChanged();
  render();
}

// ---------- spare pool & settings ----------

function renderPool() {
  ui.max.value = String(store.settings.maxPerProxy);
  ui.failAfter.value = String(store.settings.failingAfter);
  ui.autoPlan.checked = store.settings.autoPlan;
  ui.poolTable.replaceChildren();
  const head = el('thead');
  const headRow = el('tr');
  ['Spare proxy', 'In use', 'Status', 'Added', ''].forEach((label) => headRow.append(el('th', '', label)));
  head.append(headRow);
  const body = el('tbody');
  if (store.spares.length === 0) {
    const row = el('tr');
    const cell = el('td', 'ra-empty-cell', 'The pool is empty. Paste proxies above and press Add to pool.');
    cell.colSpan = 5;
    row.append(cell);
    body.append(row);
  }
  store.spares.forEach((spare) => {
    const row = el('tr');
    const used = inUse(spare.key);
    const status = deriveHealth(spare.key).status;
    const remove = el('button', 'button button-quiet button-danger', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      store.spares = store.spares.filter((item) => item.key !== spare.key);
      saveNow().catch((error) => say(error.message, true));
      render();
    });
    const actions = el('td', 'px-actions');
    actions.append(remove);
    const statusCell = el('td');
    statusCell.append(pill(status));
    row.append(el('td', 'px-key', spare.key), el('td', '', `${used} of ${store.settings.maxPerProxy} emails`), statusCell, el('td', '', ago(spare.addedAt)), actions);
    body.append(row);
  });
  ui.poolTable.append(head, body);
}

async function addToPool() {
  const lines = ui.poolText.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) { say('Paste at least one proxy.', true); return; }
  const known = new Set(store.spares.map((spare) => spare.key));
  let added = 0;
  const problems = [];
  lines.forEach((line) => {
    const target = parseTarget(line);
    if (!target) { problems.push(`${line} (not a valid ip:port)`); return; }
    if (store.health[target.key] && store.health[target.key].banned) { problems.push(`${target.key} (banned)`); return; }
    if (known.has(target.key)) { problems.push(`${target.key} (already in the pool)`); return; }
    known.add(target.key);
    store.spares.push({ key: target.key, addedAt: new Date().toISOString(), note: '' });
    added += 1;
  });
  if (added > 0) await saveNow();
  ui.poolText.value = problems.join('\n');
  say(`${added ? `Added ${plural(added, 'proxy')} to the pool. ` : ''}${problems.length ? `${plural(problems.length, 'line')} skipped, left in the box above.` : ''}`.trim(), added === 0);
  render();
}

// ---------- data checks ----------

function checkDefinitions() {
  const f = data.found;
  const asItems = (refs) => refs.map((ref) => ({ email: ref.record.email || '', proxy: `${ref.record.proxy || ''}:${ref.record.proxy_port || ''}`, list: ref.list.name || '' }));
  const banned = data.rows.filter((row) => row.health.banned).flatMap((row) => row.refs.map((ref) => ({ email: ref.record.email || '', proxy: row.key, list: ref.list.name || '' })));
  const overused = data.rows.filter((row) => row.overused).map((row) => ({ email: plural(row.emails, 'email'), proxy: row.key, list: plural(row.listCounts.size, 'list') }));
  return [
    { id: 'noProxy', title: 'Emails without a proxy', hint: 'The proxy field is empty.', items: asItems(f.noProxy) },
    { id: 'invalid', title: 'Invalid proxy address', hint: 'Not a valid IPv4 address or host name.', items: asItems(f.invalid) },
    { id: 'noPort', title: 'Missing proxy port', hint: 'The port field is empty.', items: asItems(f.noPort) },
    { id: 'badPort', title: 'Invalid proxy port', hint: 'The port must be 0000 or a number from 1 to 65535.', items: asItems(f.badPort) },
    { id: 'format', title: 'Proxy written in different ways', hint: 'Leading zeros, spaces or capital letters make one proxy look like two. Fix formats rewrites them in the standard form.', items: asItems(f.format), fix: true },
    { id: 'banned', title: 'Banned proxies still in use', hint: 'Emails that use a proxy you banned. Use Replacement to move them.', items: banned },
    { id: 'overused', title: 'Overused proxies', hint: `More than ${store.settings.maxPerProxy} emails on one proxy.`, items: overused }
  ];
}

function renderChecks() {
  ui.checks.replaceChildren();
  checkDefinitions().forEach((check) => {
    const box = el('details', `px-check${check.items.length ? ' has-issues' : ''}`);
    const summary = el('summary');
    summary.append(el('span', 'px-check-title', check.title), el('span', `px-check-count${check.items.length ? ' is-alert' : ''}`, check.items.length ? check.items.length.toLocaleString() : 'OK'));
    box.append(summary, el('p', 'ra-hint', check.hint));
    if (check.items.length > 0) {
      const tools = el('div', 'px-detail-tools');
      const copy = el('button', 'button button-quiet', 'Copy the emails');
      copy.type = 'button';
      copy.addEventListener('click', () => {
        const emails = [...new Set(check.items.map((item) => item.email))].join('\n');
        copyText(emails, plural(check.items.length, 'line')).catch((error) => say(error.message, true));
      });
      tools.append(copy);
      if (check.fix) {
        const fix = el('button', 'button button-primary', 'Fix formats');
        fix.type = 'button';
        fix.addEventListener('click', () => { fixFormats().catch((error) => say(error.message, true)); });
        tools.append(fix);
      }
      box.append(tools);
      const table = el('table', 'ra-table px-table');
      const head = el('thead');
      const headRow = el('tr');
      ['Email', 'Proxy', 'List'].forEach((label) => headRow.append(el('th', '', label)));
      head.append(headRow);
      const body = el('tbody');
      check.items.slice(0, SHOW_ROWS).forEach((item) => {
        const row = el('tr');
        [item.email, item.proxy, item.list].forEach((text) => row.append(el('td', '', text)));
        body.append(row);
      });
      table.append(head, body);
      const wrap = el('div', 'ra-table-wrap px-table-wrap');
      wrap.append(table);
      box.append(wrap);
      if (check.items.length > SHOW_ROWS) box.append(el('p', 'ra-hint', `Showing the first ${SHOW_ROWS} of ${check.items.length.toLocaleString()}.`));
    }
    ui.checks.append(box);
  });
}

async function fixFormats() {
  const targets = [];
  data.found.format.forEach(({ record }) => {
    const parsed = parseProxy(record.proxy, record.proxy_port);
    if (!parsed.empty && parsed.ok) targets.push({ record, parsed });
  });
  // Only records whose text really differs from the standard form are rewritten (the others just share a proxy
  // with a record that is written differently).
  const unique = [...new Map(targets.map((item) => [item.record, item])).values()].filter(({ record, parsed }) => (
    String(record.proxy || '') !== parsed.normHost || String(record.proxy_port || '') !== parsed.normPort));
  if (unique.length === 0) { say('Nothing can be fixed automatically: only proxies with a valid address and port are rewritten.'); return; }
  const ok = await ctx.confirm({
    title: 'Fix proxy formats?',
    message: `${plural(unique.length, 'email')} will get the proxy written in the standard form (no spaces, no leading zeros, lower case). Each change is saved in the email's history.`,
    confirmLabel: 'Fix formats',
    kind: 'question'
  });
  if (!ok) return;
  const when = stamp();
  unique.forEach(({ record, parsed }) => writeProxy(record, parsed.normHost, parsed.normPort, when));
  say(`Rewrote the proxy of ${plural(unique.length, 'email')}.`);
  ctx.dataChanged();
  render();
}

// ---------- page ----------

function render() {
  if (!mounted || !store) return;
  data = collect();
  renderTagFilter();
  renderCards();
  renderTabs();
  if (view.tab === 'proxies') renderTable();
  if (view.tab === 'replace') renderPlan();
  if (view.tab === 'pool') renderPool();
  if (view.tab === 'checks') renderChecks();
}

function loadPage() {
  const file = fileURLToPath(new URL('proxies.html', document.baseURI));
  const doc = new DOMParser().parseFromString(fs.readFileSync(file, 'utf8'), 'text/html');
  const page = doc.getElementById('proxyPage');
  if (!page) throw new Error('proxies.html has no #proxyPage element.');
  ctx.container.replaceChildren(document.importNode(page, true));
}

function bind() {
  ui.page = byId('proxyPage');
  const ids = {
    cards: 'pxCards', message: 'pxMessage', table: 'pxTable', tableHint: 'pxTableHint', search: 'pxSearch', status: 'pxStatus', tag: 'pxTag',
    overused: 'pxOverused', more: 'pxMore', copyGood: 'pxCopyGood', copyMedium: 'pxCopyMedium', copyBad: 'pxCopyBad', suggestFromTable: 'pxSuggestFromTable', suggest: 'pxSuggest',
    cancelPlan: 'pxCancelPlan', apply: 'pxApply', planIntro: 'pxPlanIntro', planWarn: 'pxPlanWarn', planWrap: 'pxPlanWrap', planTable: 'pxPlanTable',
    spareList: 'pxSpareList', batches: 'pxBatches', poolText: 'pxPoolText', poolAdd: 'pxPoolAdd', poolTable: 'pxPoolTable', copyPool: 'pxCopyPool',
    clearPool: 'pxClearPool', max: 'pxMax', failAfter: 'pxFailAfter', autoPlan: 'pxAutoPlan', checks: 'pxChecks'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = byId(id); });
  ui.tabs = [...ui.page.querySelectorAll('.px-tab')];
  ui.panels = [...ui.page.querySelectorAll('[data-tab-panel]')];

  ui.tabs.forEach((button) => button.addEventListener('click', () => setTab(button.dataset.tab)));
  let searchTimer = null;
  ui.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { view.search = ui.search.value; view.limit = 200; if (data) renderTable(); }, 150);
  });
  ui.status.addEventListener('click', (event) => {
    const chip = event.target.closest('.px-chip');
    if (!chip) return;
    view.status = chip.dataset.status;
    view.limit = 200;
    renderTable();
  });
  ui.tag.addEventListener('change', () => { view.tag = ui.tag.value; view.limit = 200; renderTable(); });
  ui.overused.addEventListener('change', () => { view.overusedOnly = ui.overused.checked; view.limit = 200; renderTable(); });
  ui.more.addEventListener('click', () => { view.limit += 200; renderTable(); });
  ui.copyGood.addEventListener('click', () => copyGroup('good', 'good'));
  ui.copyMedium.addEventListener('click', () => copyGroup('warn', 'medium'));
  ui.copyBad.addEventListener('click', () => copyGroup('bad', 'bad'));
  ui.suggestFromTable.addEventListener('click', () => suggest(false));
  ui.suggest.addEventListener('click', () => suggest(false));
  ui.cancelPlan.addEventListener('click', () => { plan = null; say(''); render(); });
  ui.apply.addEventListener('click', () => { applyPlan().catch((error) => say(error.message, true)); });
  ui.poolAdd.addEventListener('click', () => { addToPool().catch((error) => say(error.message, true)); });
  ui.copyPool.addEventListener('click', () => {
    if (store.spares.length === 0) { say('The pool is empty.'); return; }
    copyText([...new Set(store.spares.map((spare) => hostOf(spare.key)))].join('\n'), 'the spare IPs').catch((error) => say(error.message, true));
  });
  ui.clearPool.addEventListener('click', async () => {
    if (store.spares.length === 0) return;
    const ok = await ctx.confirm({ title: 'Clear the spare pool?', message: `${plural(store.spares.length, 'spare proxy')} will be removed from the pool. Emails that already use them are not changed.`, confirmLabel: 'Clear pool', kind: 'danger', danger: true });
    if (!ok) return;
    store.spares = [];
    await saveNow();
    render();
  });
  const setting = (input, key, min, max) => input.addEventListener('change', () => {
    const value = Math.floor(Number(input.value));
    store.settings[key] = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : store.settings[key];
    scheduleSave();
    render();
  });
  setting(ui.max, 'maxPerProxy', 1, 1000);
  setting(ui.failAfter, 'failingAfter', 1, 20);
  ui.autoPlan.addEventListener('change', () => { store.settings.autoPlan = ui.autoPlan.checked; scheduleSave(); });
}

function init(options) {
  ctx = { ...ctx, ...options };
  ensureLoaded();
}

// Called every time the Proxies section is opened (and whenever the app redraws while it is open).
async function show() {
  await ensureLoaded();
  if (!mounted) {
    try {
      loadPage();
      bind();
      mounted = true;
    } catch (error) {
      ctx.container.textContent = `The Proxies page could not be loaded: ${error.message}`;
      return;
    }
  }
  if (loadFailed) say(`The proxy data could not be read, so nothing will be saved: ${loadFailed}`, true);
  render();
}

module.exports = { init, show, recordCheck, parseProxy };
