// Settings > Remote Server Settings.
// The user can add several workers (worker tag + login + url). They are saved by the main process in
// remoteServerConfigData.json. "Test connection" logs in and calls GET /status on the server.

const { ipcRenderer } = require('electron');

let drafts = [];      // what is shown in the cards (saved workers plus unsaved edits)
let dirty = false;
let nextKey = 1;
let setStatusMessage = () => {};
let askConfirm = (options) => Promise.resolve(window.confirm(options.message));

const byId = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeDraft(server) {
  return {
    key: nextKey++,
    id: (server && server.id) || '',
    workertag: (server && server.workertag) || '',
    uname: (server && server.uname) || '',
    password: (server && server.password) || '',
    url: (server && server.url) || '',
    test: { state: 'idle' } // idle | testing | ok | warn | error
  };
}

function showMessage(text, isError) {
  const node = byId('remoteServerMessage');
  node.textContent = text || '';
  node.classList.toggle('is-error', Boolean(isError));
}

function markDirty() {
  dirty = true;
  showMessage('Unsaved changes. Press "Save workers" to keep them.');
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString();
}

function describeTest(draft) {
  const test = draft.test;
  if (test.state === 'testing') return ['Testing connection…', 'is-pending'];
  if (test.state === 'ok') {
    return [`Connected. Server status: ${test.status || 'unknown'}. Worker tag: ${test.workerTag || 'unknown'}. Server time: ${formatTime(test.time)}.`, 'is-ok'];
  }
  if (test.state === 'warn') {
    return [`Connected, but the server reports the worker tag "${test.workerTag}" and this worker is "${draft.workertag}". They must match the server's WORKERTAG. Server time: ${formatTime(test.time)}.`, 'is-warn'];
  }
  if (test.state === 'error') return [`Not connected. ${test.error}`, 'is-error'];
  return ['Not tested yet.', ''];
}

function field(labelText, input) {
  const wrap = el('div', 'field');
  const label = el('label', '', labelText);
  const id = `rs-${nextKey++}`;
  input.id = id;
  label.htmlFor = id;
  wrap.append(label, input);
  return wrap;
}

function textInput(value, placeholder, onInput, type) {
  const input = document.createElement('input');
  input.type = type || 'text';
  input.value = value;
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.maxLength = 200;
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

function renderCard(draft, index) {
  const card = el('div', 'rs-card');
  const head = el('div', 'rs-card-head');
  const title = el('strong', 'rs-card-title', draft.workertag || `Worker ${index + 1}`);
  const pill = el('span', 'rs-pill');
  const actions = el('div', 'rs-card-actions');
  const testBtn = el('button', 'button button-quiet', 'Test connection');
  testBtn.type = 'button';
  const removeBtn = el('button', 'button button-quiet button-danger', 'Remove');
  removeBtn.type = 'button';
  actions.append(testBtn, removeBtn);
  head.append(title, pill, actions);

  const grid = el('div', 'rs-grid');
  grid.append(
    field('Worker tag', textInput(draft.workertag, 'e.g. RP1', (value) => {
      draft.workertag = value;
      title.textContent = value.trim() || `Worker ${index + 1}`;
      markDirty();
    })),
    field('Server URL', textInput(draft.url, 'http://192.168.0.1:3332', (value) => { draft.url = value; markDirty(); })),
    field('Username', textInput(draft.uname, 'UNAME on the server', (value) => { draft.uname = value; markDirty(); })),
  );

  const passwordInput = textInput(draft.password, 'PASS on the server', (value) => { draft.password = value; markDirty(); }, 'password');
  const passwordField = field('Password', passwordInput);
  const toggle = el('button', 'rs-reveal', 'Show');
  toggle.type = 'button';
  toggle.addEventListener('click', () => {
    const show = passwordInput.type === 'password';
    passwordInput.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
  });
  const passwordRow = el('div', 'rs-password');
  passwordRow.append(passwordInput, toggle);
  passwordField.append(passwordRow);
  grid.append(passwordField);

  const result = el('p', 'rs-result');
  const paint = () => {
    const [text, tone] = describeTest(draft);
    result.textContent = text;
    result.className = `rs-result ${tone}`;
    const labels = { idle: 'Not tested', testing: 'Testing…', ok: 'Connected', warn: 'Tag mismatch', error: 'Not connected' };
    pill.textContent = labels[draft.test.state] || '';
    pill.className = `rs-pill rs-pill-${draft.test.state}`;
    testBtn.disabled = draft.test.state === 'testing';
  };
  paint();

  testBtn.addEventListener('click', async () => {
    draft.test = { state: 'testing' };
    paint();
    const reply = await ipcRenderer.invoke('remote:test', {
      server: { id: draft.id, workertag: draft.workertag, uname: draft.uname, password: draft.password, url: draft.url }
    });
    if (!reply.ok) draft.test = { state: 'error', error: reply.error || 'Unknown error.' };
    else draft.test = { state: reply.matches ? 'ok' : 'warn', status: reply.status, workerTag: reply.workerTag, time: reply.time };
    paint();
  });

  removeBtn.addEventListener('click', async () => {
    const name = draft.workertag.trim() || `worker ${index + 1}`;
    const confirmed = await askConfirm({
      title: `Remove ${name}?`,
      message: 'The worker is removed from the list. Press "Save workers" afterwards to keep the change.',
      confirmLabel: 'Remove',
      kind: 'danger',
      danger: true
    });
    if (!confirmed) return;
    drafts = drafts.filter((item) => item !== draft);
    markDirty();
    renderList();
  });

  card.append(head, grid, result);
  return card;
}

function renderList() {
  const list = byId('remoteServerList');
  list.replaceChildren();
  if (drafts.length === 0) {
    list.append(el('p', 'rs-empty', 'No workers yet. Press "Add worker tag" to connect to a Remote Runner server.'));
    return;
  }
  drafts.forEach((draft, index) => list.append(renderCard(draft, index)));
}

async function load() {
  const reply = await ipcRenderer.invoke('remote:get-config');
  if (!reply.ok) {
    showMessage(reply.error || 'Could not read the saved workers.', true);
    return;
  }
  drafts = reply.servers.map(makeDraft);
  dirty = false;
  renderList();
  showMessage('');
}

async function save() {
  const button = byId('saveRemoteServersBtn');
  button.disabled = true;
  try {
    const reply = await ipcRenderer.invoke('remote:save-config', {
      servers: drafts.map(({ id, workertag, uname, password, url }) => ({ id, workertag, uname, password, url }))
    });
    if (!reply.ok) {
      showMessage(reply.error || 'Could not save the workers.', true);
      return;
    }
    // Keep the test results; take the normalized values and the ids the main process gave back.
    drafts = reply.servers.map((server, index) => ({ ...makeDraft(server), test: drafts[index] ? drafts[index].test : { state: 'idle' } }));
    dirty = false;
    renderList();
    showMessage(`Saved ${drafts.length} worker${drafts.length === 1 ? '' : 's'} to remoteServerConfigData.json.`);
    setStatusMessage('Remote server settings saved.');
  } finally {
    button.disabled = false;
  }
}

function init({ setStatus, confirm } = {}) {
  if (typeof setStatus === 'function') setStatusMessage = setStatus;
  if (typeof confirm === 'function') askConfirm = confirm;
  byId('addRemoteServerBtn').addEventListener('click', () => {
    drafts.push(makeDraft());
    markDirty();
    renderList();
    const inputs = byId('remoteServerList').querySelectorAll('.rs-card:last-child input');
    if (inputs.length) inputs[0].focus();
  });
  byId('saveRemoteServersBtn').addEventListener('click', save);
  load();
}

module.exports = { init, reload: load, hasUnsavedChanges: () => dirty };
