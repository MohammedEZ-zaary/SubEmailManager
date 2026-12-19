// Custom actions in Remote Actions (the worker's SETUP_N8 runner).
// Flow: send the selected sub lists to the worker's mail file (POST /files-Writer) -> POST /api/run-setup ->
//       poll GET /api/run-setup/{id} every 5 seconds -> when it finishes, run the global check
//       (read BadProxy / NotOk / OK, compare with the selected sub lists) -> save the run in the action log.
// remoteActions.js owns the page; it passes in the shared helpers through init().

const { ipcRenderer } = require('electron');
const dataUtils = require('./data-utils');
const globalCheck = require('./globalCheck');

const POLL_MS = 5000;
const LOG_LINES = 100;
const STORAGE_KEY = 'remoteActiveSetupJob';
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

function setMessage(node, text, isError) {
  node.textContent = text || '';
  node.classList.toggle('is-error', Boolean(isError));
}

function init(hostApi) {
  host = hostApi;
}

function bind() {
  const ids = {
    number: 'raSetupNumber', numberHint: 'raSetupNumberHint', name: 'raSetupName', loops: 'raSetupLoops',
    jobPanel: 'raSetupJobPanel', jobTitle: 'raSetupJobTitle', jobMeta: 'raSetupJobMeta',
    jobStatus: 'raSetupJobStatus', cancelBtn: 'raSetupCancelBtn', checkBtn: 'raSetupCheckBtn',
    jobMessage: 'raSetupJobMessage', log: 'raSetupLog', raw: 'raSetupRaw', checkPanel: 'raCheckPanel',
    checkMeta: 'raCheckMeta', checkSummary: 'raCheckSummary', checkSections: 'raCheckSections'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = document.getElementById(id); });
  ui.number.addEventListener('input', updateNumberHint);
  ui.cancelBtn.addEventListener('click', cancelJob);
  ui.checkBtn.addEventListener('click', () => { if (job) runCheck(job).catch(() => {}); });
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

// params: { workertag, lists, records } (the common choices made in remoteActions.js). Returns true when started.
async function start({ workertag, lists, records }) {
  if (!definition) throw new Error('Choose an action first.');
  const action = readInt(ui.number, 'Action number');
  const loops = readInt(ui.loops, 'Loop times');
  const sameAsSaved = action === Number(definition.number);

  startBusy = true;
  host.refreshStart();
  try {
    // The selected sub lists always go to the worker's mail file first (the action works on that file).
    host.setFormMessage(`Sending ${plural(records.length, 'email')} to the mail file on ${workertag}…`);
    const write = await ipcRenderer.invoke('remote:write-mails', { workertag, text: dataUtils.formatRawCopyData(records) });
    if (!write.ok) throw new Error(`Could not send the emails to the worker, so the action was not started. ${write.error || ''}`.trim());
    host.setFormMessage('Starting the action on the worker…');
    const run = await ipcRenderer.invoke('remote:setup-run', {
      workertag, action, loops,
      actionName: sameAsSaved ? definition.name : '',
      requireNameMatch: sameAsSaved
    });
    if (!run.ok || !run.data || !run.data.jobId) {
      throw new Error(run.error || 'The worker did not start the action.');
    }

    const entry = {
      id: globalThis.crypto.randomUUID(),
      kind: 'setup',
      actionNumber: action,
      actionName: sameAsSaved ? definition.name : `${definition.name} (number changed)`,
      workertag,
      loops,
      jobId: run.data.jobId,
      status: run.data.status || 'running',
      startedAt: new Date().toISOString(),
      lists: lists.map((list) => ({ id: list.id, name: list.name, tag: list.tag })),
      emailCount: records.length
    };
    await host.log.upsert(entry);
    attach(entry);
    host.setFormMessage(`Action started on ${workertag} (job ${shortId(entry.jobId)}).`);
    return true;
  } finally {
    startBusy = false;
    host.refreshStart();
  }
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
  if (!entry || entry.kind !== 'setup' || TERMINAL.has(entry.status) && entry.finishedAt) {
    try { localStorage.removeItem(STORAGE_KEY); } catch (error) { /* ignore */ }
    return;
  }
  attach(entry);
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
    const reply = await ipcRenderer.invoke('remote:setup-status', {
      workertag: current.entry.workertag, jobId: current.entry.jobId, tail: LOG_LINES
    });
    if (token !== pollToken || current !== job) return;

if (reply.ok && reply.data) {
  // The worker answers { ok, job: { id, status, ... } }; older replies had the fields at the top level.
  const info = reply.data.job && typeof reply.data.job === 'object' ? reply.data.job : reply.data;
  current.data = { ...reply.data, ...info };
  current.status = String(info.status || current.status);
  current.lastError = '';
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
    pollTimer = setTimeout(tick, POLL_MS);
  };
  tick();
}

async function cancelJob() {
  if (!job || !job.live || cancelBusy) return;
  const confirmed = await host.confirm({
    title: 'Cancel this action?',
    message: 'The worker stops the action and stops waiting for Chrome to close.',
    confirmLabel: 'Cancel action',
    cancelLabel: 'Keep running',
    kind: 'danger',
    danger: true
  });
  if (!confirmed || !job || !job.live) return;
  cancelBusy = true;
  renderJob();
  const reply = await ipcRenderer.invoke('remote:setup-cancel', { workertag: job.entry.workertag, jobId: job.entry.jobId });
  cancelBusy = false;
  if (reply.ok) {
    job.status = 'cancelling';
    setMessage(ui.jobMessage, 'Cancellation requested.');
  } else {
    setMessage(ui.jobMessage, reply.error || 'Could not cancel the action.', true);
  }
  renderJob();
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

  const name = `${entry.actionName} (#${entry.actionNumber})`;
  if (current.status === 'finished') {
    let body = `Worker ${entry.workertag}`;
    try {
      const check = await runCheck(current);
      if (check) body += ` · ${globalCheck.summarize(check)}`;
    } catch (error) {
      body += ' · the global check failed';
      setMessage(ui.jobMessage, `Global check failed: ${error.message}`, true);
    }
    host.notify(`Action finished: ${name}`, body);
    host.setStatus(`Action finished: ${name}.`);
  } else {
    const label = current.status.replace(/_/g, ' ');
    host.notify(`Action ${label}: ${name}`, `Worker ${entry.workertag}`);
    host.setStatus(`Action ${label}: ${name}.`, current.status !== 'cancelled');
  }
  host.logChanged();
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
      ...globalCheck.buildCheck(files, lists)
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

function checkSection(file, data) {
  const box = el('div', 'ra-check-section');
  const head = el('div', 'ra-check-head');
  const copy = el('button', 'button button-quiet', 'Copy raw text');
  copy.type = 'button';
  head.append(el('strong', '', file.label), el('span', 'ra-pill', String(data.count)), copy);
  box.append(head);

  if (data.error) {
    copy.disabled = true;
    box.append(el('p', 'ra-message is-error', `Could not read ${data.file}: ${data.error}`));
    return box;
  }
  if (data.count === 0) {
    copy.disabled = true;
    box.append(el('p', 'ra-hint', `None of the selected sub lists' emails are in ${data.file}.`));
  } else {
    const text = globalCheck.rawText(data.records);
    box.append(el('pre', 'ra-raw', text));
    copy.addEventListener('click', async () => {
      await ipcRenderer.invoke('clipboard:write', text);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy raw text'; }, 1500);
      host.setStatus(`Copied ${plural(data.count, 'record')} (${file.label}) as raw text.`);
    });
  }
  if (data.notInListsCount > 0) {
    box.append(el('p', 'ra-hint', `${plural(data.notInListsCount, 'email')} in ${data.file} ${data.notInListsCount === 1 ? 'is' : 'are'} not in the selected sub lists.`));
  }
  return box;
}

// Shows the saved global check of a setup entry (used right after a run and from the action log).
function showCheck(entry) {
  ui.checkPanel.hidden = false;
  ui.checkMeta.textContent = `${entry.actionName} (#${entry.actionNumber}) · Worker ${entry.workertag} · ${formatTime(entry.finishedAt || entry.startedAt)} · ${String(entry.status || '').replace(/_/g, ' ')}`;
  ui.checkSections.replaceChildren();
  const check = entry.check;
  if (!check) {
    ui.checkSummary.textContent = 'No global check was saved for this action.';
    return;
  }
  const compared = check.lists && check.lists.length ? check.lists.join(', ') : 'the selected sub lists';
  ui.checkSummary.textContent = `${check.note ? `${check.note} ` : ''}Compared with ${compared}. Checked ${formatTime(check.ranAt)}. ${globalCheck.summarize(check)}.`;
  globalCheck.CHECK_FILES.forEach((file) => {
    if (check[file.key]) ui.checkSections.append(checkSection(file, check[file.key]));
  });
  ui.checkPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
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

function renderJob() {
  host.refreshStart();
  ui.jobPanel.hidden = !job;
  if (!job) return;
  const entry = job.entry;
  ui.jobTitle.textContent = `${entry.actionName} (#${entry.actionNumber})`;
  ui.jobMeta.textContent = `Worker ${entry.workertag} · Job ${shortId(entry.jobId)} · ${plural(entry.loops, 'loop')} · ${job.live ? 'updates every 5 seconds' : 'stopped'}`;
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
}

module.exports = { init, bind, applyDefinition, start, resume, isActive, showCheck };
