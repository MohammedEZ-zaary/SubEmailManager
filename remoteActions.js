// Remote Actions page (markup: remoteAction.html, styles: remote.css).
// For now there is one action, Newsletter subscription:
//   POST /sub-newsletters            start a job for the emails of the chosen sub lists
//   GET  /status-newsletters/{id}    polled every 5 seconds while the job is active
//   POST /cancel-newsletters/{id}    stops queued tasks; running tasks finish
//   GET  /newsletter-results[/{id}]  saved run history
// The requests are made by the main process (remoteServer.js) with the worker's saved login.

const fs = require('fs');
const { fileURLToPath } = require('url');
const { ipcRenderer } = require('electron');
const remoteSetupAction = require('./remoteSetupAction');
const actionLog = require('./remoteActionLog');
const remoteQueue = require('./remoteQueue');
const afterActions = require('./afterActions');

const POLL_MS = 5000;
const MAX_RESULT_ROWS = 300;
const STORAGE_KEY = 'remoteActiveJob';
const NOTIFY_KEY = 'remoteNotify';
const BUILTIN_ID = 'newsletters'; // the built-in action; custom actions come from remoteActionsData.json
const TERMINAL = new Set(['completed', 'cancelled', 'failed', 'interrupted']);

let ctx = {
  container: null,
  getLists: () => [],
  setStatus: () => {},
  confirm: (options) => Promise.resolve(window.confirm(options.message))
};
let mounted = false;
let servers = [];
let selectedListIds = new Set();
let job = null; // { workertag, jobId, snapshot, live, lastError }
let pollTimer = null;
let pollToken = 0;
let historyToken = 0;
let startBusy = false;
let cancelBusy = false;
let actions = [];                    // custom actions the user added: { id, number, name }
let selectedActionId = BUILTIN_ID;
const ui = {};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const sameTag = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString();
}

function setMessage(node, text, isError) {
  node.textContent = text || '';
  node.classList.toggle('is-error', Boolean(isError));
}

// ---------- page loading ----------

function loadPage() {
  const file = fileURLToPath(new URL('remoteAction.html', document.baseURI));
  const doc = new DOMParser().parseFromString(fs.readFileSync(file, 'utf8'), 'text/html');
  const page = doc.getElementById('remoteActionsPage');
  if (!page) throw new Error('remoteAction.html has no #remoteActionsPage element.');
  ctx.container.replaceChildren(document.importNode(page, true));
}

function bind() {
  const ids = {
    worker: 'raWorker', workerHint: 'raWorkerHint', perEmail: 'raPerEmail', concurrency: 'raConcurrency', groupSize: 'raGroupSize',
    lists: 'raLists', listSummary: 'raListSummary', warning: 'raWarning', startBtn: 'raStartBtn',
    cancelBtn: 'raCancelBtn', formMessage: 'raFormMessage', jobPanel: 'raJobPanel', jobMeta: 'raJobMeta',
    jobStatus: 'raJobStatus', progressBar: 'raProgressBar', progressText: 'raProgressText',
    jobMessage: 'raJobMessage', emailTable: 'raEmailTable', resultTable: 'raResultTable',
    historyBtn: 'raHistoryBtn', historyMessage: 'raHistoryMessage', history: 'raHistory',
    addToQueueBtn: 'raAddToQueueBtn', notifyToggle: 'raNotifyToggle', notifyTest: 'raNotifyTestBtn', addActionBtn: 'raAddActionBtn',
    actionCards: 'raActionCards', addForm: 'raAddActionForm', addNumber: 'raNewActionNumber', addName: 'raNewActionName',
    addSave: 'raAddActionSave', addCancel: 'raAddActionCancel', addMessage: 'raAddActionMessage',
    formTitle: 'raFormTitle', formHint: 'raFormHint', actionLog: 'raLog', after: 'raSetupAfter', afterHint: 'raSetupAfterHint', workerTabs: 'raWorkerTabs', live: 'raLive',
    layout: 'raLayout', logToggle: 'raLogToggle', logBody: 'raLogBody', logCount: 'raLogCount'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = document.getElementById(id); });

  ui.worker.addEventListener('change', () => {
    remoteSetupAction.setView(ui.worker.value);
    renderWorkerHint();
    renderWarning();
    loadHistory();
    remoteQueue.refresh();
    renderWorkerTabs();
  });
  ui.lists.addEventListener('change', (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== 'checkbox') return;
    if (box.checked) selectedListIds.add(box.value);
    else selectedListIds.delete(box.value);
    renderWarning();
  });
  ui.groupSize.addEventListener('input', renderWarning);
  // The tabs also follow jobs that change on their own (a step finishing, a queue pausing).
  setInterval(() => { if (ui.workerTabs && ui.workerTabs.offsetParent !== null) { renderWorkerTabs(); fitLayout(); } }, 2000);
  ui.logToggle.addEventListener('click', toggleActionLog);
  trackScrollArea();
  window.addEventListener('resize', fitLayout);
  ui.startBtn.addEventListener('click', onStart);
  ui.addToQueueBtn.addEventListener('click', () => {
    const definition = selectedDefinition();
    const result = remoteQueue.addAction(definition, Number(document.getElementById('raSetupLoops').value), ui.worker.value);
    setMessage(ui.formMessage, result.message, !result.ok);
  });
  Object.entries(afterActions.STEPS).forEach(([id, step]) => {
    const option = el('option', '', step.label);
    option.value = id;
    ui.after.append(option);
  });
  ui.after.addEventListener('change', saveAfterStep);
  ui.cancelBtn.addEventListener('click', cancelJob);
  ui.historyBtn.addEventListener('click', loadHistory);

  try { ui.notifyToggle.checked = localStorage.getItem(NOTIFY_KEY) !== '0'; } catch (error) { /* keep the default */ }
  ui.notifyToggle.addEventListener('change', () => {
    try { localStorage.setItem(NOTIFY_KEY, ui.notifyToggle.checked ? '1' : '0'); } catch (error) { /* ignore */ }
  });
  ui.notifyTest.addEventListener('click', () => {
    notifyDesktop('Email Sub Manager', 'Notifications work. You will see one like this when an action finishes.', true);
  });
  ui.addActionBtn.addEventListener('click', () => {
    ui.addForm.hidden = !ui.addForm.hidden;
    setMessage(ui.addMessage, '');
    if (!ui.addForm.hidden) ui.addNumber.focus();
  });
  ui.addCancel.addEventListener('click', () => { ui.addForm.hidden = true; });
  ui.addSave.addEventListener('click', saveNewAction);
}

// ---------- desktop notification ----------

// Windows shows it even while the app is in the background (the main process also flashes the taskbar button).
function notifyDesktop(title, body, force) {
  if (!force && ui.notifyToggle && !ui.notifyToggle.checked) return;
  ipcRenderer.invoke('app:notify', { title, body }).catch(() => {});
}

// ---------- actions (cards, add, remove) ----------

const selectedDefinition = () => actions.find((action) => action.id === selectedActionId) || null;

async function loadStore() {
  const reply = await ipcRenderer.invoke('remote:actions-get');
  if (reply.ok) {
    actions = (reply.actions || []).filter((item) => item && item.id && Number.isSafeInteger(Number(item.number)) && item.name);
    actionLog.setEntries(reply.log);
    remoteQueue.setTemplates(reply.templates);
  }
  if (selectedActionId !== BUILTIN_ID && !selectedDefinition()) selectedActionId = BUILTIN_ID;
  renderActionCards();
  applyKind();
  renderActionLog();
}

function renderActionCards() {
  ui.actionCards.replaceChildren();
  const cards = [
    { id: BUILTIN_ID, name: 'Newsletter subscription', text: 'Subscribe the emails of your sub lists to newsletters on a worker.', builtin: true },
    ...actions.map((action) => ({ id: action.id, name: action.name, text: `Action number ${action.number}. Runs on a worker, then checks the result files.` }))
  ];
  cards.forEach((card) => {
    const box = el('div', `ra-action-card${card.id === selectedActionId ? ' is-selected' : ''}`);
    box.setAttribute('role', 'tab');
    box.setAttribute('aria-selected', String(card.id === selectedActionId));
    const pick = el('button', 'ra-action-pick');
    pick.type = 'button';
    pick.append(el('strong', '', card.name), el('span', '', card.text));
    pick.addEventListener('click', () => selectAction(card.id));
    box.append(pick);
    if (!card.builtin) {
      const remove = el('button', 'ra-action-remove', '×');
      remove.type = 'button';
      remove.title = 'Remove this action';
      remove.setAttribute('aria-label', `Remove ${card.name}`);
      remove.addEventListener('click', () => removeAction(card.id));
      box.append(remove);
    }
    box.dataset.actionId = card.id;
    ui.actionCards.append(box);
  });
  markRunningCards();
  remoteQueue.refresh();
}

// A small "running" tag on the card whose action is running now (the job panels only show the selected action).
function markRunningCards() {
  if (!ui.actionCards) return;
  const runningNumber = remoteSetupAction.runningActionNumber();
  ui.actionCards.querySelectorAll('.ra-action-card').forEach((box) => {
    const id = box.dataset.actionId;
    const definition = actions.find((action) => action.id === id);
    const live = id === BUILTIN_ID
      ? isLive()
      : Boolean(definition && runningNumber !== null && Number(definition.number) === runningNumber);
    const badge = box.querySelector('.ra-card-live');
    if (live && !badge) {
      const pick = box.querySelector('.ra-action-pick');
      if (pick) pick.append(el('span', 'ra-pill ra-pill-running ra-card-live', 'running'));
    } else if (!live && badge) {
      badge.remove();
    }
  });
}

// The page shows only the panels of the kind of action that is selected (data-only="newsletters" | "setup").
function setPageKind(kind) {
  const page = ctx.container.querySelector('#remoteActionsPage');
  if (page) page.dataset.kind = kind;
}

function selectAction(id) {
  selectedActionId = id;
  renderActionCards();
  applyKind();
  setMessage(ui.formMessage, '');
}

// Shows the fields of the selected action and hides the others.
function applyKind() {
  const definition = selectedDefinition();
  const kind = definition ? 'setup' : 'newsletters';
  setPageKind(kind);
  ctx.container.querySelectorAll('[data-for]').forEach((node) => { node.hidden = node.dataset.for !== kind; });
  ui.formTitle.textContent = definition ? definition.name : 'Newsletter subscription';
  ui.formHint.textContent = definition
    ? `Sends the selected sub lists to the worker's mail file, runs action ${definition.number}, then checks BadProxy, NotOk and OK against those sub lists.`
    : 'Choose the worker, the sub lists and how many newsletters each email subscribes to.';
  ui.startBtn.textContent = definition ? 'Start action' : 'Start subscription job';
  remoteSetupAction.applyDefinition(definition);
  renderAfterStep(definition);
  refreshStart();
}

// ---------- "after the action" step of the selected custom action ----------

function renderAfterStep(definition) {
  if (!ui.after) return;
  ui.after.value = definition && afterActions.STEPS[definition.after] ? definition.after : '';
  const step = afterActions.STEPS[ui.after.value];
  ui.afterHint.textContent = step ? step.hint : 'Optional. Choose an extra step to run once this action has finished and its global check is done.';
}

async function saveAfterStep() {
  const definition = selectedDefinition();
  if (!definition) return;
  const value = ui.after.value;
  const reply = await ipcRenderer.invoke('remote:actions-save', {
    actions: actions.map((action) => (action.id === definition.id ? { ...action, after: value } : action))
  });
  if (!reply.ok) {
    setMessage(ui.formMessage, reply.error || 'Could not save the choice.', true);
    renderAfterStep(definition);
    return;
  }
  actions = reply.actions;
  const updated = selectedDefinition();
  remoteSetupAction.applyDefinition(updated);
  renderAfterStep(updated);
  const step = afterActions.STEPS[value];
  setMessage(ui.formMessage, step ? `After "${definition.name}" finishes, the worker will run: ${step.label}.` : `Nothing runs after "${definition.name}" now.`);
}

async function saveNewAction() {
  try {
    const number = Number(ui.addNumber.value);
    const name = ui.addName.value.trim();
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('The action number must be a whole number of 1 or more.');
    if (!name) throw new Error('Enter the action name.');
    if (actions.some((action) => action.number === number)) throw new Error(`Action number ${number} is already in the list.`);
    const reply = await ipcRenderer.invoke('remote:actions-save', { actions: [...actions, { id: '', number, name }] });
    if (!reply.ok) throw new Error(reply.error || 'Could not save the action.');
    actions = reply.actions;
    ui.addNumber.value = '';
    ui.addName.value = '';
    ui.addForm.hidden = true;
    setMessage(ui.addMessage, '');
    const added = actions.find((action) => action.number === number);
    selectAction(added ? added.id : BUILTIN_ID);
    setMessage(ui.formMessage, `Added the action "${name}".`);
  } catch (error) {
    setMessage(ui.addMessage, error.message, true);
  }
}

async function removeAction(id) {
  const action = actions.find((item) => item.id === id);
  if (!action) return;
  const confirmed = await ctx.confirm({
    title: `Remove "${action.name}"?`,
    message: 'The action is removed from the list. Its entries in the action log are kept.',
    confirmLabel: 'Remove',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  const reply = await ipcRenderer.invoke('remote:actions-save', { actions: actions.filter((item) => item.id !== id) });
  if (!reply.ok) {
    setMessage(ui.formMessage, reply.error || 'Could not remove the action.', true);
    return;
  }
  actions = reply.actions;
  if (selectedActionId === id) selectedActionId = BUILTIN_ID;
  renderActionCards();
  applyKind();
}

// ---------- action log ----------

function renderActionLog() {
  actionLog.render(ui.actionLog, { onOpen: openLogEntry, onDelete: deleteLogEntry });
  const count = ui.actionLog.querySelectorAll('tbody tr').length;
  ui.logCount.textContent = count ? `(${count} saved)` : '';
}

// The action log stays closed until the user asks for it.
function toggleActionLog() {
  const open = ui.logBody.hidden;
  ui.logBody.hidden = !open;
  ui.logToggle.textContent = open ? 'Hide action log' : 'Show action log';
  ui.logToggle.setAttribute('aria-expanded', String(open));
  if (open) ui.logBody.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Marks the scroll area under the mouse (.ra-scroll-active), so the user sees which area the wheel will scroll.
// It is the innermost area that really has something to scroll: a long list inside a column wins over the column.
const SCROLL_AREAS = '.ra-col-setup, .ra-col-body, .ra-lists, .ra-console, .ra-raw, .ra-table-wrap';

function trackScrollArea() {
  const page = document.getElementById('remoteActionsPage');
  if (!page) return;
  let active = null;
  let pending = null;
  const mark = (area) => {
    if (area === active) return;
    if (active) active.classList.remove('ra-scroll-active');
    active = area;
    if (active) active.classList.add('ra-scroll-active');
  };
  const find = (target) => {
    for (let node = target instanceof Element ? target : null; node && node !== page.parentElement; node = node.parentElement) {
      if (node.matches(SCROLL_AREAS) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) return node;
    }
    return null;
  };
  page.addEventListener('mousemove', (event) => {
    pending = event.target;
    if (pending === null || page.dataset.scrollFrame) return;
    page.dataset.scrollFrame = '1';
    requestAnimationFrame(() => {
      delete page.dataset.scrollFrame;
      mark(find(pending));
    });
  });
  page.addEventListener('mouseleave', () => mark(null));
  // A scroll area can start or stop scrolling while the mouse rests on it (content grows), so look again then.
  page.addEventListener('wheel', (event) => mark(find(event.target)), { passive: true });
}

// Wide windows: the two columns get the height left on the screen and scroll on their own, so scrolling one
// does not move the page or the other column. Narrow windows keep the normal single column.
function fitLayout() {
  if (!ui.layout || ui.layout.offsetParent === null) return;
  if (window.innerWidth <= 1100) { ui.layout.style.removeProperty('--ra-h'); return; }
  let top = ui.layout.getBoundingClientRect().top;
  for (let parent = ui.layout.parentElement; parent; parent = parent.parentElement) top += parent.scrollTop;
  const height = Math.max(420, window.innerHeight - top - 76); // 76 = the action log bar under the columns
  ui.layout.style.setProperty('--ra-h', `${Math.round(height)}px`);
}

function openLogEntry(entry) {
  if (entry.kind === 'setup') {
    // Show the custom action page: the action's own card when it is still in the list.
    const match = actions.find((action) => Number(action.number) === Number(entry.actionNumber));
    if (match && match.id !== selectedActionId) selectAction(match.id);
    else if (!selectedDefinition()) setPageKind('setup');
    remoteSetupAction.showCheck(entry);
    return;
  }
  if (selectedDefinition()) selectAction(BUILTIN_ID);
  if (!servers.some((server) => server.workertag === entry.workertag)) {
    ctx.setStatus(`The worker "${entry.workertag}" is not saved any more, so its job cannot be opened.`, true);
    return;
  }
  viewSavedJob(entry.workertag, entry.jobId);
}

async function deleteLogEntry(entry) {
  const confirmed = await ctx.confirm({
    title: 'Delete this log entry?',
    message: 'Only the entry in this app is deleted. Nothing changes on the worker.',
    confirmLabel: 'Delete',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  await actionLog.remove(entry.id);
  renderActionLog();
}

// ---------- workers ----------

async function loadServers() {
  const previous = ui.worker.value;
  const reply = await ipcRenderer.invoke('remote:get-config');
  servers = reply.ok ? reply.servers : [];
  ui.worker.replaceChildren();
  if (servers.length === 0) {
    const option = el('option', '', 'No workers saved');
    option.value = '';
    ui.worker.append(option);
  } else {
    servers.forEach((server) => {
      const option = el('option', '', server.workertag);
      option.value = server.workertag;
      ui.worker.append(option);
    });
    if (servers.some((server) => server.workertag === previous)) ui.worker.value = previous;
  }
  ui.worker.disabled = servers.length === 0;
  remoteSetupAction.setView(ui.worker.value);
  renderWorkerHint(reply.ok ? '' : reply.error);
  renderWorkerTabs();
}

// ---------- worker tabs ----------
// One tab per worker, with a color of its own (the panels of the right column use it) and its state: idle,
// queued, running, or "Decision needed" when its queue is paused. Clicking a tab shows that worker.

function workerColor(tag) {
  let hash = 0;
  String(tag).split('').forEach((char) => { hash = (hash * 31 + char.charCodeAt(0)) % 360; });
  return `hsl(${hash} 62% 48%)`;
}

let tabsSignature = '';

function renderWorkerTabs() {
  if (!ui.workerTabs) return;
  const current = ui.worker.value;
  if (ui.live) ui.live.style.setProperty('--worker-color', workerColor(current));
  const tabs = servers.map((server) => ({ tag: server.workertag, info: remoteQueue.tabInfo(server.workertag) }));
  const signature = JSON.stringify([current, tabs.map((tab) => [tab.tag, tab.info.text, tab.info.kind])]);
  if (signature === tabsSignature) return;
  tabsSignature = signature;
  ui.workerTabs.replaceChildren();
  if (tabs.length === 0) {
    ui.workerTabs.append(el('p', 'ra-hint', 'No workers saved. Add one in Settings > Remote Server Settings.'));
    return;
  }
  tabs.forEach(({ tag, info }) => {
    const button = el('button', `ra-wtab${info.kind === 'running' ? ' is-running' : ''}${info.kind === 'waiting' ? ' needs-decision' : ''}`);
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(tag === current));
    button.style.setProperty('--wcolor', workerColor(tag));
    button.title = `Show ${tag}: its queue, job and global check`;
    button.append(el('span', 'ra-wdot'), el('span', '', tag), el('span', 'ra-wstate', info.text));
    button.addEventListener('click', () => {
      if (ui.worker.value === tag) return;
      ui.worker.value = tag;
      ui.worker.dispatchEvent(new Event('change'));
    });
    ui.workerTabs.append(button);
  });
}

function renderWorkerHint(errorText) {
  ui.workerHint.replaceChildren();
  if (errorText) {
    ui.workerHint.textContent = errorText;
    return;
  }
  if (servers.length === 0) {
    ui.workerHint.append('Add a worker first. ');
    const link = el('button', 'ra-link', 'Open Settings');
    link.type = 'button';
    link.addEventListener('click', () => {
      const nav = document.querySelector('[data-app-section="settings"]');
      if (nav) nav.click();
    });
    ui.workerHint.append(link);
    return;
  }
  const server = servers.find((item) => item.workertag === ui.worker.value);
  ui.workerHint.textContent = server ? server.url : '';
}

// ---------- sub lists ----------

// Draws the sub list rows grouped by tag (lists with the same tag together, "no tag" last). Each group has a
// header with the tag, its number of lists and emails, and a button to tick or clear the whole group.
// makeRow(list) returns the <label> row of one list (its checkbox is the row's <input>).
function appendListsByTag(box, lists, makeRow) {
  const groups = new Map();
  lists.forEach((list) => {
    const name = String(list.tag || '').trim();
    const key = name.toLowerCase();
    if (!groups.has(key)) groups.set(key, { tag: name, lists: [] });
    groups.get(key).lists.push(list);
  });
  const ordered = [...groups.values()].sort((a, b) => {
    if (!a.tag) return 1;
    if (!b.tag) return -1;
    return a.tag.localeCompare(b.tag, undefined, { numeric: true, sensitivity: 'base' });
  });
  ordered.forEach((group) => {
    const emailCount = group.lists.reduce((sum, list) => sum + list.emails.length, 0);
    const head = el('div', 'ra-group-head');
    const pill = el('span', 'ra-tag', group.tag || 'no tag');
    if (!group.tag) pill.classList.add('is-empty');
    const info = el('span', 'ra-group-info', `${group.lists.length} list${group.lists.length === 1 ? '' : 's'} · ${emailCount} email${emailCount === 1 ? '' : 's'}`);
    const toggle = el('button', 'ra-link ra-group-toggle');
    toggle.type = 'button';
    head.append(pill, info, toggle);
    box.append(head);

    const rows = group.lists.map(makeRow);
    const boxes = rows.map((row) => row.querySelector('input'));
    const usable = () => boxes.filter((input) => !input.disabled);
    const sync = () => {
      const all = usable().length > 0 && usable().every((input) => input.checked);
      toggle.textContent = all ? 'Clear' : 'Select all';
      toggle.disabled = usable().length === 0;
    };
    boxes.forEach((input) => input.addEventListener('change', sync));
    toggle.addEventListener('click', () => {
      const target = !(usable().length > 0 && usable().every((input) => input.checked));
      usable().forEach((input) => {
        if (input.checked === target) return;
        input.checked = target;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      sync();
    });
    sync();
    rows.forEach((row) => box.append(row));
  });
}

function renderLists() {
  const lists = ctx.getLists();
  selectedListIds = new Set([...selectedListIds].filter((id) => lists.some((list) => list.id === id)));
  ui.lists.replaceChildren();
  if (lists.length === 0) {
    ui.lists.append(el('p', 'ra-empty', 'No sub lists yet. Create one in the Main section.'));
    return;
  }
  appendListsByTag(ui.lists, lists, (list) => {
    const row = el('label', 'ra-list-row');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = list.id;
    box.checked = selectedListIds.has(list.id);
    const name = el('span', 'ra-list-name', list.name || 'Untitled list');
    const count = el('span', 'ra-list-count', `${list.emails.length} email${list.emails.length === 1 ? '' : 's'}`);
    row.append(box, name, count);
    return row;
  });
}

function selectedLists() {
  return ctx.getLists().filter((list) => selectedListIds.has(list.id));
}

// One record per unique email (case-insensitive), in list order.
function collectRecords(lists) {
  const seen = new Set();
  const records = [];
  lists.forEach((list) => list.emails.forEach((record) => {
    const email = String(record && record.email || '').trim();
    const key = email.toLowerCase();
    if (!email || /[\r\n]/.test(email) || seen.has(key)) return;
    seen.add(key);
    records.push(record);
  }));
  return records;
}

const collectEmails = (lists) => collectRecords(lists).map((record) => String(record.email).trim());

// Asks before starting when a selected sub list has a different tag than the worker. True = go on.
async function confirmMismatch(lists, workertag) {
  const wrong = tagMismatches(lists, workertag);
  if (wrong.length === 0) return true;
  return ctx.confirm({
    title: 'Different tag',
    message: `${wrong.map((list) => mismatchText(list, workertag)).join(' ')} Start anyway?`,
    confirmLabel: 'Start anyway',
    kind: 'danger'
  });
}

function tagMismatches(lists, workertag) {
  return lists.filter((list) => !sameTag(list.tag, workertag));
}

function mismatchText(list, workertag) {
  const own = String(list.tag || '').trim();
  return own
    ? `Sub list "${list.name}" has the tag "${own}", but you chose the worker tag "${workertag}".`
    : `Sub list "${list.name}" has no tag, but you chose the worker tag "${workertag}".`;
}

function renderWarning() {
  const lists = selectedLists();
  const emails = collectEmails(lists);
  ui.listSummary.textContent = lists.length === 0
    ? 'Tick the sub lists to send.'
    : `${lists.length} sub list${lists.length === 1 ? '' : 's'} selected, ${emails.length} unique email${emails.length === 1 ? '' : 's'}.`;
  const groupSize = Number(ui.groupSize.value);
  if (lists.length > 0 && Number.isSafeInteger(groupSize) && groupSize >= 1 && emails.length > 0) {
    const groups = Math.ceil(emails.length / groupSize);
    ui.listSummary.textContent += ` ${groups} newsletter group${groups === 1 ? '' : 's'} of up to ${groupSize} email${groupSize === 1 ? '' : 's'}.`;
  }

  const workertag = ui.worker.value;
  const wrong = workertag ? tagMismatches(lists, workertag) : [];
  ui.warning.replaceChildren();
  ui.warning.hidden = wrong.length === 0;
  if (wrong.length === 0) return;
  ui.warning.append(el('strong', '', 'Different tag'));
  const items = el('ul');
  wrong.forEach((list) => items.append(el('li', '', mismatchText(list, workertag))));
  ui.warning.append(items, el('p', '', 'Check that these emails are meant for this worker before you start.'));
}

// ---------- start / cancel ----------

function isLive() {
  return Boolean(job && job.live && !(job.snapshot && TERMINAL.has(job.snapshot.status)));
}

function readPositiveInteger(input, label) {
  const value = Number(input.value);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a whole number of 1 or more.`);
  return value;
}

// Optional field: empty means "not set" (the request then leaves it out).
function readOptionalPositiveInteger(input, label) {
  if (input.value.trim() === '') return null;
  return readPositiveInteger(input, label);
}

function refreshStart() {
  if (!ui.startBtn) return;
  ui.startBtn.disabled = startBusy
    || (selectedDefinition() ? (remoteSetupAction.isActive(ui.worker.value) || remoteQueue.isActive(ui.worker.value)) : isLive());
  markRunningCards();
  renderWorkerTabs();
}

async function onStart() {
  if (selectedDefinition()) await startSetup();
  else await startJob();
}

// Custom action: the form fields live in remoteSetupAction.js; the common choices are checked here.
async function startSetup() {
  const workertag = ui.worker.value;
  if (remoteSetupAction.isActive(workertag) || remoteQueue.isActive(workertag)) return;
  setMessage(ui.formMessage, '');
  try {
    if (!workertag) throw new Error('Choose a worker tag. Add one in Settings > Remote Server Settings if the list is empty.');
    const lists = selectedLists();
    if (lists.length === 0) throw new Error('Tick at least one sub list.');
    const records = collectRecords(lists);
    if (records.length === 0) throw new Error('The selected sub lists have no email addresses.');
    if (!(await confirmMismatch(lists, workertag))) return;
    await remoteSetupAction.start({ workertag, lists, records });
  } catch (error) {
    setMessage(ui.formMessage, error.message, true);
  }
}

async function startJob() {
  if (startBusy || isLive()) return;
  setMessage(ui.formMessage, '');
  const workertag = ui.worker.value;
  try {
    if (!workertag) throw new Error('Choose a worker tag. Add one in Settings > Remote Server Settings if the list is empty.');
    const lists = selectedLists();
    if (lists.length === 0) throw new Error('Tick at least one sub list.');
    const emails = collectEmails(lists);
    if (emails.length === 0) throw new Error('The selected sub lists have no email addresses.');
    const newslettersPerEmail = readPositiveInteger(ui.perEmail, 'Newsletters per email');
    const concurrency = readPositiveInteger(ui.concurrency, 'Concurrency');
    const emailsPerNewsletterGroup = readOptionalPositiveInteger(ui.groupSize, 'Emails per newsletter group');

    if (!(await confirmMismatch(lists, workertag))) return;

    startBusy = true;
    ui.startBtn.disabled = true;
    ui.startBtn.textContent = 'Starting…';
    const reply = await ipcRenderer.invoke('remote:start-newsletters', {
      workertag,
      emails: emails.map((email) => ({ email })),
      newslettersPerEmail,
      emailsPerNewsletterGroup,
      concurrency
    });
    if (reply.ok && reply.data && reply.data.jobId) {
      attachJob(workertag, reply.data.jobId, { status: reply.data.status || 'queued' }, {
        lists: lists.map((list) => ({ id: list.id, name: list.name, tag: list.tag })),
        emailCount: emails.length
      });
      setMessage(ui.formMessage, `Job started for ${emails.length} email${emails.length === 1 ? '' : 's'}.`);
    } else if (reply.status === 409 && reply.data && reply.data.jobId) {
      attachJob(workertag, reply.data.jobId, null);
      setMessage(ui.formMessage, 'This worker is already running a job. It is shown below.', true);
    } else {
      setMessage(ui.formMessage, reply.error || 'The server did not start the job.', true);
    }
  } catch (error) {
    setMessage(ui.formMessage, error.message, true);
  } finally {
    startBusy = false;
    ui.startBtn.textContent = 'Start subscription job';
    renderJob();
  }
}

async function cancelJob() {
  if (!isLive() || cancelBusy) return;
  const confirmed = await ctx.confirm({
    title: 'Cancel this job?',
    message: 'Tasks that have not started are stopped. Tasks that are already running finish first.',
    confirmLabel: 'Cancel job',
    cancelLabel: 'Keep running',
    kind: 'danger',
    danger: true
  });
  if (!confirmed || !isLive()) return;
  cancelBusy = true;
  renderJob();
  const reply = await ipcRenderer.invoke('remote:cancel', { workertag: job.workertag, jobId: job.jobId });
  cancelBusy = false;
  if (reply.ok) {
    if (job && job.snapshot) job.snapshot.status = (reply.data && reply.data.status) || 'cancelling';
    setMessage(ui.formMessage, 'Cancellation requested. Running tasks will finish first.');
  } else {
    setMessage(ui.formMessage, reply.error || 'Could not cancel the job.', true);
  }
  renderJob();
}

// ---------- tracking a job ----------

function storeJob() {
  try {
    if (job && job.live) localStorage.setItem(STORAGE_KEY, JSON.stringify({ workertag: job.workertag, jobId: job.jobId }));
    else localStorage.removeItem(STORAGE_KEY);
  } catch (error) { /* storage is only a convenience */ }
}

function attachJob(workertag, jobId, snapshot, meta) {
  job = { workertag, jobId, snapshot, live: true, lastError: '', meta: meta || null };
  storeJob();
  renderJob();
  startPolling();
}

function stopPolling() {
  pollToken += 1;
  clearTimeout(pollTimer);
  pollTimer = null;
}

function startPolling() {
  stopPolling();
  const token = pollToken;
  const tick = async () => {
    const current = job;
    if (token !== pollToken || !current) return;
    const reply = await ipcRenderer.invoke('remote:job-status', { workertag: current.workertag, jobId: current.jobId });
    if (token !== pollToken || current !== job) return;

    if (reply.ok && reply.data) {
      current.snapshot = reply.data;
      current.lastError = '';
      renderJob();
      if (TERMINAL.has(reply.data.status)) {
        finishJob(current);
        return;
      }
    } else if (reply.status === 404) {
      current.live = false;
      current.lastError = 'The server does not know this job any more.';
      storeJob();
      renderJob();
      return;
    } else {
      current.lastError = `${reply.error || 'No answer from the server.'} Trying again in ${POLL_MS / 1000} seconds.`;
      renderJob();
    }
    pollTimer = setTimeout(tick, POLL_MS);
  };
  tick();
}

function finishJob(finished) {
  finished.live = false;
  storeJob();
  renderJob();
  ctx.setStatus(`Newsletter job ${finished.snapshot.status} on ${finished.workertag}.`, finished.snapshot.status === 'failed');
  logNewsletterJob(finished);
  loadHistory();
}

// Saves the finished newsletter job in the action log and shows the desktop notification.
function logNewsletterJob(finished) {
  const snapshot = finished.snapshot || {};
  const records = Array.isArray(snapshot.emailRecords) ? snapshot.emailRecords : [];
  const countOf = (key, field) => (snapshot.result && Array.isArray(snapshot.result[key])
    ? snapshot.result[key].length
    : records.reduce((sum, record) => sum + (Number(record[field]) || 0), 0));
  const counts = {
    success: countOf('success', 'successCount'),
    failed: countOf('failed', 'failedCount'),
    cancelled: countOf('cancelled', 'cancelledCount')
  };
  const meta = finished.meta || {};
  const now = new Date().toISOString();
  actionLog.upsert({
    id: `newsletters-${finished.workertag}-${finished.jobId}`,
    kind: 'newsletters',
    actionName: 'Newsletter subscription',
    workertag: finished.workertag,
    jobId: finished.jobId,
    status: snapshot.status,
    startedAt: snapshot.createdAt || now,
    finishedAt: snapshot.updatedAt || now,
    lists: meta.lists || [],
    emailCount: meta.emailCount || records.length,
    counts
  }).then(renderActionLog).catch(() => {});
  notifyDesktop(`Newsletter job ${snapshot.status}`,
    `Worker ${finished.workertag} · Success ${counts.success} · Failed ${counts.failed} · Cancelled ${counts.cancelled}`);
}

function resumeStoredJob() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (error) { stored = null; }
  if (!stored || !stored.workertag || !stored.jobId) return;
  if (!servers.some((server) => server.workertag === stored.workertag)) {
    try { localStorage.removeItem(STORAGE_KEY); } catch (error) { /* ignore */ }
    return;
  }
  attachJob(stored.workertag, stored.jobId, null);
}

// ---------- job panel ----------

function pill(status) {
  const value = String(status || 'unknown');
  return el('span', `ra-pill ra-pill-${value}`, value.replace(/_/g, ' '));
}

function fillTable(table, headers, rows, emptyText) {
  table.replaceChildren();
  const head = el('thead');
  const headRow = el('tr');
  headers.forEach((text) => headRow.append(el('th', '', text)));
  head.append(headRow);
  const body = el('tbody');
  if (rows.length === 0) {
    const row = el('tr');
    const cell = el('td', 'ra-empty-cell', emptyText);
    cell.colSpan = headers.length;
    row.append(cell);
    body.append(row);
  }
  rows.forEach((cells) => {
    const row = el('tr');
    cells.forEach((value) => {
      const cell = el('td');
      if (value instanceof Node) cell.append(value);
      else cell.textContent = String(value === undefined || value === null ? '' : value);
      row.append(cell);
    });
    body.append(row);
  });
  table.append(head, body);
}

function renderJob() {
  refreshStart();
  ui.jobPanel.hidden = !job;
  const waiting = job && job.snapshot && ['queued', 'running'].includes(job.snapshot.status);
  ui.cancelBtn.hidden = !(isLive() && (waiting || !job.snapshot));
  ui.cancelBtn.disabled = cancelBusy;
  if (!job) return;

  const snapshot = job.snapshot || {};
  const completed = Number(snapshot.completed) || 0;
  const total = Number(snapshot.total) || 0;
  const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  ui.jobMeta.textContent = `Worker ${job.workertag} · Job ${job.jobId} · ${isLive() ? 'updates every 5 seconds' : 'saved snapshot'}`;
  ui.jobStatus.replaceChildren(pill(snapshot.status || 'queued'));
  ui.progressBar.style.width = `${percent}%`;

  let text = job.snapshot ? `${completed} of ${total} tasks done (${percent}%).` : 'Waiting for the first status from the server…';
  if (snapshot.result && typeof snapshot.result === 'object') {
    const count = (key) => (Array.isArray(snapshot.result[key]) ? snapshot.result[key].length : 0);
    text += ` Final: ${count('success')} success, ${count('failed')} failed, ${count('cancelled')} cancelled.`;
  }
  ui.progressText.textContent = text;
  setMessage(ui.jobMessage, job.lastError, true);

  const records = Array.isArray(snapshot.emailRecords) ? snapshot.emailRecords : [];
  fillTable(ui.emailTable, ['Email', 'Status', 'Done', 'Success', 'Failed', 'Cancelled'],
    records.map((record) => [
      record.email, pill(record.status), `${record.completed || 0}/${record.total || 0}`,
      record.successCount || 0, record.failedCount || 0, record.cancelledCount || 0
    ]), 'No email progress yet.');

  const results = Array.isArray(snapshot.results) ? snapshot.results : [];
  const latest = results.slice(-MAX_RESULT_ROWS).reverse();
  fillTable(ui.resultTable, ['Email', 'Status', 'Newsletter', 'Message'],
    latest.map((result) => [result.email, pill(result.status), result.nameofnewsletter, result.message]),
    'No results yet.');
  if (results.length > latest.length) {
    ui.progressText.textContent += ` Showing the latest ${latest.length} of ${results.length} results.`;
  }
}

// ---------- history ----------

async function loadHistory() {
  const workertag = ui.worker.value;
  const token = ++historyToken;
  ui.history.replaceChildren();
  if (!workertag) {
    setMessage(ui.historyMessage, '');
    return;
  }
  setMessage(ui.historyMessage, 'Loading…');
  const reply = await ipcRenderer.invoke('remote:history', { workertag });
  if (token !== historyToken) return;
  if (!reply.ok) {
    setMessage(ui.historyMessage, reply.error || 'Could not read the run history.', true);
    return;
  }
  const jobs = Array.isArray(reply.data && reply.data.jobs) ? reply.data.jobs : [];
  setMessage(ui.historyMessage, jobs.length === 0 ? 'No saved jobs on this worker yet.' : '');
  if (jobs.length === 0) return;

  const table = el('table', 'ra-table');
  fillTable(table, ['Started', 'Status', 'Progress', 'Emails', 'Job', ''],
    jobs.map((item) => {
      const view = el('button', 'button button-quiet', 'View');
      view.type = 'button';
      view.addEventListener('click', () => viewSavedJob(workertag, item.jobId));
      return [
        formatTime(item.createdAt), pill(item.status), `${item.completed || 0}/${item.total || 0}`,
        Array.isArray(item.emailRecords) ? item.emailRecords.length : '', String(item.jobId || '').slice(0, 8), view
      ];
    }), '');
  const wrap = el('div', 'ra-table-wrap ra-results');
  wrap.append(table);
  ui.history.append(wrap);
}

async function viewSavedJob(workertag, jobId) {
  if (isLive() && !(job.workertag === workertag && job.jobId === jobId)) {
    setMessage(ui.historyMessage, 'A job is running. Wait for it to finish or cancel it before opening another one.', true);
    return;
  }
  setMessage(ui.historyMessage, 'Loading…');
  const reply = await ipcRenderer.invoke('remote:history-job', { workertag, jobId });
  if (!reply.ok || !reply.data) {
    setMessage(ui.historyMessage, reply.error || 'Could not read the saved job.', true);
    return;
  }
  setMessage(ui.historyMessage, '');
  const snapshot = reply.data.job && typeof reply.data.job === 'object' ? reply.data.job : reply.data;
  stopPolling();
  job = { workertag, jobId, snapshot, live: false, lastError: '' };
  if (!TERMINAL.has(snapshot.status)) {
    // Still active on the server: follow it like a job started here.
    attachJob(workertag, jobId, snapshot);
  } else {
    storeJob();
    renderJob();
  }
  ui.jobPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- public ----------

function init(options) {
  ctx = { ...ctx, ...options };
  remoteSetupAction.init({
    onCheck: (entry) => { if (ctx.onGlobalCheck) ctx.onGlobalCheck(entry); },
    confirm: (dialog) => ctx.confirm(dialog),
    setStatus: (message, isError) => ctx.setStatus(message, isError),
    notify: (title, body, force) => notifyDesktop(title, body, force),
    setFormMessage: (text, isError) => setMessage(ui.formMessage, text, isError),
    refreshStart: () => refreshStart(),
    getListsByIds: (ids) => ctx.getLists().filter((list) => ids.includes(list.id)),
    logChanged: () => renderActionLog(),
    getActions: () => actions,
    queueActive: (tag) => remoteQueue.isActive(tag),
    log: actionLog
  });
  remoteQueue.init({
    dataChanged: () => { if (ctx.dataChanged) ctx.dataChanged(); },
    confirm: (dialog) => ctx.confirm(dialog),
    setStatus: (message, isError) => ctx.setStatus(message, isError),
    notify: (title, body, force) => notifyDesktop(title, body, force),
    getLists: () => ctx.getLists(),
    getActions: () => actions,
    getWorkerTag: () => (ui.worker ? ui.worker.value : ''),
    getWorkerTags: () => servers.map((server) => server.workertag),
    getSelectedLists: () => selectedLists(),
    collectRecords: (lists) => collectRecords(lists),
    getListsByIds: (ids) => ctx.getLists().filter((list) => ids.includes(list.id)),
    confirmMismatch: (lists, workertag) => confirmMismatch(lists, workertag),
    refreshStart: () => refreshStart(),
    showCheck: (entry, options) => remoteSetupAction.showCheck(entry, options),
    viewWorker: (tag) => {
      if (!servers.some((server) => server.workertag === tag)) return;
      ui.worker.value = tag;
      ui.worker.dispatchEvent(new Event('change'));
    },
    isViewing: (tag) => Boolean(ui.worker) && ui.worker.value === tag,
    logEntries: () => actionLog.all(),
    log: actionLog
  });
}

// Called every time the Remote Actions tab is opened.
async function show() {
  const firstTime = !mounted;
  if (firstTime) {
    try {
      loadPage();
      bind();
      remoteSetupAction.bind();
      remoteQueue.bind();
      mounted = true;
    } catch (error) {
      ctx.container.textContent = `Remote Actions could not be loaded: ${error.message}`;
      return;
    }
  }
  await loadServers();
  if (firstTime) await loadStore();
  renderLists();
  remoteQueue.refresh();
  renderWarning();
  renderJob();
  fitLayout();
  if (firstTime) {
    resumeStoredJob();
    await remoteQueue.resume();
    remoteSetupAction.resume();
  }
  loadHistory();
}

// Used by the Main page: _MAILS must not be replaced while an action or queue is running on that worker.
const isWorkerBusy = (tag) => remoteSetupAction.isActive(tag) || remoteQueue.isActive(tag);

module.exports = { init, show, isWorkerBusy };
