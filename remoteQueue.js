// Action queues for Remote Actions: run several custom actions one after another on a worker.
//
// Every worker tag has its own queue, shown as its own section on the page. A section appears when the first
// action is added for that worker ("Add to queue" next to "Start action") and has its own sub list selector:
// the sub lists ticked there are the emails that queue works on. Queues of different workers run at the same time;
// a worker never runs two things at once.
//
// Every step is a normal action run (remoteSetupAction.launch): the emails go to the worker's _MAILS file, the
// action runs, the status is polled, the global check runs. When a step is done:
//   - nothing in "Not OK" and "Bad proxy" (and both files were read)  -> the next action starts by itself
//   - something in "Not OK" or "Bad proxy"                            -> the queue PAUSES, the user is notified
//     and picks: ignore and continue / remove the Bad proxy emails / remove the Not OK emails / remove both
//     (removed emails are left out of _MAILS for the next actions) / cancel the whole queue
//   - the last action finished                                        -> the queue is done
//   - a step is cancelled, fails or times out                         -> the queue stops
// The state of active queues is kept in localStorage, so they continue after the app is restarted.

const { ipcRenderer } = require('electron');
const globalCheck = require('./globalCheck');
const notifications = require('./notifications');
const setup = require('./remoteSetupAction');

const STATE_KEY = 'remoteQueueState';
const DRAFT_KEY = 'remoteQueueDrafts';
const ACTIVE = new Set(['starting', 'running', 'waiting']);
// A paused queue waits this long for the user's decision, then continues with "Ignore and continue".
const DECISION_TIMEOUT_MS = 10 * 60 * 1000;

let host = null;
let container = null;
let drafts = {};         // worker tag -> { items: [{ actionId, number, name, loops }], listIds: [] }
let queues = {};         // worker tag -> the queue that runs (or ran) on that worker
let messages = {};       // worker tag -> { text, isError } shown under its section
let busyDecision = new Set();
let decisionTimer = null;
const nodes = {};        // worker tag -> { root } of the sections on the page

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const lower = (value) => String(value || '').trim().toLowerCase();

const draftOf = (tag) => { if (!drafts[tag]) drafts[tag] = { items: [], listIds: [] }; return drafts[tag]; };
const stateOf = (tag) => queues[tag] || null;
const queueById = (id) => Object.values(queues).find((item) => item && item.id === id) || null;
// tag: is the queue of that worker active? Without a tag: is any queue active?
const isActive = (tag) => (tag === undefined
  ? Object.values(queues).some((item) => item && ACTIVE.has(item.phase))
  : Boolean(stateOf(tag) && ACTIVE.has(stateOf(tag).phase)));
const label = (q) => `Queue ${q.workertag}`;

function setMessage(tag, text, isError) {
  messages[tag] = { text: text || '', isError: Boolean(isError) };
  const node = nodes[tag] && nodes[tag].message;
  if (node) {
    node.textContent = messages[tag].text;
    node.classList.toggle('is-error', messages[tag].isError);
  }
}

// ---------- saving ----------

function saveState() {
  try {
    const active = {};
    Object.entries(queues).forEach(([tag, item]) => { if (item && ACTIVE.has(item.phase)) active[tag] = item; });
    if (Object.keys(active).length) localStorage.setItem(STATE_KEY, JSON.stringify(active));
    else localStorage.removeItem(STATE_KEY);
  } catch (error) { /* storage is only a convenience */ }
}

function saveDraft() {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts)); } catch (error) { /* ignore */ }
}

function loadDraft() {
  drafts = {};
  try {
    const parsed = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    Object.entries(parsed).forEach(([tag, value]) => {
      const list = Array.isArray(value) ? value : (value && Array.isArray(value.items) ? value.items : []);
      drafts[tag] = {
        listIds: value && Array.isArray(value.listIds) ? value.listIds.map(String) : [],
        items: list
          .filter((item) => item && Number.isSafeInteger(Number(item.number)) && item.name && Number(item.loops) >= 1)
          .map((item) => ({ actionId: String(item.actionId || ''), number: Number(item.number), name: String(item.name), loops: Number(item.loops) }))
      };
    });
  } catch (error) {
    drafts = {};
  }
}

// ---------- setup ----------

// hostApi: confirm, setStatus, notify, getLists, getListsByIds, getSelectedLists, collectRecords, confirmMismatch,
//          refreshStart, showCheck, viewWorker, isViewing, logEntries, log
function init(hostApi) {
  host = hostApi;
  setup.setFinishedHandler(onStepEnded);
  loadDraft();
}

function bind() {
  container = document.getElementById('raQueueSections');
  bindTemplates();
  render();
}

function refresh() {
  tplTarget = ''; // a new worker was chosen in the tabs, the templates panel follows it
  render();
  renderTemplates();
}

// ---------- queue templates ----------
// A template is a saved queue: its actions with their loop counts and its sub lists, under a name. It is kept in
// remoteActionsData.json (main process). It does not belong to a worker: "Load into queue" fills the queue of
// the worker chosen in the form, and "Save current queue" saves the queue of that worker.

let templates = [];
let tpl = null; // the elements of the templates panel
let tplTarget = ''; // the worker picked in the templates panel; empty = the worker shown in the tabs

// The worker the templates panel works on: the one picked in its own list, otherwise the one shown in the tabs.
function targetTag() {
  const tags = host.getWorkerTags();
  return tplTarget && tags.includes(tplTarget) ? tplTarget : host.getWorkerTag();
}

function setTemplates(list) {
  templates = Array.isArray(list) ? list.filter((item) => item && item.id && item.name && Array.isArray(item.items)) : [];
  renderTemplates();
}

function tplMessage(text, isError) {
  if (!tpl) return;
  tpl.message.textContent = text || '';
  tpl.message.classList.toggle('is-error', Boolean(isError));
}

const selectedTemplate = () => templates.find((item) => item.id === (tpl && tpl.select.value)) || null;

function renderTemplates(selectId) {
  if (!tpl) return;
  const keep = selectId || tpl.select.value;
  tpl.select.replaceChildren();
  if (templates.length === 0) {
    const option = el('option', '', 'No templates yet');
    option.value = '';
    tpl.select.append(option);
  }
  templates.forEach((item) => {
    const option = el('option', '', `${item.name} · ${plural(item.items.length, 'action')} · ${plural((item.lists || []).length, 'sub list')}`);
    option.value = item.id;
    tpl.select.append(option);
  });
  if (templates.some((item) => item.id === keep)) tpl.select.value = keep;
  const tags = host ? host.getWorkerTags() : [];
  const tag = host ? targetTag() : '';
  tpl.worker.replaceChildren();
  if (tags.length === 0) {
    const option = el('option', '', 'No workers saved');
    option.value = '';
    tpl.worker.append(option);
  }
  tags.forEach((name) => {
    const option = el('option', '', name);
    option.value = name;
    tpl.worker.append(option);
  });
  if (tags.includes(tag)) tpl.worker.value = tag;
  tpl.worker.disabled = tags.length === 0;
  tpl.hint.textContent = tag
    ? `Load puts a template into the queue of ${tag}. Save stores the queue of ${tag} as a template.`
    : 'Add a worker in Settings > Remote Server Settings. Templates load into the queue of a worker.';
  const chosen = selectedTemplate();
  tpl.load.disabled = !chosen;
  tpl.del.disabled = !chosen;
  if (!chosen) { tpl.preview.textContent = ''; return; }
  const steps = chosen.items.map((item, index) => `${index + 1}. ${item.name} (#${item.number}) · ${plural(item.loops, 'loop')}`);
  const lists = (chosen.lists || []).map((list) => (list.tag ? `${list.name} (${list.tag})` : list.name));
  tpl.preview.textContent = `${steps.join('\n')}\nSub lists: ${lists.length ? lists.join(', ') : 'none saved'}`;
}

function refreshTemplates() { renderTemplates(); }

async function persistTemplates(next, selectId) {
  const reply = await ipcRenderer.invoke('remote:templates-save', { templates: next });
  if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'Could not save the templates.');
  templates = reply.templates;
  renderTemplates(selectId);
}

async function saveTemplate() {
  const tag = targetTag();
  if (!tag) { tplMessage('Choose a worker first. The template is saved from the queue of that worker.', true); return; }
  const draft = draftOf(tag);
  if (draft.items.length === 0) { tplMessage(`The queue for ${tag} is empty. Add actions to it first, then save it as a template.`, true); return; }
  const name = tpl.name.value.trim();
  if (!name) { tplMessage('Enter a name for the template, for example "Morning run".', true); tpl.name.focus(); return; }
  const existing = templates.find((item) => lower(item.name) === lower(name));
  if (existing) {
    const ok = await host.confirm({
      title: `Replace "${existing.name}"?`,
      message: 'A template with this name already exists. Replace it with the current queue?',
      confirmLabel: 'Replace',
      kind: 'question'
    });
    if (!ok) return;
  }
  const next = {
    id: existing ? existing.id : '',
    name,
    items: draft.items.map(({ number, name: actionName, loops }) => ({ number, name: actionName, loops })),
    lists: host.getListsByIds(draft.listIds).map((list) => ({ id: list.id, name: list.name || '', tag: list.tag || '' })),
    savedAt: new Date().toISOString()
  };
  const all = existing ? templates.map((item) => (item === existing ? next : item)) : [...templates, next];
  await persistTemplates(all);
  const saved = templates.find((item) => lower(item.name) === lower(name));
  if (saved) tpl.select.value = saved.id;
  renderTemplates(saved && saved.id);
  tpl.name.value = '';
  tplMessage(`Saved "${name}": ${plural(next.items.length, 'action')}, ${plural(next.lists.length, 'sub list')}.`);
}

async function loadTemplate() {
  const chosen = selectedTemplate();
  if (!chosen) { tplMessage('Choose a template to load.', true); return; }
  const tag = targetTag();
  if (!tag) { tplMessage('Choose a worker first. The template is loaded into the queue of that worker.', true); return; }
  const state = stateOf(tag);
  if (state) {
    tplMessage(ACTIVE.has(state.phase)
      ? `The queue for ${tag} is running. Wait for it to finish before loading a template.`
      : `Press "Close result" in the queue section for ${tag} before loading a template.`, true);
    return;
  }
  const draft = draftOf(tag);
  if (draft.items.length > 0) {
    const ok = await host.confirm({
      title: `Replace the queue for ${tag}?`,
      message: `The queue has ${plural(draft.items.length, 'action')}. Loading "${chosen.name}" replaces them.`,
      confirmLabel: 'Replace',
      kind: 'question'
    });
    if (!ok) return;
  }

  // The actions are found again by their number, so a renamed action still loads and a deleted one is skipped.
  const known = host.getActions();
  const items = [];
  const skipped = [];
  chosen.items.forEach((item) => {
    const action = known.find((candidate) => Number(candidate.number) === Number(item.number));
    if (!action) { skipped.push(`#${item.number} ${item.name}`); return; }
    items.push({ actionId: action.id, number: Number(action.number), name: action.name, loops: item.loops });
  });
  if (items.length === 0) { tplMessage(`None of the actions of "${chosen.name}" are in your action list, so nothing was loaded.`, true); return; }

  // The sub lists are found by id, then by name and tag (in case a list was recreated).
  const every = host.getLists();
  const listIds = [];
  const missing = [];
  (chosen.lists || []).forEach((saved) => {
    const found = every.find((list) => list.id === saved.id)
      || every.find((list) => lower(list.name) === lower(saved.name) && lower(list.tag) === lower(saved.tag));
    if (!found) { missing.push(saved.name || saved.id); return; }
    if (!listIds.includes(found.id)) listIds.push(found.id);
  });

  draft.items = items;
  draft.listIds = listIds;
  saveDraft();
  setMessage(tag, '');
  render();
  // The queue was loaded into another worker than the one shown: switch to it, so its queue and job are in view.
  if (tag !== host.getWorkerTag()) host.viewWorker(tag);
  if (nodes[tag]) nodes[tag].root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  const notes = [];
  if (skipped.length) notes.push(`Not in your action list, skipped: ${skipped.join(', ')}.`);
  if (missing.length) notes.push(`Sub lists not found: ${missing.join(', ')}.`);
  if (listIds.length === 0) notes.push('Tick the sub lists in the queue section.');
  const text = `Loaded "${chosen.name}" into the queue for ${tag}: ${plural(items.length, 'action')}, ${plural(listIds.length, 'sub list')}. ${notes.join(' ')}`.trim();
  tplMessage(text, notes.length > 0);
  host.setStatus(text, false);
}

async function deleteTemplate() {
  const chosen = selectedTemplate();
  if (!chosen) return;
  const ok = await host.confirm({
    title: `Delete "${chosen.name}"?`,
    message: 'The template is removed. Queues that already use it are not changed.',
    confirmLabel: 'Delete',
    kind: 'danger',
    danger: true
  });
  if (!ok) return;
  await persistTemplates(templates.filter((item) => item !== chosen));
  tplMessage(`Deleted "${chosen.name}".`);
}

function bindTemplates() {
  const byId = (id) => document.getElementById(id);
  const select = byId('raTplSelect');
  if (!select) return;
  tpl = {
    select, worker: byId('raTplWorker'), name: byId('raTplName'), preview: byId('raTplPreview'), hint: byId('raTplHint'), message: byId('raTplMessage'),
    load: byId('raTplLoad'), del: byId('raTplDelete'), save: byId('raTplSave')
  };
  const run = (task) => () => { task().catch((error) => tplMessage(error.message, true)); };
  select.addEventListener('change', () => { tplMessage(''); renderTemplates(); });
  tpl.worker.addEventListener('change', () => { tplTarget = tpl.worker.value; tplMessage(''); renderTemplates(); });
  tpl.load.addEventListener('click', run(loadTemplate));
  tpl.del.addEventListener('click', run(deleteTemplate));
  tpl.save.addEventListener('click', run(saveTemplate));
  tpl.name.addEventListener('keydown', (event) => { if (event.key === 'Enter') run(saveTemplate)(); });
  renderTemplates();
}

// ---------- building a queue ----------

// "Add to queue" next to "Start action": adds the selected action, with the form's loop count, to the queue of the
// worker chosen in the form. The queue's section appears with the first action. The sub lists ticked in the form
// are its starting selection; each queue has its own selector.
function addAction(action, loops, tag) {
  if (!tag) return { ok: false, message: 'Choose a worker tag first. The action is added to the queue of that worker.' };
  const state = stateOf(tag);
  if (state) {
    return { ok: false, message: ACTIVE.has(state.phase)
      ? `The queue for ${tag} is running. Wait for it to finish before adding actions.`
      : `Press "Close result" in the queue section for ${tag} before adding actions to it.` };
  }
  if (!action) return { ok: false, message: 'Choose an action first.' };
  if (!Number.isSafeInteger(loops) || loops < 1) return { ok: false, message: 'Loop times must be a whole number of 1 or more.' };
  const draft = draftOf(tag);
  const isNew = draft.items.length === 0;
  if (isNew && draft.listIds.length === 0) draft.listIds = host.getSelectedLists().map((list) => list.id);
  draft.items.push({ actionId: action.id, number: action.number, name: action.name, loops });
  saveDraft();
  setMessage(tag, '');
  render();
  if (isNew && nodes[tag]) nodes[tag].root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  return { ok: true, message: `Added "${action.name}" (#${action.number}, ${plural(loops, 'loop')}) to the queue for ${tag}. It has ${plural(draft.items.length, 'action')} now. Choose its sub lists in the "Action queue · ${tag}" section.` };
}

function moveItem(tag, index, step) {
  const items = draftOf(tag).items;
  const target = index + step;
  if (stateOf(tag) || target < 0 || target >= items.length) return;
  [items[index], items[target]] = [items[target], items[index]];
  saveDraft();
  render();
}

function removeItem(tag, index) {
  if (stateOf(tag)) return;
  draftOf(tag).items.splice(index, 1);
  saveDraft();
  render();
}

function clearAll(tag) {
  const state = stateOf(tag);
  if (state && ACTIVE.has(state.phase)) return;
  if (state) delete queues[tag]; // "Close result"
  else drafts[tag] = { items: [], listIds: draftOf(tag).listIds };
  saveDraft();
  setMessage(tag, '');
  render();
}

function toggleList(tag, id, checked) {
  if (stateOf(tag)) return;
  const draft = draftOf(tag);
  const set = new Set(draft.listIds);
  if (checked) set.add(id); else set.delete(id);
  draft.listIds = [...set];
  saveDraft();
  const summary = nodes[tag] && nodes[tag].summary;
  if (summary) summary.textContent = listSummary(draft.listIds);
}

function listSummary(ids) {
  const lists = host.getListsByIds(ids);
  if (lists.length === 0) return 'Tick the sub lists this queue works on.';
  const emails = host.collectRecords(lists).length;
  return `${plural(lists.length, 'sub list')} selected, ${plural(emails, 'unique email')}.`;
}

// ---------- running ----------

async function start(tag) {
  if (stateOf(tag)) return;
  if (setup.isActive(tag)) {
    setMessage(tag, `An action is already running on ${tag}. Wait for it to finish before starting this queue.`, true);
    return;
  }
  setMessage(tag, '');
  const draft = draftOf(tag);
  if (draft.items.length === 0) throw new Error(`The queue for ${tag} is empty. Select an action and press "Add to queue".`);
  const lists = host.getListsByIds(draft.listIds);
  if (lists.length === 0) throw new Error('Tick at least one sub list for this queue.');
  if (host.collectRecords(lists).length === 0) throw new Error('The selected sub lists have no email addresses.');
  if (!(await host.confirmMismatch(lists, tag))) return;

  const q = {
    id: globalThis.crypto.randomUUID(),
    workertag: tag,
    listIds: lists.map((list) => list.id),
    items: draft.items.map((item) => ({ ...item })),
    index: 0,
    removed: [],          // emails (lower case) taken out of _MAILS by the user's decisions
    steps: [],            // one result per step that has run
    phase: 'starting',    // starting | running | waiting | done | cancelled | failed
    cancelRequested: false,
    currentLogId: '',
    waitingLogId: '',
    startedAt: new Date().toISOString()
  };
  queues[tag] = q;
  saveState();
  render();
  host.setStatus(`${label(q)} started: ${plural(q.items.length, 'action')}.`);
  await runStep(q);
}

// Sends the emails (minus the removed ones) to _MAILS and starts the action of the current step.
async function runStep(q) {
  const item = q.items[q.index];
  try {
    const lists = host.getListsByIds(q.listIds);
    const removed = new Set(q.removed);
    const records = host.collectRecords(lists).filter((record) => !removed.has(lower(record.email)));
    if (lists.length === 0) throw new Error('The sub lists of this queue no longer exist.');
    if (records.length === 0) throw new Error('There are no emails left to send to the worker.');

    q.phase = 'starting';
    render();
    const entry = await setup.launch({
      workertag: q.workertag,
      definition: { id: item.actionId, number: item.number, name: item.name },
      action: item.number,
      loops: item.loops,
      lists,
      records,
      restricted: removed.size > 0,
      queueId: q.id,
      queueStep: q.index + 1,
      queueTotal: q.items.length
    });
    if (queues[q.workertag] !== q) return;
    q.phase = 'running';
    q.currentLogId = entry.id;
    saveState();
    render();
    host.setStatus(`${label(q)} step ${q.index + 1} of ${q.items.length} started: ${item.name} (#${item.number}).`);
    if (q.cancelRequested) await setup.cancelActive(q.workertag);
  } catch (error) {
    if (queues[q.workertag] === q) endQueue(q, 'failed', `${label(q)} stopped before "${item.name}" (#${item.number}) could start. ${error.message}`);
  }
}

// ---------- decision countdown ----------

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

const countdownText = (ms) => `No answer in ${formatCountdown(ms)}: the queue then continues with "Ignore and continue".`;

// One timer for all paused queues. It updates the shown countdown and, when the time is up, takes the default
// decision (ignore and continue). It stops by itself when no queue is paused.
function ensureDecisionTimer() {
  if (decisionTimer) return;
  decisionTimer = setInterval(decisionTick, 1000);
}

function decisionTick() {
  let waiting = 0;
  Object.values(queues).forEach((q) => {
    if (!q || q.phase !== 'waiting') return;
    waiting += 1;
    if (!q.decisionDeadline) { q.decisionDeadline = Date.now() + DECISION_TIMEOUT_MS; saveState(); }
    const left = q.decisionDeadline - Date.now();
    if (left <= 0) {
      if (!busyDecision.has(q.workertag)) {
        decide(q.workertag, 'ignore', true).catch((error) => setMessage(q.workertag, error.message, true));
      }
      return;
    }
    const node = nodes[q.workertag] && nodes[q.workertag].root.querySelector('.ra-countdown');
    if (node) node.textContent = countdownText(left);
  });
  if (waiting === 0) { clearInterval(decisionTimer); decisionTimer = null; }
}

// Called by remoteSetupAction when a step has its final status and its global check.
async function onStepEnded(entry) {
  const q = queueById(entry.queueId);
  if (!q || q.phase !== 'running') return;
  const index = q.index;
  const item = q.items[index];
  const name = `${item.name} (#${item.number})`;
  const found = globalCheck.issues(entry.status === 'finished' ? entry.check : null);
  const step = {
    status: entry.status, logId: entry.id,
    notOk: found.notOk, badProxy: found.badProxy, ok: found.ok, unreadable: found.unreadable
  };
  q.steps[index] = step;

  if (entry.status !== 'finished') {
    const text = entry.status.replace(/_/g, ' ');
    endQueue(q, q.cancelRequested || entry.status === 'cancelled' ? 'cancelled' : 'failed', `${label(q)} stopped: ${name} ${text}.`);
    return;
  }
  if (q.cancelRequested) {
    endQueue(q, 'cancelled', `${label(q)} cancelled after ${name}.`);
    return;
  }

  const summary = entry.check ? globalCheck.summarize(entry.check) : 'no global check';
  if (index >= q.items.length - 1) {
    const removedNote = q.removed.length ? ` ${plural(q.removed.length, 'email')} were removed along the way.` : '';
    endQueue(q, 'done', `${label(q)} finished: ${plural(q.items.length, 'action')} ran. Last check: ${summary}.${removedNote}`);
    return;
  }

  const needsDecision = found.notOk > 0 || found.badProxy > 0 || found.unreadable.length > 0;
  if (!needsDecision) {
    step.decision = 'auto';
    host.setStatus(`${label(q)} step ${index + 1} of ${q.items.length} finished with nothing in Not OK or Bad proxy. Starting the next action.`);
    advance(q);
    return;
  }

  // Pause and ask.
  q.phase = 'waiting';
  q.waitingLogId = entry.id;
  q.decisionDeadline = Date.now() + DECISION_TIMEOUT_MS;
  saveState();
  render();
  ensureDecisionTimer();
  if (host.isViewing(q.workertag)) host.showCheck(entry, { scroll: false });
  const problems = [];
  if (found.notOk) problems.push(`${found.notOk} Not OK`);
  if (found.badProxy) problems.push(`${found.badProxy} Bad proxy`);
  if (found.unreadable.length) problems.push(`could not read ${found.unreadable.join(', ')}`);
  const message = `${q.workertag}: ${name} finished with ${problems.join(', ')}. The queue is paused. Open Remote Actions to choose what to do. With no answer in 10 minutes it continues with "Ignore and continue".`;
  notifications.add({ level: 'warn', title: `Queue ${q.workertag} paused: your decision is needed`, message, link: 'remote' });
  host.notify(`Queue ${q.workertag} paused: decision needed`, message, true);
  host.setStatus(`${label(q)} paused after ${name}. Choose what to do in Remote Actions.`, true);
  if (nodes[q.workertag]) nodes[q.workertag].root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function advance(q) {
  q.index += 1;
  q.phase = 'starting';
  q.waitingLogId = '';
  q.decisionDeadline = 0;
  saveState();
  render();
  runStep(q);
}

function endQueue(q, phase, message) {
  q.phase = phase;
  q.endedAt = new Date().toISOString();
  saveState();
  render();
  host.refreshStart();
  host.setStatus(message, phase === 'failed');
  host.notify(`Queue ${q.workertag} ${phase === 'done' ? 'finished' : phase}`, message);
}

// The user's answer while a queue is paused: ignore | removeBad | removeNotOk | removeBoth | cancel
// auto = true when the 10 minutes ran out and the default (ignore) is taken.
async function decide(tag, choice, auto) {
  const q = stateOf(tag);
  if (!q || q.phase !== 'waiting' || busyDecision.has(tag)) return;
  busyDecision.add(tag);
  render();
  try {
    const step = q.steps[q.index];
    if (choice === 'cancel') {
      const confirmed = await host.confirm({
        title: `Cancel the whole queue for ${q.workertag}?`,
        message: 'The remaining actions will not run. Nothing is changed in your sub lists.',
        confirmLabel: 'Cancel queue',
        cancelLabel: 'Keep waiting',
        kind: 'danger',
        danger: true
      });
      if (!confirmed || q.phase !== 'waiting') return;
      step.decision = 'cancel';
      endQueue(q, 'cancelled', `${label(q)} cancelled.`);
      return;
    }

    let removedNow = 0;
    if (choice !== 'ignore') {
      const entry = host.log.get(q.waitingLogId);
      if (!entry || !entry.check) {
        setMessage(tag, 'The global check of this step is no longer in the action log, so nothing can be removed. Choose "Ignore and continue" or cancel the queue.', true);
        return;
      }
      const removed = new Set(q.removed);
      const take = (key) => globalCheck.emailsOf(entry.check[key]).forEach((email) => {
        if (!removed.has(email)) { removed.add(email); removedNow += 1; }
      });
      if (choice === 'removeBad' || choice === 'removeBoth') take('badProxy');
      if (choice === 'removeNotOk' || choice === 'removeBoth') take('notOk');
      q.removed = [...removed];
    }
    step.decision = choice;
    step.removed = removedNow;
    if (auto) step.auto = true;
    setMessage(tag, '');
    if (auto) {
      const text = `${label(q)}: no decision in 10 minutes, so it continued with "Ignore and continue". Nothing was removed.`;
      notifications.add({ level: 'info', title: `Queue ${q.workertag} continued automatically`, message: text, link: 'remote' });
    }
    host.setStatus(choice === 'ignore'
      ? (auto ? `${label(q)}: continuing automatically with the next action. Nothing was removed.` : `${label(q)}: continuing with the next action. Nothing was removed.`)
      : `${label(q)}: removed ${plural(removedNow, 'email')} from _MAILS and continuing with the next action.`);
    advance(q);
  } finally {
    busyDecision.delete(tag);
    render();
  }
}

// "Cancel queue": stops the running action and does not start the next ones.
async function cancel(tag) {
  const q = stateOf(tag);
  if (!q || !ACTIVE.has(q.phase)) return;
  if (q.phase === 'waiting') {
    await decide(tag, 'cancel');
    return;
  }
  const confirmed = await host.confirm({
    title: `Cancel the whole queue for ${q.workertag}?`,
    message: 'The running action is cancelled and the remaining actions will not run.',
    confirmLabel: 'Cancel queue',
    cancelLabel: 'Keep running',
    kind: 'danger',
    danger: true
  });
  if (!confirmed || !ACTIVE.has(q.phase)) return;
  q.cancelRequested = true;
  saveState();
  if (q.phase === 'running') {
    const requested = await setup.cancelActive(q.workertag);
    if (!requested) setMessage(tag, 'The worker did not accept the cancel request. The queue still stops after this action.', true);
    else setMessage(tag, 'Cancellation requested. The queue stops when the action ends.');
  }
  // While a step is starting, runStep cancels it as soon as it has started.
}

// Continues the queues that were active when the app was closed. Returns true when there was one.
async function resume() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STATE_KEY) || 'null'); } catch (error) { saved = null; }
  const list = (saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.values(saved) : [])
    .filter((item) => item && item.id && Array.isArray(item.items) && item.workertag && ACTIVE.has(item.phase));
  if (list.length === 0) {
    try { localStorage.removeItem(STATE_KEY); } catch (error) { /* ignore */ }
    return false;
  }
  queues = {};
  list.forEach((q) => { queues[q.workertag] = q; });
  render();
  if (list.some((q) => q.phase === 'waiting')) ensureDecisionTimer();
  for (const q of list) await resumeOne(q);
  return true;
}

async function resumeOne(q) {
  if (q.phase === 'waiting') {
    const entry = host.log.get(q.waitingLogId);
    if (entry && host.isViewing(q.workertag)) host.showCheck(entry, { scroll: false });
    return;
  }
  if (q.phase === 'running') {
    const entry = host.log.get(q.currentLogId);
    if (!entry) {
      endQueue(q, 'failed', `${label(q)} stopped: its running action is no longer in the action log.`);
    } else if (entry.finishedAt) {
      // It ended while the app was closed (or during its global check): finish what was left.
      if (entry.status === 'finished' && !entry.check) await setup.checkEntry(entry);
      await onStepEnded(entry);
    }
    // Otherwise remoteSetupAction.resume() follows the job and calls onStepEnded when it ends.
    return;
  }
  const started = host.logEntries().find((entry) => entry.queueId === q.id && entry.queueStep === q.index + 1);
  if (started) {
    q.currentLogId = started.id;
    q.phase = 'running';
    saveState();
    render();
    return;
  }
  endQueue(q, 'failed', `${label(q)} stopped: the app was closed while it moved to the next action. Start the queue again.`);
}

// ---------- drawing ----------

const PHASES = {
  starting: ['starting', 'running'],
  running: ['running', 'running'],
  waiting: ['paused', 'paused'],
  done: ['finished', 'finished'],
  cancelled: ['cancelled', 'cancelled'],
  failed: ['failed', 'failed']
};

function pill(text, cssClass) {
  return el('span', `ra-pill ra-pill-${cssClass}`, text);
}

// [label, css class, result text] for one row of a table.
function rowState(q, index) {
  if (!q) return ['', '', ''];
  const step = q.steps[index];
  let text;
  let css;
  if (index < q.index || (index === q.index && !ACTIVE.has(q.phase))) {
    if (!step) return ['not run', 'pending', ''];
    text = step.status === 'finished' ? 'finished' : step.status.replace(/_/g, ' ');
    css = step.status;
  } else if (index === q.index) {
    [text, css] = PHASES[q.phase];
  } else {
    return [ACTIVE.has(q.phase) ? 'waiting' : 'not run', 'pending', ''];
  }
  const parts = [];
  if (step && step.status === 'finished') {
    parts.push(`Not OK ${step.notOk} · Bad proxy ${step.badProxy}`);
    if (step.decision === 'ignore') parts.push(step.auto ? 'ignored automatically' : 'ignored');
    else if (step.decision && step.decision.startsWith('remove')) parts.push(`removed ${plural(step.removed || 0, 'email')}`);
    else if (step.decision === 'cancel') parts.push('queue cancelled');
  }
  return [text, css, parts.join(' · ')];
}

function button(text, className, onClick, title) {
  const node = el('button', `button ${className}`.trim(), text);
  node.type = 'button';
  if (title) node.title = title;
  node.addEventListener('click', onClick);
  return node;
}

function iconButton(text, title, onClick, disabled) {
  const node = button(text, 'button-quiet ra-queue-btn', onClick, title);
  node.setAttribute('aria-label', title);
  node.disabled = Boolean(disabled);
  return node;
}

function buildTable(tag, q) {
  const items = q ? q.items : draftOf(tag).items;
  const table = el('table', 'ra-table');
  const head = el('thead');
  const headRow = el('tr');
  ['Step', 'Action', 'Loops', 'Status', 'Result', ''].forEach((text) => headRow.append(el('th', '', text)));
  head.append(headRow);
  const body = el('tbody');
  items.forEach((item, index) => {
    const row = el('tr');
    const statusCell = el('td');
    const [text, css, result] = rowState(q, index);
    if (q) statusCell.append(pill(text, css));
    const controls = el('td', 'ra-log-buttons');
    if (!q) {
      controls.append(
        iconButton('↑', 'Move up', () => moveItem(tag, index, -1), index === 0),
        iconButton('↓', 'Move down', () => moveItem(tag, index, 1), index === items.length - 1),
        iconButton('×', 'Remove from the queue', () => removeItem(tag, index))
      );
    }
    row.append(el('td', '', String(index + 1)), el('td', '', `${item.name} (#${item.number})`), el('td', '', String(item.loops)),
      statusCell, el('td', '', result), controls);
    body.append(row);
  });
  table.append(head, body);
  const wrap = el('div', 'ra-table-wrap');
  wrap.append(table);
  return wrap;
}

// The sub list selector of one queue.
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

function buildLists(tag, q, draft) {
  const field = el('div', 'field');
  field.append(el('label', '', 'Sub lists for this queue'));
  const box = el('div', 'ra-lists');
  const selected = new Set(q ? q.listIds : draft.listIds);
  const lists = host.getLists();
  if (lists.length === 0) box.append(el('p', 'ra-empty', 'No sub lists yet. Create one in the Main section.'));
  appendListsByTag(box, lists, (list) => {
    const row = el('label', 'ra-list-row');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = selected.has(list.id);
    check.disabled = Boolean(q);
    check.addEventListener('change', () => toggleList(tag, list.id, check.checked));
    row.append(check, el('span', 'ra-list-name', list.name || 'Untitled list'),
      el('span', 'ra-list-count', `${list.emails.length} email${list.emails.length === 1 ? '' : 's'}`));
    return row;
  });
  const summary = el('p', 'ra-hint', listSummary(q ? q.listIds : draft.listIds));
  field.append(box, summary);
  return { field, summary };
}

function buildDecision(tag, q) {
  const box = el('div', 'ra-decision-inline');
  box.setAttribute('role', 'alert');
  const item = q.items[q.index];
  const next = q.items[q.index + 1];
  const step = q.steps[q.index] || {};
  const bad = step.badProxy || 0;
  const notOk = step.notOk || 0;
  const entry = host.log.get(q.waitingLogId);
  const both = new Set([
    ...globalCheck.emailsOf(entry && entry.check && entry.check.badProxy),
    ...globalCheck.emailsOf(entry && entry.check && entry.check.notOk)
  ]).size;

  box.append(el('strong', '', `Paused after ${item.name} (#${item.number}). Your decision is needed.`));
  const found = [];
  if (notOk) found.push(`${notOk} in Not OK`);
  if (bad) found.push(`${bad} in Bad proxy`);
  let text = found.length ? `The global check found ${found.join(' and ')}. ` : '';
  if (step.unreadable && step.unreadable.length) text += `The worker's ${step.unreadable.join(', ')} file could not be read or compared. `;
  text += `The next action is ${next.name} (#${next.number}), step ${q.index + 2} of ${q.items.length}.`;
  box.append(el('p', 'ra-hint', text));
  const left = (q.decisionDeadline || (Date.now() + DECISION_TIMEOUT_MS)) - Date.now();
  box.append(el('p', 'ra-hint ra-countdown', countdownText(left)));

  const buttons = el('div', 'ra-decision-buttons');
  const busy = busyDecision.has(tag);
  const add = (labelText, className, choice, title) => {
    const node = button(labelText, className, () => { decide(tag, choice).catch((error) => setMessage(tag, error.message, true)); }, title);
    node.disabled = busy;
    buttons.append(node);
  };
  add('Ignore and continue', 'button-primary', 'ignore', 'Run the next action with the same emails.');
  const removeNote = 'The emails are left out of the _MAILS file for the next actions. They stay in your sub lists.';
  if (bad) add(`Remove Bad proxy (${bad}) and continue`, '', 'removeBad', removeNote);
  if (notOk) add(`Remove Not OK (${notOk}) and continue`, '', 'removeNotOk', removeNote);
  if (bad && notOk) add(`Remove both (${both}) and continue`, '', 'removeBoth', removeNote);
  buttons.append(button('Show global check', 'button-quiet', () => {
    host.viewWorker(tag);
    if (entry) host.showCheck(entry);
  }));
  add('Cancel the queue', 'button-danger', 'cancel', 'Stop here. The remaining actions do not run.');
  box.append(buttons);
  return box;
}

function buildSection(tag) {
  const q = stateOf(tag);
  const draft = draftOf(tag);
  const active = Boolean(q && ACTIVE.has(q.phase));
  const root = el('section', 'panel ra-panel ra-queue');
  root.dataset.worker = tag;

  const heading = el('div', 'panel-heading');
  const title = el('div');
  title.append(el('h2', '', `Action queue · ${tag}`),
    el('p', 'panel-hint', 'Runs its actions one after another on this worker, on the sub lists ticked below. It pauses when an action leaves emails in Not OK or Bad proxy.'));
  const tools = el('div', 'ra-head-tools');
  if (q) {
    const [text, css] = PHASES[q.phase];
    tools.append(pill(text, css));
  }
  if (active) tools.append(button('Cancel queue', 'button-danger', () => { cancel(tag).catch((error) => setMessage(tag, error.message, true)); }));
  heading.append(title, tools);
  root.append(heading);

  const lists = buildLists(tag, q, draft);
  root.append(lists.field, buildTable(tag, q));
  if (q && q.phase === 'waiting') root.append(buildDecision(tag, q));

  const actions = el('div', 'panel-actions');
  if (!active) {
    actions.append(button(q ? 'Close result' : 'Clear queue', 'button-quiet', () => clearAll(tag)));
  }
  if (!q) {
    actions.append(button('Start queue', 'button-primary', () => { start(tag).catch((error) => setMessage(tag, error.message, true)); }));
  }
  root.append(actions);

  const message = el('p', 'ra-message');
  message.setAttribute('role', 'status');
  const saved = messages[tag];
  if (saved) {
    message.textContent = saved.text;
    message.classList.toggle('is-error', saved.isError);
  }
  root.append(message);
  nodes[tag] = { root, message, summary: lists.summary };
  return root;
}

// One section for every worker that has actions in its queue (or a queue result to show).
function render() {
  if (!container) return;
  Object.keys(nodes).forEach((tag) => { delete nodes[tag]; });
  // Only the queue of the worker chosen in the tabs is drawn, so the queue, the job and the check under it always
  // belong together. The other workers show their queue state in their tab (see tabInfo).
  const current = host.getWorkerTag();
  const hasQueue = Boolean(current) && Boolean(stateOf(current) || draftOf(current).items.length > 0);
  if (hasQueue) {
    container.replaceChildren(buildSection(current));
  } else {
    container.replaceChildren(el('p', 'ra-hint ra-live-empty', current
      ? `No queue for ${current} yet. Select an action, set Loop times and press "Add to queue".`
      : 'Choose a worker tag to see its queue and jobs here.'));
  }
  host.refreshStart();
}

// What a worker's tab shows: { text, kind } with kind '' | 'ready' | 'running' | 'waiting' | 'done'.
function tabInfo(tag) {
  const q = stateOf(tag);
  if (q && q.phase === 'waiting') return { text: 'Decision needed', kind: 'waiting' };
  if (q && ACTIVE.has(q.phase)) return { text: `Queue ${Math.min(q.index + 1, q.items.length)}/${q.items.length}`, kind: 'running' };
  if (setup.isActive(tag)) return { text: 'Running', kind: 'running' };
  if (q) return { text: (PHASES[q.phase] || ['Finished'])[0], kind: 'done' };
  const queued = draftOf(tag).items.length;
  if (queued > 0) return { text: `${queued} queued`, kind: 'ready' };
  return { text: 'Idle', kind: '' };
}

module.exports = { init, bind, refresh, addAction, resume, isActive, setTemplates, refreshTemplates, tabInfo };
