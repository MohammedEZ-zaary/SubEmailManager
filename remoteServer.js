// Remote Runner support for the main process.
//  - keeps the worker configs in remoteServerConfigData.json (next to data.json)
//  - talks to the Remote Runner API (auth, status, newsletters). Requests are made here, not in the window,
//    so the servers do not need to send CORS headers.
// The window calls this through the "remote:*" IPC channels registered at the bottom.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_FILE = 'remoteServerConfigData.json';
const REQUEST_TIMEOUT_MS = 15000;
const LONG_TIMEOUT_MS = 60000; // starting a setup job waits for the worker's interactive prompts

let configPath = '';
let saveQueue = Promise.resolve();
const tokenCache = new Map(); // server url + login -> { token, expiresAt }

class RemoteError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

// ---------- config file ----------

function normalizeUrl(value) {
  let url = String(value || '').trim();
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, '');
}

function normalizeServer(raw) {
  const server = raw && typeof raw === 'object' ? raw : {};
  return {
    id: String(server.id || '').trim() || crypto.randomUUID(),
    workertag: String(server.workertag || '').trim(),
    uname: String(server.uname || '').trim(),
    password: String(server.password || ''),
    url: normalizeUrl(server.url)
  };
}

function checkServerFields(server, label) {
  if (!server.workertag) throw new Error(`${label}: enter a worker tag (it must match the server's WORKERTAG).`);
  if (!server.uname) throw new Error(`${label}: enter the username.`);
  if (!server.password) throw new Error(`${label}: enter the password.`);
  if (!server.url) throw new Error(`${label}: enter the server URL, for example http://192.168.0.1:3332.`);
  let parsed;
  try { parsed = new URL(server.url); } catch (error) { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || !parsed.hostname) {
    throw new Error(`${label}: "${server.url}" is not a valid http:// or https:// address.`);
  }
}

async function readConfig() {
  let text;
  try {
    text = await fs.promises.readFile(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Cannot read ${configPath}: ${error.message}`);
  }
  if (!text.trim()) return [];
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${configPath} is not valid JSON: ${error.message}`);
  }
  return (Array.isArray(data && data.servers) ? data.servers : []).map(normalizeServer);
}

async function saveConfig(rawServers) {
  if (!Array.isArray(rawServers)) throw new Error('The worker list must be an array.');
  const servers = rawServers.map(normalizeServer);
  const seen = new Set();
  servers.forEach((server, index) => {
    const label = `Worker ${index + 1}${server.workertag ? ` (${server.workertag})` : ''}`;
    checkServerFields(server, label);
    const key = server.workertag.toLowerCase();
    if (seen.has(key)) throw new Error(`${label}: the worker tag "${server.workertag}" is used more than once.`);
    seen.add(key);
  });

  saveQueue = saveQueue.catch(() => {}).then(async () => {
    await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
    await fs.promises.writeFile(configPath, `${JSON.stringify({ servers }, null, 2)}\n`, 'utf8');
  });
  await saveQueue;
  tokenCache.clear();
  return servers;
}

// ---------- HTTP ----------

function networkError(error, server, timeoutMs) {
  if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new RemoteError(`No answer from ${server.url} after ${timeoutMs / 1000} seconds.`);
  }
  // Newer Node versions wrap the real code in an AggregateError (one error per address tried).
  const cause = error && error.cause;
  const code = cause && (cause.code || (Array.isArray(cause.errors) && cause.errors[0] && cause.errors[0].code));
  if (code === 'ECONNREFUSED') return new RemoteError(`${server.url} refused the connection. Is the service running and the port correct?`);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new RemoteError(`Cannot find the host in ${server.url}.`);
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return new RemoteError(`${server.url} cannot be reached from this computer.`);
  return new RemoteError(`Cannot reach ${server.url}${code ? ` (${code})` : ''}.`);
}

async function http(server, method, route, { body, token, timeout } = {}) {
  const timeoutMs = timeout || REQUEST_TIMEOUT_MS;
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(`${server.url}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw networkError(error, server, timeoutMs);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (error) { data = { raw: text.slice(0, 300) }; }
  }
  return { ok: response.ok, status: response.status, data };
}

function messageFrom(result, fallback) {
  const data = result.data;
  return (data && (data.error || data.message)) || `${fallback} (HTTP ${result.status}).`;
}

async function authenticate(server, force) {
  const key = `${server.url}\n${server.uname}\n${server.password}`;
  const cached = tokenCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now() + 60000) return cached.token;

  const result = await http(server, 'POST', '/auth', { body: { uname: server.uname, password: server.password } });
  if (result.status === 401) throw new RemoteError('The server rejected the username or password.', 401, result.data);
  if (!result.ok || !result.data || !result.data.token) {
    throw new RemoteError(messageFrom(result, 'Login failed'), result.status, result.data);
  }
  const seconds = Number(result.data.expiresInSeconds) || 259200;
  tokenCache.set(key, { token: result.data.token, expiresAt: Date.now() + seconds * 1000 });
  return result.data.token;
}

// Calls an endpoint with the bearer token; if the token was refused, logs in again once and retries.
async function authed(server, method, route, body, timeout) {
  let result = await http(server, method, route, { body, timeout, token: await authenticate(server, false) });
  if (result.status === 401) {
    result = await http(server, method, route, { body, timeout, token: await authenticate(server, true) });
  }
  return result;
}

// ---------- IPC ----------

// Every handler answers { ok, ... } instead of throwing, so the window gets a plain message.
function safe(handler) {
  return async (_event, payload) => {
    try {
      return await handler(payload || {});
    } catch (error) {
      return { ok: false, error: error.message || String(error), status: error.status, data: error.data };
    }
  };
}

function toResult(result, fallback) {
  return result.ok
    ? { ok: true, status: result.status, data: result.data }
    : { ok: false, status: result.status, data: result.data, error: messageFrom(result, fallback) };
}

async function serverFor(workertag) {
  const wanted = String(workertag || '').trim();
  const server = (await readConfig()).find((item) => item.workertag === wanted);
  if (!server) throw new Error(`No worker named "${wanted}" is saved. Add it in Settings > Remote Server Settings.`);
  return server;
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${label} must be a whole number of 1 or more.`);
  return number;
}

function jobRoute(base, jobId) {
  const id = String(jobId || '').trim();
  if (!id) throw new Error('A job ID is required.');
  return `${base}/${encodeURIComponent(id)}`;
}

function register(ipcMain, dataDir) {
  configPath = path.join(dataDir, CONFIG_FILE);

  ipcMain.handle('remote:get-config', safe(async () => ({ ok: true, servers: await readConfig(), filePath: configPath })));

  ipcMain.handle('remote:save-config', safe(async ({ servers }) => ({ ok: true, servers: await saveConfig(servers) })));

  // Tests the values typed in the card (they do not have to be saved): log in, then GET /status.
  ipcMain.handle('remote:test', safe(async ({ server: raw }) => {
    const server = normalizeServer(raw);
    checkServerFields(server, 'Worker');
    tokenCache.delete(`${server.url}\n${server.uname}\n${server.password}`);
    const result = await authed(server, 'GET', '/status');
    if (!result.ok) throw new RemoteError(messageFrom(result, 'The server did not accept the request'), result.status, result.data);
    const data = result.data || {};
    return {
      ok: true,
      status: data.status || '',
      workerTag: data.workerTag || '',
      time: data.time || '',
      matches: String(data.workerTag || '').trim() === server.workertag
    };
  }));

  ipcMain.handle('remote:start-newsletters', safe(async ({ workertag, emails, newslettersPerEmail, emailsPerNewsletterGroup, concurrency }) => {
    const server = await serverFor(workertag);
    const list = (Array.isArray(emails) ? emails : [])
      .map((item) => String(item && typeof item === 'object' ? item.email : item || '').trim())
      .filter((email) => email && !/[\r\n]/.test(email))
      .map((email) => ({ email }));
    if (list.length === 0) throw new Error('There are no email addresses to send.');
    const body = {
      workertag: server.workertag,
      emails: list,
      newslettersPerEmail: positiveInteger(newslettersPerEmail, 'Newsletters per email'),
      concurrency: positiveInteger(concurrency, 'Concurrency')
    };
    // Optional: each group of this many emails uses the next set of newsletters. Left out when empty.
    if (emailsPerNewsletterGroup !== undefined && emailsPerNewsletterGroup !== null && emailsPerNewsletterGroup !== '') {
      body.emailsPerNewsletterGroup = positiveInteger(emailsPerNewsletterGroup, 'Emails per newsletter group');
    }
    return toResult(await authed(server, 'POST', '/sub-newsletters', body), 'The server did not start the job');
  }));

  ipcMain.handle('remote:job-status', safe(async ({ workertag, jobId }) => {
    const server = await serverFor(workertag);
    return toResult(await authed(server, 'GET', jobRoute('/status-newsletters', jobId)), 'Could not read the job status');
  }));

  ipcMain.handle('remote:cancel', safe(async ({ workertag, jobId }) => {
    const server = await serverFor(workertag);
    return toResult(await authed(server, 'POST', jobRoute('/cancel-newsletters', jobId)), 'Could not cancel the job');
  }));

  ipcMain.handle('remote:history', safe(async ({ workertag }) => {
    const server = await serverFor(workertag);
    return toResult(await authed(server, 'GET', '/newsletter-results'), 'Could not read the run history');
  }));

  ipcMain.handle('remote:history-job', safe(async ({ workertag, jobId }) => {
    const server = await serverFor(workertag);
    return toResult(await authed(server, 'GET', jobRoute('/newsletter-results', jobId)), 'Could not read the saved job');
  }));

  // ----- setup actions (the worker's SETUP_N8 runner), mail file and result files -----

  // Replaces the _MAILS file on the worker. The text is the sub lists' raw text format.
  ipcMain.handle('remote:write-mails', safe(async ({ workertag, text }) => {
    const server = await serverFor(workertag);
    if (typeof text !== 'string' || !text.trim()) throw new Error('There is no email text to send.');
    const result = await authed(server, 'POST', '/files-Writer', { lookingFor: 'mails', data: { data: text } }, LONG_TIMEOUT_MS);
    const reply = toResult(result, 'The worker did not save the mail file');
    if (reply.ok && reply.data && reply.data.status && reply.data.status !== 'ok') {
      return { ok: false, status: result.status, data: reply.data, error: 'The worker did not save the mail file.' };
    }
    return reply;
  }));

  // Reads BadProxy.txt, NotOk.txt or OK.txt from the worker.
  ipcMain.handle('remote:read-result', safe(async ({ workertag, lookingFor }) => {
    const server = await serverFor(workertag);
    if (!['BadProxy', 'NotOK', 'OK'].includes(lookingFor)) throw new Error('Choose BadProxy, NotOK or OK.');
    return toResult(await authed(server, 'POST', '/files-Reader', { lookingFor }, LONG_TIMEOUT_MS), `Could not read ${lookingFor}`);
  }));

  ipcMain.handle('remote:setup-run', safe(async ({ workertag, action, actionName, requireNameMatch, loops }) => {
    const server = await serverFor(workertag);
    const body = {
      action: positiveInteger(action, 'Action number'),
      loops: positiveInteger(loops, 'Loop times'),
      closeStdinAfterLoops: true
    };
    const name = String(actionName || '').trim();
    if (name) {
      body.actionName = name;
      body.requireNameMatch = requireNameMatch !== false;
    }
    return toResult(await authed(server, 'POST', '/api/run-setup', body, LONG_TIMEOUT_MS), 'The worker did not start the action');
  }));

  ipcMain.handle('remote:setup-status', safe(async ({ workertag, jobId, tail }) => {
    const server = await serverFor(workertag);
    const lines = Math.min(1000, Math.max(1, Math.floor(Number(tail)) || 100));
    return toResult(await authed(server, 'GET', `${jobRoute('/api/run-setup', jobId)}?tail=${lines}`), 'Could not read the action status');
  }));

  // "After the action" step: the worker sorts INBOX_SPAM_COUNT.txt by spam count and returns the records.
  ipcMain.handle('remote:sort-spam', safe(async ({ workertag }) => {
    const server = await serverFor(workertag);
    return toResult(await authed(server, 'POST', '/api/sort-spam', undefined, LONG_TIMEOUT_MS), 'The worker could not sort the spam counts');
  }));

  ipcMain.handle('remote:setup-cancel', safe(async ({ workertag, jobId }) => {
    const server = await serverFor(workertag);
    return toResult(await authed(server, 'POST', `${jobRoute('/api/run-setup', jobId)}/cancel`), 'Could not cancel the action');
  }));
}

module.exports = { register, normalizeUrl };
