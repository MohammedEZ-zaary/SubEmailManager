// Action queue for Remote Actions: run several custom actions one after another on one worker.
//
// Every step is a normal action run (remoteSetupAction.launch): the emails go to the worker's _MAILS file, the
// action runs, the status is polled, the global check runs. When a step is done:
//   - nothing in "Not OK" and "Bad proxy" (and both files were read)  -> the next action starts by itself
//   - something in "Not OK" or "Bad proxy"                            -> the queue PAUSES, the user is notified
//     and picks: ignore and continue / remove the Bad proxy emails / remove the Not OK emails / remove both
//     (removed emails are left out of _MAILS for the next actions) / cancel the whole queue
//   - the last action finished                                        -> the queue is done
//   - a step is cancelled, fails or times out                         -> the queue stops
// The queue state is kept in localStorage while it is active, so it continues after the app is restarted.

const globalCheck = require('./globalCheck');
const notifications = require('./notifications');
const setup = require('./remoteSetupAction');

const STATE_KEY = 'remoteQueueState';
const DRAFT_KEY = 'remoteQueueDraft';
const ACTIVE = new Set(['starting', 'running', 'waiting']);

let host = null;
const ui = {};
let draft = [];          // the queue being built: [{ actionId, number, name, loops }]
let state = null;        // the queue that runs (or ran): see start()
let decisionBusy = false;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const lower = (value) => String(value || '').trim().toLowerCase();
const isActive = () => Boolean(state && ACTIVE.has(state.phase));

function setMessage(text, isError) {
  if (!ui.message) return;
  ui.message.textContent = text || '';
  ui.message.classList.toggle('is-error', Boolean(isError));
}

// ---------- saving ----------

function saveState() {
  try {
    if (state && ACTIVE.has(state.phase)) localStorage.setItem(STATE_KEY, JSON.stringify(state));
    else localStorage.removeItem(STATE_KEY);
  } catch (error) { /* storage is only a convenience */ }
}

function saveDraft() {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch (error) { /* ignore */ }
}

function loadDraft() {
  try {
    const parsed = JSON.parse(localStorage.getItem(DRAFT_KEY) || '[]');
    draft = (Array.isArray(parsed) ? parsed : [])
      .filter((item) => item && Number.isSafeInteger(Number(item.number)) && item.name && Number(item.loops) >= 1)
      .map((item) => ({ actionId: String(item.actionId || ''), number: Number(item.number), name: String(item.name), loops: Number(item.loops) }));
  } catch (error) {
    draft = [];
  }
}

// ---------- setup ----------

// hostApi: confirm, setStatus, notify, getActions, getWorker, getSelectedLists, collectRecords, getListsByIds,
//          confirmMismatch, refreshStart, showCheck, log
function init(hostApi) {
  host = hostApi;
  setup.setFinishedHandler(onStepEnded);
  loadDraft();
}

function bind() {
  const ids = {
    action: 'raQueueAction', loops: 'raQueueLoops', addBtn: 'raQueueAddBtn', table: 'raQueueTable',
    startBtn: 'raQueueStartBtn', clearBtn: 'raQueueClearBtn', cancelBtn: 'raQueueCancelBtn',
    status: 'raQueueStatus', message: 'raQueueMessage', decision: 'raQueueDecision',
    decisionTitle: 'raQueueDecisionTitle', decisionBody: 'raQueueDecisionBody', decisionButtons: 'raQueueDecisionButtons'
  };
  Object.entries(ids).forEach(([key, id]) => { ui[key] = document.getElementById(id); });
  ui.addBtn.addEventListener('click', addItem);
  ui.startBtn.addEventListener('click', () => { start().catch((error) => setMessage(error.message, true)); });
  ui.cancelBtn.addEventListener('click', () => { cancel().catch((error) => setMessage(error.message, true)); });
  ui.clearBtn.addEventListener('click', clearAll);
  refresh();
}

// Fills the action picker from the action list. Called whenever the list changes.
function refresh() {
  if (!ui.action) return;
  const previous = ui.action.value;
  const actions = host.getActions();
  ui.action.replaceChildren();
  if (actions.length === 0) {
    const option = el('option', '', 'No actions yet');
    option.value = '';
    ui.action.append(option);
  } else {
    actions.forEach((action) => {
      const option = el('option', '', `${action.name} (#${action.number})`);
      option.value = action.id;
      ui.action.append(option);
    });
    if (actions.some((action) => action.id === previous)) ui.action.value = previous;
  }
  render();
}

// ---------- building the queue ----------

function addItem() {
  if (state) return;
  const action = host.getActions().find((item) => item.id === ui.action.value);
  if (!action) {
    setMessage('Choose an action to add. Add actions with "Add action" at the top of the page.', true);
    return;
  }
  const loops = Number(ui.loops.value);
  if (!Number.isSafeInteger(loops) || loops < 1) {
    setMessage('Loop times must be a whole number of 1 or more.', true);
    return;
  }
  draft.push({ actionId: action.id, number: action.number, name: action.name, loops });
  saveDraft();
  setMessage('');
  render();
}

function moveItem(index, step) {
  const target = index + step;
  if (state || target < 0 || target >= draft.length) return;
  [draft[index], draft[target]] = [draft[target], draft[index]];
  saveDraft();
  render();
}

function removeItem(index) {
  if (state) return;
  draft.splice(index, 1);
  saveDraft();
  render();
}

function clearAll() {
  if (isActive()) return;
  if (state) {
    state = null; // "Close result"
  } else {
    draft = [];
    saveDraft();
  }
  setMessage('');
  render();
}

// ---------- running ----------

async function start() {
  if (isActive()) return;
  if (setup.isActive()) {
    setMessage('An action is already running. Wait for it to finish before starting a queue.', true);
    return;
  }
  setMessage('');
  if (draft.length === 0) throw new Error('Add at least one action to the queue.');
  const workertag = host.getWorker();
  if (!workertag) throw new Error('Choose a worker tag above. Add one in Settings > Remote Server Settings if the list is empty.');
  const lists = host.getSelectedLists();
  if (lists.length === 0) throw new Error('Tick at least one sub list above.');
  if (host.collectRecords(lists).length === 0) throw new Error('The selected sub lists have no email addresses.');
  if (!(await host.confirmMismatch(lists, workertag))) return;

  state = {
    id: globalThis.crypto.randomUUID(),
    workertag,
    listIds: lists.map((list) => list.id),
    items: draft.map((item) => ({ ...item })),
    index: 0,
    removed: [],          // emails (lower case) taken out of _MAILS by the user's decisions
    steps: [],            // one result per step that has run
    phase: 'starting',    // starting | running | waiting | done | cancelled | failed
    cancelRequested: false,
    currentLogId: '',
    waitingLogId: '',
    startedAt: new Date().toISOString()
  };
  saveState();
  render();
  host.setStatus(`Queue started: ${plural(state.items.length, 'action')} on ${workertag}.`);
  await runStep();
}

// Sends the emails (minus the removed ones) to _MAILS and starts the action of the current step.
async function runStep() {
  const current = state;
  const item = current.items[current.index];
  try {
    const lists = host.getListsByIds(current.listIds);
    const removed = new Set(current.removed);
    const records = host.collectRecords(lists).filter((record) => !removed.has(lower(record.email)));
    if (lists.length === 0) throw new Error('The sub lists of this queue no longer exist.');
    if (records.length === 0) throw new Error('There are no emails left to send to the worker.');

    current.phase = 'starting';
    render();
    const entry = await setup.launch({
      workertag: current.workertag,
      definition: { id: item.actionId, number: item.number, name: item.name },
      action: item.number,
      loops: item.loops,
      lists,
      records,
      restricted: removed.size > 0,
      queueId: current.id,
      queueStep: current.index + 1,
      queueTotal: current.items.length
    });
    if (state !== current) return;
    current.phase = 'running';
    current.currentLogId = entry.id;
    saveState();
    render();
    host.setStatus(`Queue step ${current.index + 1} of ${current.items.length} started: ${item.name} (#${item.number}).`);
    if (current.cancelRequested) await setup.cancelActive();
  } catch (error) {
    if (state === current) endQueue('failed', `Queue stopped before "${item.name}" (#${item.number}) could start. ${error.message}`);
  }
}

// Called by remoteSetupAction when a step has its final status and its global check.
async function onStepEnded(entry) {
  if (!state || entry.queueId !== state.id || state.phase !== 'running') return;
  const index = state.index;
  const item = state.items[index];
  const name = `${item.name} (#${item.number})`;
  const found = globalCheck.issues(entry.status === 'finished' ? entry.check : null);
  const step = {
    status: entry.status, logId: entry.id,
    notOk: found.notOk, badProxy: found.badProxy, ok: found.ok, unreadable: found.unreadable
  };
  state.steps[index] = step;

  if (entry.status !== 'finished') {
    const label = entry.status.replace(/_/g, ' ');
    endQueue(state.cancelRequested || entry.status === 'cancelled' ? 'cancelled' : 'failed', `Queue stopped: ${name} ${label}.`);
    return;
  }
  if (state.cancelRequested) {
    endQueue('cancelled', `Queue cancelled after ${name}.`);
    return;
  }

  const summary = entry.check ? globalCheck.summarize(entry.check) : 'no global check';
  if (index >= state.items.length - 1) {
    const removedNote = state.removed.length ? ` ${plural(state.removed.length, 'email')} were removed along the way.` : '';
    endQueue('done', `Queue finished: ${plural(state.items.length, 'action')} ran. Last check: ${summary}.${removedNote}`);
    return;
  }

  const needsDecision = found.notOk > 0 || found.badProxy > 0 || found.unreadable.length > 0;
  if (!needsDecision) {
    step.decision = 'auto';
    host.setStatus(`Queue step ${index + 1} of ${state.items.length} finished with nothing in Not OK or Bad proxy. Starting the next action.`);
    advance();
    return;
  }

  // Pause and ask.
  state.phase = 'waiting';
  state.waitingLogId = entry.id;
  saveState();
  render();
  host.showCheck(entry, { scroll: false });
  const problems = [];
  if (found.notOk) problems.push(`${found.notOk} Not OK`);
  if (found.badProxy) problems.push(`${found.badProxy} Bad proxy`);
  if (found.unreadable.length) problems.push(`could not read ${found.unreadable.join(', ')}`);
  const message = `${name} finished with ${problems.join(', ')}. The queue is paused. Open Remote Actions to choose what to do.`;
  notifications.add({ level: 'warn', title: 'Queue paused: your decision is needed', message, link: 'remote' });
  host.notify('Queue paused: decision needed', message, true);
  host.setStatus(`Queue paused after ${name}. Choose what to do in Remote Actions.`, true);
  if (ui.decision) ui.decision.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function advance() {
  state.index += 1;
  state.phase = 'starting';
  state.waitingLogId = '';
  saveState();
  render();
  runStep();
}

function endQueue(phase, message) {
  state.phase = phase;
  state.endedAt = new Date().toISOString();
  saveState();
  render();
  host.refreshStart();
  host.setStatus(message, phase === 'failed');
  host.notify(`Queue ${phase === 'done' ? 'finished' : phase}`, message);
}

// The user's answer while the queue is paused: ignore | removeBad | removeNotOk | removeBoth | cancel
async function decide(choice) {
  if (!state || state.phase !== 'waiting' || decisionBusy) return;
  decisionBusy = true;
  renderDecision();
  try {
    const step = state.steps[state.index];
    if (choice === 'cancel') {
      const confirmed = await host.confirm({
        title: 'Cancel the whole queue?',
        message: 'The remaining actions will not run. Nothing is changed in your sub lists.',
        confirmLabel: 'Cancel queue',
        cancelLabel: 'Keep waiting',
        kind: 'danger',
        danger: true
      });
      if (!confirmed || !state || state.phase !== 'waiting') return;
      step.decision = 'cancel';
      endQueue('cancelled', 'Queue cancelled.');
      return;
    }

    let removedNow = 0;
    if (choice !== 'ignore') {
      const entry = host.log.get(state.waitingLogId);
      if (!entry || !entry.check) {
        setMessage('The global check of this step is no longer in the action log, so nothing can be removed. Choose "Ignore and continue" or cancel the queue.', true);
        return;
      }
      const removed = new Set(state.removed);
      const take = (key) => globalCheck.emailsOf(entry.check[key]).forEach((email) => {
        if (!removed.has(email)) { removed.add(email); removedNow += 1; }
      });
      if (choice === 'removeBad' || choice === 'removeBoth') take('badProxy');
      if (choice === 'removeNotOk' || choice === 'removeBoth') take('notOk');
      state.removed = [...removed];
    }
    step.decision = choice;
    step.removed = removedNow;
    setMessage('');
    host.setStatus(choice === 'ignore'
      ? 'Continuing with the next action. Nothing was removed.'
      : `Removed ${plural(removedNow, 'email')} from _MAILS and continuing with the next action.`);
    advance();
  } finally {
    decisionBusy = false;
    renderDecision();
  }
}

// "Cancel queue": stops the running action and does not start the next ones.
async function cancel() {
  if (!isActive()) return;
  if (state.phase === 'waiting') {
    await decide('cancel');
    return;
  }
  const confirmed = await host.confirm({
    title: 'Cancel the whole queue?',
    message: 'The running action is cancelled and the remaining actions will not run.',
    confirmLabel: 'Cancel queue',
    cancelLabel: 'Keep running',
    kind: 'danger',
    danger: true
  });
  if (!confirmed || !isActive()) return;
  state.cancelRequested = true;
  saveState();
  if (state.phase === 'running') {
    const requested = await setup.cancelActive();
    if (!requested) setMessage('The worker did not accept the cancel request. The queue still stops after this action.', true);
    else setMessage('Cancellation requested. The queue stops when the action ends.');
  }
  // While a step is starting, runStep cancels it as soon as it has started.
}

// Continues a queue that was active when the app was closed. Returns true when there was one.
async function resume() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STATE_KEY) || 'null'); } catch (error) { saved = null; }
  if (!saved || !saved.id || !Array.isArray(saved.items) || !ACTIVE.has(saved.phase)) {
    try { localStorage.removeItem(STATE_KEY); } catch (error) { /* ignore */ }
    return false;
  }
  state = saved;
  render();

  if (state.phase === 'waiting') {
    const entry = host.log.get(state.waitingLogId);
    if (entry) host.showCheck(entry, { scroll: false });
    return true;
  }
  if (state.phase === 'running') {
    const entry = host.log.get(state.currentLogId);
    if (!entry) {
      endQueue('failed', 'The queue stopped: its running action is no longer in the action log.');
    } else if (entry.finishedAt) {
      // It ended while the app was closed (or during its global check): finish what was left.
      if (entry.status === 'finished' && !entry.check) await setup.checkEntry(entry);
      await onStepEnded(entry);
    }
    // Otherwise remoteSetupAction.resume() follows the job and calls onStepEnded when it ends.
    return true;
  }
  const started = host.log.get(state.currentLogId);
  const lastStep = host.logEntries().find((entry) => entry.queueId === state.id && entry.queueStep === state.index + 1);
  if (started || lastStep) {
    state.currentLogId = (lastStep || started).id;
    state.phase = 'running';
    saveState();
    render();
    return true;
  }
  endQueue('failed', 'The queue stopped: the app was closed while it moved to the next action. Start the queue again.');
  return true;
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

function pill(label, cssClass) {
  return el('span', `ra-pill ra-pill-${cssClass}`, label);
}

// [label, css class, result text] for one row of the table.
function rowState(index) {
  if (!state) return ['', '', ''];
  const step = state.steps[index];
  let label;
  let css;
  if (index < state.index || (index === state.index && !ACTIVE.has(state.phase))) {
    if (!step) return ['not run', 'pending', ''];
    label = step.status === 'finished' ? 'finished' : step.status.replace(/_/g, ' ');
    css = step.status;
  } else if (index === state.index) {
    [label, css] = PHASES[state.phase];
  } else {
    return [ACTIVE.has(state.phase) ? 'waiting' : 'not run', 'pending', ''];
  }
  const parts = [];
  if (step && step.status === 'finished') {
    parts.push(`Not OK ${step.notOk} · Bad proxy ${step.badProxy}`);
    if (step.decision === 'ignore') parts.push('ignored');
    else if (step.decision && step.decision.startsWith('remove')) parts.push(`removed ${plural(step.removed || 0, 'email')}`);
    else if (step.decision === 'cancel') parts.push('queue cancelled');
  }
  return [label, css, parts.join(' · ')];
}

function iconButton(text, title, onClick, disabled) {
  const button = el('button', 'button button-quiet ra-queue-btn', text);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.disabled = Boolean(disabled);
  button.addEventListener('click', onClick);
  return button;
}

function renderTable() {
  const items = state ? state.items : draft;
  ui.table.replaceChildren();
  const head = el('thead');
  const headRow = el('tr');
  ['Step', 'Action', 'Loops', 'Status', 'Result', ''].forEach((text) => headRow.append(el('th', '', text)));
  head.append(headRow);
  const body = el('tbody');
  if (items.length === 0) {
    const row = el('tr');
    const cell = el('td', 'ra-empty-cell', 'The queue is empty. Pick an action above and press "Add to queue".');
    cell.colSpan = 6;
    row.append(cell);
    body.append(row);
  }
  items.forEach((item, index) => {
    const row = el('tr');
    const statusCell = el('td');
    const [label, css, result] = rowState(index);
    if (state) statusCell.append(pill(label, css));
    const controls = el('td', 'ra-log-buttons');
    if (!state) {
      controls.append(
        iconButton('↑', 'Move up', () => moveItem(index, -1), index === 0),
        iconButton('↓', 'Move down', () => moveItem(index, 1), index === items.length - 1),
        iconButton('×', 'Remove from the queue', () => removeItem(index))
      );
    }
    row.append(el('td', '', String(index + 1)), el('td', '', `${item.name} (#${item.number})`), el('td', '', String(item.loops)),
      statusCell, el('td', '', result), controls);
    body.append(row);
  });
  ui.table.append(head, body);
}

function renderDecision() {
  const waiting = Boolean(state && state.phase === 'waiting');
  ui.decision.hidden = !waiting;
  if (!waiting) return;
  const item = state.items[state.index];
  const next = state.items[state.index + 1];
  const step = state.steps[state.index] || {};
  const bad = step.badProxy || 0;
  const notOk = step.notOk || 0;
  const entry = host.log.get(state.waitingLogId);
  const both = new Set([
    ...globalCheck.emailsOf(entry && entry.check && entry.check.badProxy),
    ...globalCheck.emailsOf(entry && entry.check && entry.check.notOk)
  ]).size;

  ui.decisionTitle.textContent = `Queue paused after ${item.name} (#${item.number})`;
  const found = [];
  if (notOk) found.push(`${notOk} in Not OK`);
  if (bad) found.push(`${bad} in Bad proxy`);
  let text = found.length ? `The global check found ${found.join(' and ')}. ` : '';
  if (step.unreadable && step.unreadable.length) text += `The worker's ${step.unreadable.join(', ')} file could not be read or compared. `;
  text += `The next action is ${next.name} (#${next.number}), step ${state.index + 2} of ${state.items.length}. Nothing runs until you choose. The global check is shown below.`;
  ui.decisionBody.textContent = text;

  ui.decisionButtons.replaceChildren();
  const add = (label, className, choice, title) => {
    const button = el('button', `button ${className}`, label);
    button.type = 'button';
    button.disabled = decisionBusy;
    if (title) button.title = title;
    button.addEventListener('click', () => { decide(choice).catch((error) => setMessage(error.message, true)); });
    ui.decisionButtons.append(button);
  };
  add('Ignore and continue', 'button-primary', 'ignore', 'Run the next action with the same emails.');
  const removeNote = 'The emails are left out of the _MAILS file for the next actions. They stay in your sub lists.';
  if (bad) add(`Remove Bad proxy (${bad}) and continue`, '', 'removeBad', removeNote);
  if (notOk) add(`Remove Not OK (${notOk}) and continue`, '', 'removeNotOk', removeNote);
  if (bad && notOk) add(`Remove both (${both}) and continue`, '', 'removeBoth', removeNote);
  add('Cancel the queue', 'button-danger', 'cancel', 'Stop here. The remaining actions do not run.');
}

function render() {
  if (!ui.table) return;
  const active = isActive();
  const empty = !state && draft.length === 0;
  ui.addBtn.disabled = Boolean(state);
  ui.loops.disabled = Boolean(state);
  ui.action.disabled = Boolean(state) || host.getActions().length === 0;
  ui.startBtn.hidden = Boolean(state);
  ui.startBtn.disabled = empty;
  ui.clearBtn.hidden = active;
  ui.clearBtn.textContent = state ? 'Close result' : 'Clear queue';
  ui.clearBtn.disabled = empty;
  ui.cancelBtn.hidden = !active;
  ui.status.replaceChildren();
  if (state) {
    const [label, css] = PHASES[state.phase];
    ui.status.append(pill(label, css));
  }
  renderTable();
  renderDecision();
  host.refreshStart();
}

module.exports = { init, bind, refresh, resume, isActive };
