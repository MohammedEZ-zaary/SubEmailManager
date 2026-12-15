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

const POLL_MS = 5000;
const MAX_RESULT_ROWS = 300;
const STORAGE_KEY = 'remoteActiveJob';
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
    historyBtn: 'raHistoryBtn', historyMessage: 'raHistoryMessage', history: 'raHistory'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = document.getElementById(id); });

  ui.worker.addEventListener('change', () => {
    renderWorkerHint();
    renderWarning();
    loadHistory();
  });
  ui.lists.addEventListener('change', (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== 'checkbox') return;
    if (box.checked) selectedListIds.add(box.value);
    else selectedListIds.delete(box.value);
    renderWarning();
  });
  ui.groupSize.addEventListener('input', renderWarning);
  ui.startBtn.addEventListener('click', startJob);
  ui.cancelBtn.addEventListener('click', cancelJob);
  ui.historyBtn.addEventListener('click', loadHistory);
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
  renderWorkerHint(reply.ok ? '' : reply.error);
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

function renderLists() {
  const lists = ctx.getLists();
  selectedListIds = new Set([...selectedListIds].filter((id) => lists.some((list) => list.id === id)));
  ui.lists.replaceChildren();
  if (lists.length === 0) {
    ui.lists.append(el('p', 'ra-empty', 'No sub lists yet. Create one in the Main section.'));
    return;
  }
  lists.forEach((list) => {
    const row = el('label', 'ra-list-row');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = list.id;
    box.checked = selectedListIds.has(list.id);
    const name = el('span', 'ra-list-name', list.name || 'Untitled list');
    const tag = el('span', 'ra-tag', list.tag ? list.tag : 'no tag');
    if (!list.tag) tag.classList.add('is-empty');
    const count = el('span', 'ra-list-count', `${list.emails.length} email${list.emails.length === 1 ? '' : 's'}`);
    row.append(box, name, tag, count);
    ui.lists.append(row);
  });
}

function selectedLists() {
  return ctx.getLists().filter((list) => selectedListIds.has(list.id));
}

function collectEmails(lists) {
  const seen = new Set();
  const emails = [];
  lists.forEach((list) => list.emails.forEach((record) => {
    const email = String(record && record.email || '').trim();
    const key = email.toLowerCase();
    if (!email || /[\r\n]/.test(email) || seen.has(key)) return;
    seen.add(key);
    emails.push(email);
  }));
  return emails;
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

    const wrong = tagMismatches(lists, workertag);
    if (wrong.length > 0) {
      const proceed = await ctx.confirm({
        title: 'Different tag',
        message: `${wrong.map((list) => mismatchText(list, workertag)).join(' ')} Start the job anyway?`,
        confirmLabel: 'Start anyway',
        kind: 'danger'
      });
      if (!proceed) return;
    }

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
      attachJob(workertag, reply.data.jobId, { status: reply.data.status || 'queued' });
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

function attachJob(workertag, jobId, snapshot) {
  job = { workertag, jobId, snapshot, live: true, lastError: '' };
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
  loadHistory();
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
  ui.startBtn.disabled = startBusy || isLive();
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
}

// Called every time the Remote Actions tab is opened.
async function show() {
  const firstTime = !mounted;
  if (firstTime) {
    try {
      loadPage();
      bind();
      mounted = true;
    } catch (error) {
      ctx.container.textContent = `Remote Actions could not be loaded: ${error.message}`;
      return;
    }
  }
  await loadServers();
  renderLists();
  renderWarning();
  renderJob();
  if (firstTime) resumeStoredJob();
  loadHistory();
}

module.exports = { init, show };
