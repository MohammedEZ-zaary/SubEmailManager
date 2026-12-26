// Main process: keeps the proxy data of the Proxies page in proxyData.json (next to data.json).
//   settings  the numbers the page uses (emails per proxy, runs in a row before a proxy counts as failing)
//   health    per proxy ("ip:port"): its global check history, ban flag and note
//   spares    the pool of spare proxies used for replacements
//   batches   the latest replacements, so the last one can be undone
// The window uses it through the "proxy:*" IPC channels. It never touches data.json (the email records).

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'proxyData.json';
const MAX_HEALTH = 20000;
const MAX_RUNS = 50;
const MAX_SPARES = 5000;
const MAX_BATCHES = 20;
const MAX_BATCH_ITEMS = 20000;

let filePath = '';
let queue = Promise.resolve();

const text = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max);
const whole = (value, min, max, fallback) => {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

function defaults() {
  return { settings: { maxPerProxy: 5, failingAfter: 2, autoPlan: false }, health: {}, spares: [], batches: [] };
}

function normalize(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const base = defaults();
  const settings = data.settings && typeof data.settings === 'object' ? data.settings : {};
  const out = {
    settings: {
      maxPerProxy: whole(settings.maxPerProxy, 1, 1000, base.settings.maxPerProxy),
      failingAfter: whole(settings.failingAfter, 1, 20, base.settings.failingAfter),
      autoPlan: Boolean(settings.autoPlan)
    },
    health: {},
    spares: [],
    batches: []
  };

  Object.entries(data.health && typeof data.health === 'object' ? data.health : {}).slice(0, MAX_HEALTH).forEach(([key, value]) => {
    if (!key || key.length > 160 || !value || typeof value !== 'object') return;
    const runs = (Array.isArray(value.runs) ? value.runs : []).slice(-MAX_RUNS).map((run) => ({
      id: text(run && run.id, 120),
      at: text(run && run.at, 40),
      bad: whole(run && run.bad, 0, 1e7, 0),
      ok: whole(run && run.ok, 0, 1e7, 0),
      notOk: whole(run && run.notOk, 0, 1e7, 0),
      result: ['bad', 'good', 'mixed'].includes(run && run.result) ? run.result : 'good',
      worker: text(run && run.worker, 80),
      action: text(run && run.action, 160)
    })).filter((run) => run.at);
    out.health[key] = {
      banned: Boolean(value.banned),
      bannedAt: text(value.bannedAt, 40),
      replacedAt: text(value.replacedAt, 40),
      note: text(value.note, 300),
      runs
    };
  });

  const seen = new Set();
  (Array.isArray(data.spares) ? data.spares : []).slice(0, MAX_SPARES).forEach((spare) => {
    const key = text(spare && spare.key, 160).trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.spares.push({ key, addedAt: text(spare.addedAt, 40), note: text(spare.note, 200) });
  });

  (Array.isArray(data.batches) ? data.batches : []).slice(0, MAX_BATCHES).forEach((batch) => {
    if (!batch || typeof batch !== 'object' || !batch.id) return;
    out.batches.push({
      id: text(batch.id, 120),
      at: text(batch.at, 40),
      undone: Boolean(batch.undone),
      summary: text(batch.summary, 300),
      items: (Array.isArray(batch.items) ? batch.items : []).slice(0, MAX_BATCH_ITEMS).map((item) => ({
        recordId: text(item && item.recordId, 120),
        listId: text(item && item.listId, 120),
        email: text(item && item.email, 200),
        oldProxy: text(item && item.oldProxy, 200),
        oldPort: text(item && item.oldPort, 20),
        newProxy: text(item && item.newProxy, 200),
        newPort: text(item && item.newPort, 20)
      })).filter((item) => item.recordId)
    });
  });
  return out;
}

async function read() {
  let content;
  try {
    content = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return defaults();
    throw new Error(`Cannot read ${filePath}: ${error.message}`);
  }
  if (!content.trim()) return defaults();
  try {
    return normalize(JSON.parse(content.replace(/^\uFEFF/, '')));
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${error.message}`);
  }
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

  ipcMain.handle('proxy:get', safe(async () => ({ ok: true, data: await read(), filePath })));

  // Replaces the whole file. One write at a time, so two quick saves cannot overwrite each other.
  ipcMain.handle('proxy:save', safe(async ({ data }) => {
    const clean = normalize(data);
    const run = queue.catch(() => {}).then(async () => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
    });
    queue = run;
    await run;
    return { ok: true };
  }));
}

module.exports = { register, normalize, defaults };
