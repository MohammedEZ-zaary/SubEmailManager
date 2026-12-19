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

const POLL_MS = 5000;
const LOG_LINES = 100;
const STORAGE_KEY = 'remoteActiveSetupJob';
const LIVE_CHECK_ACTION = 17; // "Live check" runs this action number from the action list
const TERMINAL = new Set(['finished', 'cancelled', 'failed', 'prompt_timeout']);
const LOG_KEYS = ['log', 'logs', 'logTail', 'tail', 'lines', 'progress', 'progressLog', 'output'];

let host = null;
const ui = {};
let definition = null; // the action card that is selected
let job = null;        // { entry, live, status, data, lastError }
let pollTimer = null;
let pollToken = 0;
let startBusy = false;
let cancelBusy = false;
let checkBusy = false;
let refreshing = false; // a status request is on its way
let lastUpdateAt = 0;   // when the worker last answered
let nextPollAt = 0;     // when the next status request is due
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
    checkMeta: 'raCheckMeta', checkSummary: 'raCheckSummary', checkSections: 'raCheckSections'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = document.getElementById(id); });
  ui.number.addEventListener('input', updateNumberHint);
  ui.cancelBtn.addEventListener('click', cancelJob);
  ui.checkBtn.addEventListener('click', () => { if (job) runCheck(job).catch(() => {}); });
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

const isActive = () => startBusy || Boolean(job && job.live);

// The number of the action that is running now, or null.
const runningActionNumber = () => (job && job.live ? Number(job.entry.actionNumber) : null);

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

  startBusy = true;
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
    await host.log.upsert(entry);
    attach(entry);
    host.setFormMessage(`Action started on ${workertag} (job ${shortId(entry.jobId)}).`);
    return entry;
  } finally {
    startBusy = false;
    host.refreshStart();
  }
}

// The queue (remoteQueue.js) registers a function that is called once a queue run has its final status and
// its global check. It receives the saved log entry.
function setFinishedHandler(handler) {
  finishedHandler = typeof handler === 'function' ? handler : null;
}

// ---------- tracking ----------

function storeJob() {
  try {
    if (job && job.live) localStorage.setItem(STORAGE_KEY, JSON.stringify({ logId: job.entry.id }));
    else localStorage.removeItem(STORAGE_KEY);
  } catch (error) { /* storage is only a convenience */ }
}

function attach(entry) {
  stopPolling();
  ui.checkPanel.hidden = true;
  job = { entry, live: true, status: entry.status || 'running', data: null, lastError: '' };
  lastUpdateAt = 0;
  nextPollAt = 0;
  storeJob();
  renderJob();
  startPolling();
}

// Called once after the page is built: continue a job that was running when the app was closed.
function resume() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (error) { stored = null; }
  if (!stored || !stored.logId) return;
  const entry = host.log.get(stored.logId);
  if (!entry || entry.kind !== 'setup' || (TERMINAL.has(entry.status) && entry.finishedAt)) {
    try { localStorage.removeItem(STORAGE_KEY); } catch (error) { /* ignore */ }
    return;
  }
  attach(entry);
}

function stopPolling() {
  pollToken += 1;
  clearTimeout(pollTimer);
  pollTimer = null;
  refreshing = false;
}

// Asks the worker for the job status now, then again every 5 seconds until the job has a final status.
function startPolling() {
  stopPolling();
  const token = pollToken;
  const tick = async () => {
    const current = job;
    if (token !== pollToken || !current) return;
    refreshing = true;
    renderRefresh();
    const reply = await ipcRenderer.invoke('remote:setup-status', {
      workertag: current.entry.workertag, jobId: current.entry.jobId, tail: LOG_LINES
    });
    if (token !== pollToken || current !== job) return;
    refreshing = false;

    if (reply.ok && reply.data) {
      const info = unwrapJob(reply.data);
      current.data = info;
      current.status = String(info.status || current.status);
      current.lastError = '';
      lastUpdateAt = Date.now();
      renderJob();
      if (TERMINAL.has(current.status)) {
        finish(current).catch((error) => host.setStatus(`Could not finish the action log: ${error.message}`, true));
        return;
      }
    } else if (reply.status === 404) {
      current.live = false;
      current.lastError = 'The worker does not know this job any more.';
      storeJob();
      renderJob();
      return;
    } else {
      current.lastError = `${reply.error || 'No answer from the worker.'} Trying again in ${POLL_MS / 1000} seconds.`;
      renderJob();
    }
    nextPollAt = Date.now() + POLL_MS;
    renderRefresh();
    pollTimer = setTimeout(tick, POLL_MS);
  };
  tick();
}

// Asks the worker to stop the running action (no question asked: callers ask first). True when it was requested.
async function cancelActive() {
  if (!job || !job.live || cancelBusy) return false;
  cancelBusy = true;
  renderJob();
  const reply = await ipcRenderer.invoke('remote:setup-cancel', { workertag: job.entry.workertag, jobId: job.entry.jobId });
  cancelBusy = false;
  if (!job) return false;
  if (reply.ok) {
    job.status = 'cancelling';
    setMessage(ui.jobMessage, 'Cancellation requested.');
  } else {
    setMessage(ui.jobMessage, reply.error || 'Could not cancel the action.', true);
  }
  renderJob();
  return Boolean(reply.ok);
}

async function cancelJob() {
  if (!job || !job.live || cancelBusy) return;
  const inQueue = Boolean(job.entry.queueId);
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
  if (!confirmed || !job || !job.live) return;
  await cancelActive();
}

// The action reached a final status: save it in the log, run the global check, tell the user.
async function finish(current) {
  current.live = false;
  const entry = current.entry;
  entry.status = current.status;
  entry.finishedAt = new Date().toISOString();
  entry.logTail = extractLog(current.data).slice(-LOG_LINES);
  storeJob();
  renderJob();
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
      setMessage(ui.jobMessage, `Global check failed: ${error.message}`, true);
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
  if (checkBusy) return null;
  checkBusy = true;
  renderJob();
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
    showCheck(entry);
    host.logChanged();
    return entry.check;
  } finally {
    checkBusy = false;
    renderJob();
  }
}

// Runs the global check for a saved log entry (used by the queue when the app was closed during a check).
function checkEntry(entry) {
  return runCheck({ entry });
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
        setMessage(ui.jobMessage, error.message, true);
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

// "Live check": copies the emails of one check section to the _MAILS file on the worker and runs action 17
// from the action list. When action 17 is not in the list, the emails are only copied to _MAILS.
async function liveCheck(entry, file, data) {
  if (isActive()) throw new Error('An action is already running. Wait for it to finish before starting a live check.');
  if (host.queueActive()) throw new Error('The action queue is active. Finish or cancel the queue before starting a live check.');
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
  if (isActive() || host.queueActive()) throw new Error('Another action started in the meantime, so the live check was not started.');

  if (!target) {
    const write = await ipcRenderer.invoke('remote:write-mails', { workertag, text: dataUtils.formatRawCopyData(records) });
    if (!write.ok) throw new Error(`Could not copy the emails to the worker. ${write.error || ''}`.trim());
    const message = `Copied ${count} (${file.label}) to _MAILS on ${workertag}. Action ${LIVE_CHECK_ACTION} is not in your action list, so it was not started.`;
    setMessage(ui.jobMessage, message);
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
  ui.jobPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Shows the saved global check of a setup entry (used right after a run and from the action log).
// options.scroll === false keeps the page where it is.
function showCheck(entry, options) {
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
  globalCheck.CHECK_FILES.forEach((file) => {
    if (check[file.key]) ui.checkSections.append(checkSection(file, check[file.key], entry));
  });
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
function renderDetails() {
  ui.details.replaceChildren();
  if (!job) return;
  const data = job.data || {};
  const entry = job.entry;
  const rows = [];
  const add = (label, value, isDate) => {
    const text = formatValue(value);
    if (text) rows.push([label, isDate ? formatTime(text) : text]);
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
  rows.forEach(([label, value]) => ui.details.append(el('dt', '', label), el('dd', '', value)));
}

// "Running for 3m 12s · updated 2s ago · next refresh in 3s"
function renderRefresh() {
  if (!ui.refresh) return;
  if (!job) {
    ui.refresh.textContent = '';
    return;
  }
  const parts = [];
  const started = Date.parse(job.entry.startedAt);
  const ended = job.live ? Date.now() : Date.parse(job.entry.finishedAt || '');
  if (!Number.isNaN(started)) {
    parts.push(`${job.live ? 'Running for' : 'Ran for'} ${duration((Number.isNaN(ended) ? Date.now() : ended) - started)}`);
  }
  if (job.live) {
    if (refreshing) {
      parts.push('refreshing…');
    } else {
      if (lastUpdateAt) parts.push(`updated ${Math.max(0, Math.round((Date.now() - lastUpdateAt) / 1000))}s ago`);
      if (nextPollAt) parts.push(`next refresh in ${Math.max(0, Math.ceil((nextPollAt - Date.now()) / 1000))}s`);
    }
  } else {
    parts.push('not refreshing');
  }
  ui.refresh.textContent = parts.join(' · ');
}

function renderJob() {
  host.refreshStart();
  ui.jobPanel.hidden = !job;
  if (!job) return;
  const entry = job.entry;
  const queueNote = entry.queueId ? ` · queue step ${entry.queueStep || '?'} of ${entry.queueTotal || '?'}` : '';
  ui.jobTitle.textContent = `${entry.actionName} (#${entry.actionNumber})`;
  ui.jobMeta.textContent = `Worker ${entry.workertag} · Job ${shortId(entry.jobId)}${queueNote} · ${job.live ? 'updates every 5 seconds' : 'stopped'}`;
  ui.jobStatus.replaceChildren(el('span', `ra-pill ra-pill-${job.status}`, job.status.replace(/_/g, ' ')));
  ui.cancelBtn.hidden = !(job.live && job.status !== 'cancelling');
  ui.cancelBtn.disabled = cancelBusy;
  ui.checkBtn.hidden = job.live;
  ui.checkBtn.disabled = checkBusy;
  ui.checkBtn.textContent = checkBusy ? 'Checking…' : 'Run global check';
  if (job.lastError) setMessage(ui.jobMessage, job.lastError, true);
  else if (ui.jobMessage.classList.contains('is-error')) setMessage(ui.jobMessage, '');

  const lines = extractLog(job.data);
  ui.log.textContent = lines.length ? lines.join('\n') : (job.data ? 'No log lines yet.' : 'Waiting for the first status from the worker…');
  ui.log.scrollTop = ui.log.scrollHeight;
  ui.raw.textContent = job.data ? JSON.stringify(job.data, null, 2).slice(0, 6000) : '';
  renderDetails();
  renderRefresh();
}

module.exports = {
  init, bind, applyDefinition, start, launch, resume, isActive, runningActionNumber,
  showCheck, checkEntry, cancelActive, setFinishedHandler, LIVE_CHECK_ACTION
};
