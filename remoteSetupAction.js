// Custom actions in Remote Actions (the worker's SETUP_N8 runner).
// Flow: send the sub lists' emails to the worker's mail file (POST /files-Writer) -> POST /api/run-setup ->
//       poll GET /api/run-setup/{id} every 5 seconds -> when it finishes, run the global check
//       (read BadProxy / NotOk / OK, compare with the sub lists) -> save the run in the action log.
// The same flow is used by three callers: the "Start action" button (start), the "Live check" button of a global
// check (liveCheck) and the action queue (remoteQueue.js, through launch + setFinishedHandler).
// remoteActions.js owns the page; it passes in the shared helpers through init().

const { ipcRenderer } = require('electron');
const dataUtils = require('./data-utils');
const globalCheck = require('./globalCheck');
const afterActions = require('./afterActions');
const raUi = require('./raUi');

const POLL_MS = 5000;
const LOG_LINES = 100;
const STORAGE_KEY = 'remoteActiveSetupJob';
const LIVE_CHECK_ACTION = 1; // "Live check" runs this action number from the action list
const TERMINAL = new Set(['finished', 'cancelled', 'failed', 'prompt_timeout']);
const LOG_KEYS = ['log', 'logs', 'logTail', 'tail', 'lines', 'progress', 'progressLog', 'output'];

let host = null;
const ui = {};
let definition = null; // the action card that is selected
// One job per worker, so several workers can run at the same time. The panels show the job of the worker
// that is chosen in the form (viewTag). A job is { entry, live, status, data, lastError, token, timer,
// refreshing, lastUpdateAt, nextPollAt, cancelBusy, checkBusy }.
const jobs = new Map();
const startBusy = new Set(); // worker tags whose action is being started
let viewTag = '';
let finishedHandler = null; // called when a run that belongs to a queue reaches its final status

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const shortId = (id) => String(id || '').slice(0, 8);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString();
}

function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

function setMessage(node, text, isError) {
  node.textContent = text || '';
  node.classList.toggle('is-error', Boolean(isError));
}

// The worker answers { ok, job: { id, status, pid, action, ... } }. Older replies had the fields at the top level.
// Returns one flat object with the fields of both.
function unwrapJob(data) {
  if (!data || typeof data !== 'object') return {};
  const inner = data.job && typeof data.job === 'object' ? data.job : null;
  if (!inner) return data;
  const { job: ignored, ...rest } = data;
  return { ...rest, ...inner };
}

function init(hostApi) {
  host = hostApi;
}

function bind() {
  const ids = {
    number: 'raSetupNumber', numberHint: 'raSetupNumberHint', name: 'raSetupName', loops: 'raSetupLoops',
    jobPanel: 'raSetupJobPanel', jobTitle: 'raSetupJobTitle', jobMeta: 'raSetupJobMeta',
    jobStatus: 'raSetupJobStatus', cancelBtn: 'raSetupCancelBtn', checkBtn: 'raSetupCheckBtn',
    jobMessage: 'raSetupJobMessage', refresh: 'raSetupRefresh', details: 'raSetupDetails',
    log: 'raSetupLog', raw: 'raSetupRaw', checkPanel: 'raCheckPanel',
    checkMeta: 'raCheckMeta', checkSummary: 'raCheckSummary', checkSections: 'raCheckSections',
    extrasPanel: 'raExtrasPanel', extrasTitle: 'raExtrasTitle', extrasMeta: 'raExtrasMeta', extrasMessage: 'raExtrasMessage',
    extrasSummary: 'raExtrasSummary', extrasTable: 'raExtrasTable', extrasCopy: 'raExtrasCopyBtn', extrasRun: 'raExtrasRunBtn',
    extrasLive: 'raExtrasLiveBtn', extrasTop: 'raExtrasTop', extrasTopWrap: 'raExtrasTopWrap', extrasSelection: 'raExtrasSelection'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = document.getElementById(id); });
  ui.number.addEventListener('input', updateNumberHint);
  ui.cancelBtn.addEventListener('click', cancelJob);
  ui.checkBtn.addEventListener('click', () => { const item = viewJob(); if (item) runCheck(item).catch(() => {}); });
  afterActions.TOP_CHOICES.forEach((value) => {
    const option = el('option', '', topLabel(value));
    option.value = String(value);
    ui.extrasTop.append(option);
  });
  ui.extrasTop.addEventListener('change', () => {
    topCount = Number(ui.extrasTop.value);
    try { localStorage.setItem(TOP_KEY, String(topCount)); } catch (error) { /* only a convenience */ }
    if (extrasEntry) showExtras(extrasEntry);
  });
  const extrasFail = (error) => { setMessage(ui.extrasMessage, error.message, true); host.setStatus(error.message, true); };
  ui.extrasCopy.addEventListener('click', () => { if (extrasHandler) extrasHandler.copy().catch(extrasFail); });
  ui.extrasLive.addEventListener('click', () => { if (extrasHandler) extrasHandler.live().catch(extrasFail); });
  ui.extrasRun.addEventListener('click', () => { if (extrasHandler) extrasHandler.run(); });
  // Once a second: only the small "running for / updated / next refresh" line changes.
  setInterval(renderRefresh, 1000);
}

// ---------- the form ----------

function applyDefinition(next) {
  definition = next;
  if (!next) return;
  ui.number.value = String(next.number);
  ui.name.value = next.name;
  updateNumberHint();
}

function updateNumberHint() {
  const changed = definition && Number(ui.number.value) !== Number(definition.number);
  ui.numberHint.textContent = changed ? `Saved number is ${definition.number}. The action name is not checked when the number is changed.` : '';
}

function readInt(input, label) {
  const value = Number(input.value);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a whole number of 1 or more.`);
  return value;
}

const viewJob = () => jobs.get(viewTag) || null;

// True while an action is starting or running on that worker (default: the worker shown in the form).
function isActive(tag) {
  const name = tag === undefined ? viewTag : tag;
  const item = jobs.get(name);
  return startBusy.has(name) || Boolean(item && item.live);
}

// The number of the action that is running on the shown worker, or null.
const runningActionNumber = () => {
  const item = viewJob();
  return item && item.live ? Number(item.entry.actionNumber) : null;
};

// The worker chosen in the form: its job is the one shown.
function setView(tag) {
  viewTag = String(tag || '');
  if (!ui.jobPanel) return;
  const item = viewJob();
  if (item && item.entry.check) showCheck(item.entry, { scroll: false });
  else { ui.checkPanel.hidden = true; ui.extrasPanel.hidden = true; }
  setMessage(ui.jobMessage, '');
  renderJob();
}

// params: { workertag, lists, records } (the common choices made in remoteActions.js). Returns true when started.
async function start({ workertag, lists, records }) {
  if (!definition) throw new Error('Choose an action first.');
  const action = readInt(ui.number, 'Action number');
  const loops = readInt(ui.loops, 'Loop times');
  await launch({ workertag, definition, action, loops, lists, records });
  return true;
}

// Sends the emails to the worker's mail file and starts the action. Returns the log entry of the run.
//   definition: { number, name }   action: the number to run (the name is only checked when it is the saved number)
//   restricted: true when records are not all the emails of the lists (the global check then only looks at them)
//   queueId / queueStep / queueTotal: set by the action queue.   liveCheck: { from, file } set by "Live check".
async function launch(options) {
  const { workertag, lists, records } = options;
  const def = options.definition;
  const action = options.action;
  const loops = options.loops;
  const sameAsSaved = action === Number(def.number);

  startBusy.add(workertag);
  host.refreshStart();
  try {
    // The emails always go to the worker's mail file first (the action works on that file).
    host.setFormMessage(`Sending ${plural(records.length, 'email')} to the mail file on ${workertag}…`);
    const write = await ipcRenderer.invoke('remote:write-mails', { workertag, text: dataUtils.formatRawCopyData(records) });
    if (!write.ok) throw new Error(`Could not send the emails to the worker, so the action was not started. ${write.error || ''}`.trim());
    host.setFormMessage('Starting the action on the worker…');
    const run = await ipcRenderer.invoke('remote:setup-run', {
      workertag, action, loops,
      actionName: sameAsSaved ? def.name : '',
      requireNameMatch: sameAsSaved
    });
    const started = unwrapJob(run.data);
    const jobId = run.data && (run.data.jobId || started.id || started.jobId);
    if (!run.ok || !jobId) {
      throw new Error(run.error || 'The worker did not start the action.');
    }

    const baseName = sameAsSaved ? def.name : `${def.name} (number changed)`;
    const entry = {
      id: globalThis.crypto.randomUUID(),
      kind: 'setup',
      actionNumber: action,
      actionName: options.liveCheck ? `${baseName} · live check` : baseName,
      workertag,
      loops,
      jobId,
      status: started.status || 'running',
      startedAt: new Date().toISOString(),
      lists: lists.map((list) => ({ id: list.id, name: list.name, tag: list.tag })),
      emailCount: records.length
    };
    if (options.restricted) entry.sentEmails = records.map((record) => String(record.email || '').trim().toLowerCase());
    if (options.queueId) {
      entry.queueId = options.queueId;
      entry.queueStep = options.queueStep;
      entry.queueTotal = options.queueTotal;
    }
    if (options.liveCheck) entry.liveCheck = options.liveCheck;
    // The "after the action" step chosen for this action (not for a live check, and only for the saved number).
    const saved = (host.getActions() || []).find((item) => Number(item.number) === Number(action));
    if (saved && saved.after && sameAsSaved && !options.liveCheck && afterActions.STEPS[saved.after]) entry.after = saved.after;
    await host.log.upsert(entry);
    attach(entry);
    host.setFormMessage(`Action started on ${workertag} (job ${shortId(entry.jobId)}).`);
    return entry;
  } finally {
    startBusy.delete(workertag);
    host.refreshStart();
  }
}

// The queue (remoteQueue.js) registers a function that is called once a queue run has its final status and
// its global check. It receives the saved log entry.
function setFinishedHandler(handler) {
  finishedHandler = typeof handler === 'function' ? handler : null;
}

// ---------- tracking ----------

function storeJobs() {
  try {
    const ids = [...jobs.values()].filter((item) => item.live).map((item) => item.entry.id);
    if (ids.length) localStorage.setItem(STORAGE_KEY, JSON.stringify({ logIds: ids }));
    else localStorage.removeItem(STORAGE_KEY);
  } catch (error) { /* storage is only a convenience */ }
}

function attach(entry) {
  const previous = jobs.get(entry.workertag);
  if (previous) stopPolling(previous);
  const item = {
    entry, live: true, status: entry.status || 'running', data: null, lastError: '', token: 0, timer: null,
    refreshing: false, lastUpdateAt: 0, nextPollAt: 0, cancelBusy: false, checkBusy: false
  };
  jobs.set(entry.workertag, item);
  if (entry.workertag === viewTag) { ui.checkPanel.hidden = true; ui.extrasPanel.hidden = true; }
  storeJobs();
  renderJob(item);
  startPolling(item);
}

// Called once after the page is built: continue the jobs that were running when the app was closed.
function resume() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (error) { stored = null; }
  const ids = stored && Array.isArray(stored.logIds) ? stored.logIds : (stored && stored.logId ? [stored.logId] : []);
  ids.forEach((id) => {
    const entry = host.log.get(id);
    if (!entry || entry.kind !== 'setup' || (TERMINAL.has(entry.status) && entry.finishedAt)) return;
    attach(entry);
  });
  storeJobs();
}

function stopPolling(item) {
  item.token += 1;
  clearTimeout(item.timer);
  item.timer = null;
  item.refreshing = false;
}

// Asks the worker for the job status now, then again every 5 seconds until the job has a final status.
function startPolling(item) {
  stopPolling(item);
  const token = item.token;
  const stale = () => token !== item.token || jobs.get(item.entry.workertag) !== item;
  const tick = async () => {
    if (stale()) return;
    item.refreshing = true;
    renderRefresh();
    const reply = await ipcRenderer.invoke('remote:setup-status', {
      workertag: item.entry.workertag, jobId: item.entry.jobId, tail: LOG_LINES
    });
    if (stale()) return;
    item.refreshing = false;

    if (reply.ok && reply.data) {
      const info = unwrapJob(reply.data);
      item.data = info;
      item.status = String(info.status || item.status);
      item.lastError = '';
      item.lastUpdateAt = Date.now();
      renderJob(item);
      if (TERMINAL.has(item.status)) {
        finish(item).catch((error) => host.setStatus(`Could not finish the action log: ${error.message}`, true));
        return;
      }
    } else if (reply.status === 404) {
      item.live = false;
      item.lastError = 'The worker does not know this job any more.';
      storeJobs();
      renderJob(item);
      return;
    } else {
      item.lastError = `${reply.error || 'No answer from the worker.'} Trying again in ${POLL_MS / 1000} seconds.`;
      renderJob(item);
    }
    item.nextPollAt = Date.now() + POLL_MS;
    renderRefresh();
    item.timer = setTimeout(tick, POLL_MS);
  };
  tick();
}

// Asks the worker to stop the running action (no question asked: callers ask first). True when it was requested.
// tag: the worker (default: the shown one).
async function cancelActive(tag) {
  const item = jobs.get(tag === undefined ? viewTag : tag);
  if (!item || !item.live || item.cancelBusy) return false;
  item.cancelBusy = true;
  renderJob(item);
  const reply = await ipcRenderer.invoke('remote:setup-cancel', { workertag: item.entry.workertag, jobId: item.entry.jobId });
  item.cancelBusy = false;
  if (reply.ok) {
    item.status = 'cancelling';
    if (item.entry.workertag === viewTag) setMessage(ui.jobMessage, 'Cancellation requested.');
  } else if (item.entry.workertag === viewTag) {
    setMessage(ui.jobMessage, reply.error || 'Could not cancel the action.', true);
  }
  renderJob(item);
  return Boolean(reply.ok);
}

async function cancelJob() {
  const item = viewJob();
  if (!item || !item.live || item.cancelBusy) return;
  const inQueue = Boolean(item.entry.queueId);
  const confirmed = await host.confirm({
    title: 'Cancel this action?',
    message: inQueue
      ? 'The worker stops the action and the rest of the queue does not run.'
      : 'The worker stops the action and stops waiting for Chrome to close.',
    confirmLabel: 'Cancel action',
    cancelLabel: 'Keep running',
    kind: 'danger',
    danger: true
  });
  if (!confirmed || !item.live) return;
  await cancelActive(item.entry.workertag);
}

// The action reached a final status: save it in the log, run the global check, tell the user.
async function finish(current) {
  current.live = false;
  const entry = current.entry;
  entry.status = current.status;
  entry.finishedAt = new Date().toISOString();
  entry.logTail = extractLog(current.data).slice(-LOG_LINES);
  storeJobs();
  renderJob(current);
  await host.log.upsert(entry);

  // A queue step tells the user itself (it may have to ask a question), so the usual notification is skipped.
  const inQueue = Boolean(entry.queueId);
  const name = `${entry.actionName} (#${entry.actionNumber})`;
  if (current.status === 'finished') {
    let summary = '';
    try {
      const check = await runCheck(current);
      if (check) summary = globalCheck.summarize(check);
    } catch (error) {
      summary = 'the global check failed';
      if (entry.workertag === viewTag) setMessage(ui.jobMessage, `Global check failed: ${error.message}`, true);
    }
    if (entry.after && afterActions.STEPS[entry.after]) {
      const step = afterActions.STEPS[entry.after];
      const result = await runAfter(entry).catch((error) => ({ error: error.message }));
      const note = result && result.error ? `${step.label} failed` : (result && result.summary) || '';
      if (note) summary = summary ? `${summary} · ${note}` : note;
    }
    if (!inQueue) host.notify(`Action finished: ${name}`, `Worker ${entry.workertag}${summary ? ` · ${summary}` : ''}`);
    host.setStatus(`Action finished: ${name}.${summary ? ` ${summary}.` : ''}`);
  } else {
    const label = current.status.replace(/_/g, ' ');
    if (!inQueue) host.notify(`Action ${label}: ${name}`, `Worker ${entry.workertag}`);
    host.setStatus(`Action ${label}: ${name}.`, current.status !== 'cancelled');
  }
  host.logChanged();

  if (inQueue && finishedHandler) {
    try {
      await finishedHandler(entry);
    } catch (error) {
      host.setStatus(`The queue could not go on: ${error.message}`, true);
    }
  }
}

// ---------- global check ----------

async function runCheck(current) {
  if (current.checkBusy) return null;
  current.checkBusy = true;
  renderJob(current);
  try {
    const entry = current.entry;
    const files = {};
    for (const file of globalCheck.CHECK_FILES) {
      const reply = await ipcRenderer.invoke('remote:read-result', { workertag: entry.workertag, lookingFor: file.lookingFor });
      if (!reply.ok) {
        files[file.key] = { error: reply.error || 'Could not read the file.' };
        continue;
      }
      const text = globalCheck.fileTextFromReply(reply.data);
      files[file.key] = text === null ? { error: 'The worker sent an unexpected reply.' } : { text };
    }
    const lists = host.getListsByIds(entry.lists.map((list) => list.id));
    entry.check = {
      ranAt: new Date().toISOString(),
      lists: lists.map((list) => list.name),
      ...globalCheck.buildCheck(files, lists, Array.isArray(entry.sentEmails) ? entry.sentEmails : null)
    };
    if (lists.length === 0) entry.check.note = 'The selected sub lists no longer exist, so nothing could be compared.';
    await host.log.upsert(entry);
    // The Proxies page keeps the proxy health from every check. It must never break a check.
    try { if (host.onCheck) host.onCheck(entry); } catch (error) { /* ignore */ }
    if (entry.workertag === viewTag) showCheck(entry);
    host.logChanged();
    return entry.check;
  } finally {
    current.checkBusy = false;
    renderJob(current);
  }
}

// ---------- after the action ----------

// Runs the step chosen for the action (entry.after) and saves its result in the log entry.
async function runAfter(entry) {
  const id = entry.after;
  if (!id || !afterActions.STEPS[id]) return null;
  const result = await afterActions.run(id, entry.workertag);
  entry.extras = { ...(entry.extras || {}), [id]: result };
  await host.log.upsert(entry);
  if (entry.workertag === viewTag) showExtras(entry);
  host.logChanged();
  return result;
}

let extrasBusy = false;
let extrasHandler = null;
let extrasEntry = null;
const TOP_KEY = 'remoteSpamTop';
let topCount = 10; // how many of the top rows are selected; 0 = all
try {
  const saved = Number(localStorage.getItem(TOP_KEY));
  if (afterActions.TOP_CHOICES.includes(saved)) topCount = saved;
} catch (error) { /* keep the default */ }

const topLabel = (value) => (value === 0 ? 'All' : `Top ${value}`);
const RECORD_FIELDS = ['email', 'password', 'proxy', 'proxy_port', 'backup_email', 'authontication_code', 'backup_code'];

// The selected top rows of a step result, and their records from the sub lists of the run (the raw text and the
// live check need the password, proxy and so on). Emails that are in no selected sub list are counted in "missing".
function topSelection(entry, step, result) {
  const rows = topCount === 0 ? result.rows : result.rows.slice(0, topCount);
  const lists = host.getListsByIds((entry.lists || []).map((list) => list.id));
  const byEmail = new Map();
  lists.forEach((list) => list.emails.forEach((record) => {
    const key = String(record.email || '').trim().toLowerCase();
    if (key && !byEmail.has(key)) byEmail.set(key, record);
  }));
  const seen = new Set();
  const records = [];
  let missing = 0;
  rows.forEach((values) => {
    const key = String(values[step.emailIndex] || '').trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const record = byEmail.get(key);
    if (!record) { missing += 1; return; }
    const copy = {};
    RECORD_FIELDS.forEach((field) => { copy[field] = String(record[field] || ''); });
    records.push(copy);
  });
  return { rows, records, missing };
}

// Shows the saved result of the step of a log entry. Hidden when the action has no such step.
function showExtras(entry) {
  const id = entry && entry.after;
  const step = id && afterActions.STEPS[id];
  if (!step) { ui.extrasPanel.hidden = true; extrasEntry = null; return; }
  extrasEntry = entry;
  const result = entry.extras && entry.extras[id];
  const usable = Boolean(result && !result.error && result.rows.length > 0);
  const selectable = typeof step.emailIndex === 'number';
  ui.extrasPanel.hidden = false;
  ui.extrasTitle.textContent = step.label;
  ui.extrasMeta.textContent = `${entry.actionName} (#${entry.actionNumber}) · Worker ${entry.workertag}${result ? ` · ${formatTime(result.ranAt)}` : ''}`;
  setMessage(ui.extrasMessage, '');
  ui.extrasSummary.textContent = '';
  ui.extrasSelection.textContent = '';
  ui.extrasTable.replaceChildren();
  ui.extrasRun.textContent = result ? 'Run again' : 'Run now';
  ui.extrasRun.disabled = extrasBusy;
  ui.extrasTopWrap.hidden = !selectable;
  ui.extrasLive.hidden = !selectable;
  ui.extrasTop.value = String(topCount);
  ui.extrasCopy.disabled = true;
  ui.extrasLive.disabled = true;
  let selection = null;

  if (!result) {
    ui.extrasSummary.textContent = 'This step has not run for this action yet.';
  } else if (result.error) {
    setMessage(ui.extrasMessage, `${step.label} failed: ${result.error}`, true);
  } else {
    const shown = result.rows.length;
    const more = result.total > shown ? ` Showing the first ${shown.toLocaleString()} of ${result.total.toLocaleString()}; the full result is saved on the worker.` : '';
    ui.extrasSummary.textContent = `${result.summary}.${more}`;
    selection = selectable ? topSelection(entry, step, result) : null;
    const head = el('thead');
    const headRow = el('tr');
    result.columns.forEach((column) => headRow.append(el('th', '', column)));
    head.append(headRow);
    const body = el('tbody');
    if (shown === 0) {
      const row = el('tr');
      const cell = el('td', 'ra-empty-cell', 'The worker returned no records.');
      cell.colSpan = result.columns.length;
      row.append(cell);
      body.append(row);
    }
    result.rows.forEach((values, index) => {
      const row = el('tr', selectable && topCount !== 0 && index >= topCount ? 'ra-row-outside' : '');
      values.forEach((value) => row.append(el('td', '', value === null || value === undefined ? '' : (typeof value === 'number' ? value.toLocaleString() : String(value)))));
      body.append(row);
    });
    ui.extrasTable.append(head, body);
    if (selection) {
      const found = selection.records.length;
      ui.extrasSelection.textContent = `${topLabel(topCount)} selected: ${plural(found, 'email')} found in the selected sub lists`
        + `${selection.missing ? `, ${plural(selection.missing, 'email')} not in them (left out)` : ''}. Copy raw text and Live check use these.`;
      ui.extrasCopy.disabled = found === 0;
      ui.extrasLive.disabled = found === 0;
    }
  }

  extrasHandler = {
    copy: async () => {
      if (!selection || selection.records.length === 0) return;
      await ipcRenderer.invoke('clipboard:write', dataUtils.formatRawCopyData(selection.records));
      ui.extrasCopy.textContent = 'Copied';
      setTimeout(() => { ui.extrasCopy.textContent = 'Copy raw text'; }, 1500);
      host.setStatus(`Copied ${plural(selection.records.length, 'record')} (${topLabel(topCount)} by spam count) as raw text.`);
    },
    live: () => liveCheck(entry, { label: `${step.label} · ${topLabel(topCount)}`, key: id }, { records: selection.records }),
    run: async () => {
      if (extrasBusy) return;
      extrasBusy = true;
      ui.extrasRun.disabled = true;
      ui.extrasRun.textContent = 'Running…';
      try {
        await runAfter(entry);
      } catch (error) {
        setMessage(ui.extrasMessage, error.message, true);
      } finally {
        extrasBusy = false;
        if (!ui.extrasPanel.hidden) { ui.extrasRun.disabled = false; ui.extrasRun.textContent = 'Run again'; }
      }
    }
  };
}

// Runs the global check for a saved log entry (used by the queue when the app was closed during a check).
function checkEntry(entry) {
  return runCheck({ entry, checkBusy: false });
}

function checkSection(file, data, entry) {
  const box = el('div', 'ra-check-section');
  const head = el('div', 'ra-check-head');
  const copy = el('button', 'button button-quiet', 'Copy raw text');
  copy.type = 'button';
  const live = el('button', 'button button-quiet', 'Live check');
  live.type = 'button';
  live.title = `Send these emails to the _MAILS file on ${entry.workertag} and run action ${LIVE_CHECK_ACTION}`;
  head.append(el('strong', '', file.label), el('span', 'ra-pill', String(data.count)), copy, live);
  box.append(head);

  if (data.error) {
    copy.disabled = true;
    live.disabled = true;
    box.append(el('p', 'ra-message is-error', `Could not read ${data.file}: ${data.error}`));
    return box;
  }
  if (data.count === 0) {
    copy.disabled = true;
    live.disabled = true;
    box.append(el('p', 'ra-hint', `None of ${entry.sentEmails ? 'the emails of this run' : "the selected sub lists' emails"} are in ${data.file}.`));
  } else {
    const text = globalCheck.rawText(data.records);
    box.append(el('pre', 'ra-raw', text));
    copy.addEventListener('click', async () => {
      await ipcRenderer.invoke('clipboard:write', text);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy raw text'; }, 1500);
      host.setStatus(`Copied ${plural(data.count, 'record')} (${file.label}) as raw text.`);
    });
    live.addEventListener('click', () => {
      liveCheck(entry, file, data).catch((error) => {
        if (entry.workertag === viewTag) setMessage(ui.jobMessage, error.message, true);
        host.setStatus(error.message, true);
      });
    });
  }
  if (data.notInListsCount > 0) {
    const where = entry.sentEmails ? 'not part of this run' : 'not in the selected sub lists';
    box.append(el('p', 'ra-hint', `${plural(data.notInListsCount, 'email')} in ${data.file} ${data.notInListsCount === 1 ? 'is' : 'are'} ${where}.`));
  }
  return box;
}

// "Live check": copies the emails of one check section to the _MAILS file on the worker and runs action 1
// from the action list. When action 1 is not in the list, the emails are only copied to _MAILS.
async function liveCheck(entry, file, data) {
  if (isActive(entry.workertag)) throw new Error(`An action is already running on ${entry.workertag}. Wait for it to finish before starting a live check.`);
  if (host.queueActive(entry.workertag)) throw new Error(`The action queue for ${entry.workertag} is active. Finish or cancel the queue before starting a live check.`);
  const records = Array.isArray(data.records) ? data.records.map((record) => ({ ...record })) : [];
  if (records.length === 0) throw new Error('There are no emails to send.');

  const workertag = entry.workertag;
  const target = host.getActions().find((action) => Number(action.number) === LIVE_CHECK_ACTION) || null;
  const loopsValue = Number(ui.loops.value);
  const loops = Number.isSafeInteger(loopsValue) && loopsValue >= 1 ? loopsValue : 1;
  const count = plural(records.length, 'email');

  const confirmed = await host.confirm({
    title: `Live check: ${file.label}`,
    message: target
      ? `Copy ${count} from "${file.label}" to the _MAILS file on ${workertag}, then run action ${target.number} (${target.name}) for ${plural(loops, 'loop')}. The loop count comes from "Loop times" in the form.`
      : `Copy ${count} from "${file.label}" to the _MAILS file on ${workertag}. Action ${LIVE_CHECK_ACTION} is not in your action list, so nothing is started. Add it with "Add action" if you want live check to run it.`,
    confirmLabel: target ? 'Copy and run' : 'Copy to _MAILS',
    kind: 'question'
  });
  if (!confirmed) return;
  if (isActive(workertag) || host.queueActive(workertag)) throw new Error('Another action started in the meantime, so the live check was not started.');

  if (!target) {
    const write = await ipcRenderer.invoke('remote:write-mails', { workertag, text: dataUtils.formatRawCopyData(records) });
    if (!write.ok) throw new Error(`Could not copy the emails to the worker. ${write.error || ''}`.trim());
    const message = `Copied ${count} (${file.label}) to _MAILS on ${workertag}. Action ${LIVE_CHECK_ACTION} is not in your action list, so it was not started.`;
    if (workertag === viewTag) setMessage(ui.jobMessage, message);
    host.setStatus(message);
    return;
  }

  const lists = host.getListsByIds(entry.lists.map((list) => list.id));
  const started = await launch({
    workertag,
    definition: target,
    action: Number(target.number),
    loops,
    lists: lists.length ? lists : entry.lists,
    records,
    restricted: true,
    liveCheck: { from: entry.id, file: file.key }
  });
  host.setStatus(`Live check started: ${count} (${file.label}) sent to _MAILS, action ${started.actionNumber} is running on ${workertag}.`);
  if (workertag === viewTag) ui.jobPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Shows the saved global check of a setup entry (used right after a run and from the action log).
// options.scroll === false keeps the page where it is.
function showCheck(entry, options) {
  showExtras(entry);
  ui.checkPanel.hidden = false;
  ui.checkMeta.textContent = `${entry.actionName} (#${entry.actionNumber}) · Worker ${entry.workertag} · ${formatTime(entry.finishedAt || entry.startedAt)} · ${String(entry.status || '').replace(/_/g, ' ')}`;
  ui.checkSections.replaceChildren();
  const check = entry.check;
  if (!check) {
    ui.checkSummary.textContent = 'No global check was saved for this action.';
    return;
  }
  const compared = check.lists && check.lists.length ? check.lists.join(', ') : 'the selected sub lists';
  const scope = entry.sentEmails ? ` Only the ${plural(entry.sentEmails.length, 'email')} sent in this run were compared.` : '';
  ui.checkSummary.textContent = `${check.note ? `${check.note} ` : ''}Compared with ${compared}.${scope} Checked ${formatTime(check.ranAt)}. ${globalCheck.summarize(check)}.`;
  ui.checkSections.append(raUi.checkTabs(globalCheck.CHECK_FILES.filter((file) => check[file.key])
    .map((file) => ({ label: file.label, data: check[file.key], box: checkSection(file, check[file.key], entry) }))));
  if (!options || options.scroll !== false) ui.checkPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- job panel ----------

function extractLog(data) {
  if (!data || typeof data !== 'object') return [];
  for (const key of LOG_KEYS) {
    const value = data[key];
    if (Array.isArray(value)) return value.map((line) => (typeof line === 'string' ? line : JSON.stringify(line)));
    if (typeof value === 'string' && value) return value.split(/\r?\n/);
  }
  return [];
}

const hasValue = (value) => value !== undefined && value !== null && value !== '';

function pick(data, keys) {
  for (const key of keys) {
    if (hasValue(data[key])) return data[key];
  }
  return undefined;
}

function formatValue(value) {
  if (!hasValue(value)) return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.map(formatValue).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    return Object.entries(value)
      .filter(([, item]) => hasValue(item) && typeof item !== 'object')
      .map(([key, item]) => `${key}: ${item}`)
      .join(', ');
  }
  return String(value);
}

// A few facts about the job, taken from whatever fields the worker sent. Fields it did not send are left out.
function renderDetails(item) {
  ui.details.replaceChildren();
  if (!item) return;
  const data = item.data || {};
  const entry = item.entry;
  const rows = [];
  const add = (labelText, value, isDate) => {
    const text = formatValue(value);
    if (text) rows.push([labelText, isDate ? formatTime(text) : text]);
  };
  add('Process ID', pick(data, ['pid']));
  const resolved = pick(data, ['resolvedAction', 'action']);
  add('Action number', hasValue(resolved) ? resolved : entry.actionNumber);
  const loop = pick(data, ['currentLoop', 'loop', 'loopIndex']);
  add('Loops', hasValue(loop) ? `${loop} of ${entry.loops}` : plural(entry.loops, 'loop'));
  add('Chrome', pick(data, ['chrome', 'chromeProcess', 'chromeState', 'chromeStatus']));
  add('Started on worker', pick(data, ['startedAt', 'createdAt', 'startTime']), true);
  add('Finished on worker', pick(data, ['finishedAt', 'endedAt', 'endTime']), true);
  add('Exit code', pick(data, ['exitCode']));
  add('Worker message', pick(data, ['message', 'error']));
  add('Log file', pick(data, ['logFile']));
  rows.forEach(([labelText, value]) => ui.details.append(el('dt', '', labelText), el('dd', '', value)));
}

// "Running for 3m 12s · updated 2s ago · next refresh in 3s"
function renderRefresh() {
  if (!ui.refresh) return;
  const item = viewJob();
  if (!item) {
    ui.refresh.textContent = '';
    return;
  }
  const parts = [];
  const started = Date.parse(item.entry.startedAt);
  const ended = item.live ? Date.now() : Date.parse(item.entry.finishedAt || '');
  if (!Number.isNaN(started)) {
    parts.push(`${item.live ? 'Running for' : 'Ran for'} ${duration((Number.isNaN(ended) ? Date.now() : ended) - started)}`);
  }
  if (item.live) {
    if (item.refreshing) {
      parts.push('refreshing…');
    } else {
      if (item.lastUpdateAt) parts.push(`updated ${Math.max(0, Math.round((Date.now() - item.lastUpdateAt) / 1000))}s ago`);
      if (item.nextPollAt) parts.push(`next refresh in ${Math.max(0, Math.ceil((item.nextPollAt - Date.now()) / 1000))}s`);
    }
  } else {
    parts.push('not refreshing');
  }
  ui.refresh.textContent = parts.join(' · ');
}

// Redraws the panel for the shown worker. Called with the job that changed: other workers' jobs do not touch it.
function renderJob(changed) {
  host.refreshStart();
  const job = viewJob();
  if (changed && changed !== job) return;
  ui.jobPanel.hidden = !job;
  if (!job) {
    renderRefresh();
    return;
  }
  const entry = job.entry;
  const queueNote = entry.queueId ? ` · queue step ${entry.queueStep || '?'} of ${entry.queueTotal || '?'}` : '';
  ui.jobTitle.textContent = `${entry.actionName} (#${entry.actionNumber})`;
  ui.jobMeta.textContent = `Worker ${entry.workertag} · Job ${shortId(entry.jobId)}${queueNote} · ${job.live ? 'updates every 5 seconds' : 'stopped'}`;
  ui.jobStatus.replaceChildren(el('span', `ra-pill ra-pill-${job.status}`, job.status.replace(/_/g, ' ')));
  ui.cancelBtn.hidden = !(job.live && job.status !== 'cancelling');
  ui.cancelBtn.disabled = job.cancelBusy;
  ui.checkBtn.hidden = job.live;
  ui.checkBtn.disabled = job.checkBusy;
  ui.checkBtn.textContent = job.checkBusy ? 'Checking…' : 'Run global check';
  if (job.lastError) setMessage(ui.jobMessage, job.lastError, true);
  else if (ui.jobMessage.classList.contains('is-error')) setMessage(ui.jobMessage, '');

  const lines = extractLog(job.data);
  ui.log.textContent = lines.length ? lines.join('\n') : (job.data ? 'No log lines yet.' : 'Waiting for the first status from the worker…');
  ui.log.scrollTop = ui.log.scrollHeight;
  ui.raw.textContent = job.data ? JSON.stringify(job.data, null, 2).slice(0, 6000) : '';
  renderDetails(job);
  renderRefresh();
}

// The log lines of the job running on a worker, as last polled.
const logLines = (tag) => (jobs.get(tag) ? extractLog(jobs.get(tag).data) : []);

module.exports = { logLines,
  init, bind, applyDefinition, start, launch, resume, isActive, runningActionNumber,
  setView, showCheck, checkEntry, cancelActive, setFinishedHandler, LIVE_CHECK_ACTION
};
