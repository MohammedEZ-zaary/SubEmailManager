// Main process: keeps the custom actions the user adds in Remote Actions, and the log of finished actions,
// in remoteActionsData.json (next to data.json). The window uses it through the "remote:actions-*" and
// "remote:log-*" IPC channels.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE_NAME = 'remoteActionsData.json';
const MAX_LOG_ENTRIES = 200;
// Steps a custom action can run after it finishes (described in afterActions.js).
const AFTER_STEPS = new Set(['sortSpam']);
const MAX_TEMPLATES = 100;

let filePath = '';
let queue = Promise.resolve();

async function read() {
  let text;
  try {
    text = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { actions: [], log: [], templates: [] };
    throw new Error(`Cannot read ${filePath}: ${error.message}`);
  }
  if (!text.trim()) return { actions: [], log: [], templates: [] };
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${error.message}`);
  }
  return {
    actions: Array.isArray(data && data.actions) ? data.actions : [],
    log: Array.isArray(data && data.log) ? data.log : [],
    templates: Array.isArray(data && data.templates) ? data.templates : []
  };
}

// Read, change and write the file one request at a time, so two quick saves cannot overwrite each other.
function update(mutator) {
  const run = queue.catch(() => {}).then(async () => {
    const data = await read();
    const next = mutator(data) || data;
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next;
  });
  queue = run;
  return run;
}

function normalizeAction(raw, label) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const number = Number(item.number);
  const name = String(item.name || '').trim();
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${label}: the action number must be a whole number of 1 or more.`);
  if (!name) throw new Error(`${label}: enter the action name.`);
  if (name.length > 120) throw new Error(`${label}: the action name is too long (120 characters at most).`);
  const action = { id: String(item.id || '').trim() || crypto.randomUUID(), number, name };
  if (AFTER_STEPS.has(item.after)) action.after = item.after;
  return action;
}

// A queue template: the actions of a queue (number, name, loops) and the sub lists it used. The worker is not part
// of it, a template is loaded into the queue of whichever worker is chosen.
function normalizeTemplate(raw, label) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const name = String(item.name || '').trim();
  if (!name) throw new Error(`${label}: enter a template name.`);
  if (name.length > 60) throw new Error(`${label}: the template name is too long (60 characters at most).`);
  const items = (Array.isArray(item.items) ? item.items : []).slice(0, 100).map((action) => ({
    number: Number(action && action.number),
    name: String((action && action.name) || '').trim().slice(0, 120),
    loops: Number(action && action.loops)
  })).filter((action) => Number.isSafeInteger(action.number) && action.number >= 1 && action.name
    && Number.isSafeInteger(action.loops) && action.loops >= 1);
  if (items.length === 0) throw new Error(`${label}: the template has no actions.`);
  const lists = (Array.isArray(item.lists) ? item.lists : []).slice(0, 500).map((list) => ({
    id: String((list && list.id) || '').slice(0, 120),
    name: String((list && list.name) || '').slice(0, 200),
    tag: String((list && list.tag) || '').slice(0, 100)
  })).filter((list) => list.id || list.name);
  return {
    id: String(item.id || '').trim() || crypto.randomUUID(),
    name,
    items,
    lists,
    savedAt: String(item.savedAt || new Date().toISOString())
  };
}

function safe(handler) {
  return async (_event, payload) => {
    try {
      return await handler(payload || {});
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  };
}

function register(ipcMain, dataDir) {
  filePath = path.join(dataDir, FILE_NAME);

  ipcMain.handle('remote:actions-get', safe(async () => {
    const data = await read();
    return { ok: true, actions: data.actions, log: data.log, templates: data.templates, filePath };
  }));

  ipcMain.handle('remote:actions-save', safe(async ({ actions }) => {
    if (!Array.isArray(actions)) throw new Error('The action list must be an array.');
    const seen = new Set();
    const clean = actions.map((raw, index) => {
      const action = normalizeAction(raw, `Action ${index + 1}`);
      if (seen.has(action.number)) throw new Error(`Action number ${action.number} is already in the list.`);
      seen.add(action.number);
      return action;
    });
    await update((data) => ({ ...data, actions: clean }));
    return { ok: true, actions: clean };
  }));

  ipcMain.handle('remote:templates-save', safe(async ({ templates }) => {
    if (!Array.isArray(templates)) throw new Error('The template list must be an array.');
    if (templates.length > MAX_TEMPLATES) throw new Error(`There can be ${MAX_TEMPLATES} templates at most.`);
    const seen = new Set();
    const clean = templates.map((raw, index) => {
      const template = normalizeTemplate(raw, `Template ${index + 1}`);
      const key = template.name.toLowerCase();
      if (seen.has(key)) throw new Error(`A template named "${template.name}" already exists.`);
      seen.add(key);
      return template;
    });
    await update((data) => ({ ...data, templates: clean }));
    return { ok: true, templates: clean };
  }));

  // Adds a log entry, or replaces the entry with the same id.
  ipcMain.handle('remote:log-save', safe(async ({ entry }) => {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id || entry.id.length > 120) {
      throw new Error('A log entry needs an id.');
    }
    const clean = JSON.parse(JSON.stringify(entry));
    await update((data) => {
      const index = data.log.findIndex((item) => item && item.id === clean.id);
      if (index >= 0) data.log[index] = clean;
      else data.log.unshift(clean);
      if (data.log.length > MAX_LOG_ENTRIES) data.log.length = MAX_LOG_ENTRIES;
      return data;
    });
    return { ok: true };
  }));

  ipcMain.handle('remote:log-delete', safe(async ({ id }) => {
    await update((data) => ({ ...data, log: data.log.filter((item) => !item || item.id !== id) }));
    return { ok: true };
  }));
}

module.exports = { register };
