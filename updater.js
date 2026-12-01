// In-app updater (release only).
//  - Check: asks GitHub for the latest Release of your repository and compares its version with this app's.
//  - Update: downloads the .exe attached to that Release, verifies it, replaces the running portable .exe
//    with it and starts the new version. The data/ folder is never touched.
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_EXE_BYTES = 800 * 1024 * 1024;
const USER_AGENT = 'email-sub-manager-updater';

// A portable Windows build runs from a temporary folder; electron-builder tells us where the real .exe is.
const isPortable = () => process.platform === 'win32' && Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
const appMeta = () => ({ version: app.getVersion(), packaged: app.isPackaged, portable: isPortable() });

// The settings (repository) live in the data folder next to the portable .exe.
function dataDir() {
  return process.env.PORTABLE_EXECUTABLE_DIR
    ? path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data')
    : path.join(__dirname, 'data');
}

function configPath() {
  return app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR
    ? path.join(app.getPath('userData'), 'update-config.json')
    : path.join(dataDir(), 'update-config.json');
}

const cleanupListPath = () => path.join(path.dirname(configPath()), 'update-cleanup.json');

function parseRepo(input) {
  const value = String(input || '').trim()
    .replace(/^(?:git\+)?(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|github:)/i, '')
    .replace(/\/+$/, '')
    .split('/').slice(0, 2).join('/')
    .replace(/\.git$/i, '');
  if (/^owner\/repo$/i.test(value)) return ''; // the placeholder from package.json
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) ? value : '';
}

// Repository from package.json ("repository" field), used until one is saved in Settings.
function packageRepo() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return parseRepo(typeof pkg.repository === 'string' ? pkg.repository : pkg.repository && pkg.repository.url);
  } catch (error) {
    return '';
  }
}

function readRepo() {
  try {
    const saved = parseRepo(JSON.parse(fs.readFileSync(configPath(), 'utf8')).repo);
    if (saved) return saved;
  } catch (error) { /* nothing saved yet */ }
  return packageRepo();
}

async function saveConfig(input) {
  const repo = parseRepo(input && input.repo);
  if (!repo) throw new Error('Enter the repository as owner/name or paste its GitHub URL.');
  await fs.promises.mkdir(path.dirname(configPath()), { recursive: true });
  await fs.promises.writeFile(configPath(), `${JSON.stringify({ repo }, null, 2)}\n`, 'utf8');
  return { repo, ...appMeta() };
}

function getInfo() {
  return { repo: readRepo(), ...appMeta() };
}

// ---------- GitHub ----------
function httpGet(url, accept, redirects = 5) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept }, timeout: 20000 }, (response) => {
      const { statusCode, headers } = response;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        response.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects from GitHub.'));
        return resolve(httpGet(new URL(headers.location, url).toString(), accept, redirects - 1));
      }
      const chunks = [];
      let received = 0;
      response.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_JSON_BYTES) request.destroy(new Error('GitHub sent a larger response than expected.'));
        else chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: statusCode, headers, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('The request timed out.')));
    request.on('error', reject);
  });
}

async function githubJson(url, notFoundMessage) {
  let response;
  try {
    response = await httpGet(url, 'application/vnd.github+json');
  } catch (error) {
    if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code)) {
      throw new Error('Could not reach GitHub. Check your internet connection.');
    }
    throw error;
  }
  if (response.status === 404) throw new Error(notFoundMessage);
  if ((response.status === 403 || response.status === 429) && response.headers['x-ratelimit-remaining'] === '0') {
    throw new Error('GitHub rate limit reached. Try again in a little while.');
  }
  if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status}.`);
  return JSON.parse(response.body.toString('utf8'));
}

function parseVersion(value) {
  const [core, pre] = String(value).trim().replace(/^v/i, '').split('-');
  return { nums: core.split('.').map((part) => parseInt(part, 10) || 0), pre: pre || '' };
}

// Positive when a is newer than b.
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const diff = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (diff) return diff;
  }
  if (x.pre && !y.pre) return -1; // 1.0.0-beta is older than 1.0.0
  if (!x.pre && y.pre) return 1;
  return x.pre === y.pre ? 0 : (x.pre > y.pre ? 1 : -1);
}

// The .exe attached to the release. A file with "portable" in its name wins; setup/installer files are ignored.
function pickAsset(assets) {
  const exes = (Array.isArray(assets) ? assets : []).filter((asset) => asset && asset.name && asset.browser_download_url
    && asset.state !== 'starter' && /\.exe$/i.test(asset.name) && !/setup|installer|uninstall/i.test(asset.name));
  return exes.sort((a, b) => Number(/portable/i.test(b.name)) - Number(/portable/i.test(a.name)))[0] || null;
}

async function fetchLatestRelease(repo) {
  const release = await githubJson(
    `https://api.github.com/repos/${repo}/releases/latest`,
    'No published release found. Check the repository name and publish a GitHub Release (private repositories are not supported).'
  );
  const tag = String(release.tag_name || '');
  if (!/^v?\d+(?:\.\d+)*/i.test(tag)) throw new Error(`The latest release tag "${tag}" is not a version number such as v1.2.0.`);
  return { release, latest: tag.replace(/^v/i, ''), asset: pickAsset(release.assets) };
}

async function checkForUpdates() {
  const repo = readRepo();
  const base = { repo, ...appMeta() };
  if (!repo) return { ...base, configured: false };
  const { release, latest, asset } = await fetchLatestRelease(repo);
  return {
    ...base,
    configured: true,
    checkedAt: new Date().toISOString(),
    latest,
    release: {
      tag: release.tag_name,
      name: release.name || release.tag_name,
      notes: String(release.body || '').slice(0, 4000),
      date: release.published_at,
      url: release.html_url
    },
    asset: asset ? { name: asset.name, size: asset.size || 0 } : null,
    hasUpdate: compareVersions(latest, app.getVersion()) > 0
  };
}

// ---------- Download ----------
function downloadFile(url, dest, expectedSize, onProgress, redirects = 5) {
  return new Promise((resolve, reject) => {
    let out = null;
    const fail = (error) => {
      if (out) out.destroy();
      reject(error);
    };
    const request = https.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/octet-stream' }, timeout: 30000 }, (response) => {
      const { statusCode, headers } = response;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        response.resume();
        if (redirects <= 0) return fail(new Error('Too many redirects from GitHub.'));
        return resolve(downloadFile(new URL(headers.location, url).toString(), dest, expectedSize, onProgress, redirects - 1));
      }
      if (statusCode !== 200) {
        response.resume();
        return fail(new Error(`The download failed (HTTP ${statusCode}).`));
      }
      const total = expectedSize || Number(headers['content-length']) || 0;
      if (total > MAX_EXE_BYTES) {
        response.resume();
        return fail(new Error('The file is larger than expected.'));
      }
      const hash = crypto.createHash('sha256');
      out = fs.createWriteStream(dest);
      let received = 0;
      let lastPercent = -1;
      response.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_EXE_BYTES) return request.destroy(new Error('The file is larger than expected.'));
        hash.update(chunk);
        if (total && onProgress) {
          const percent = Math.min(100, Math.floor((received / total) * 100));
          if (percent !== lastPercent) {
            lastPercent = percent;
            onProgress(percent);
          }
        }
      });
      response.pipe(out);
      response.on('close', () => { if (!response.complete) fail(new Error('The download was interrupted.')); });
      response.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => resolve({ size: received, sha256: hash.digest('hex') }));
    });
    request.on('timeout', () => request.destroy(new Error('The download timed out.')));
    request.on('error', fail);
  });
}

// ---------- Update ----------
async function applyUpdate(sender) {
  if (!isPortable()) throw new Error('Updating from inside the app only works in the portable .exe build.');
  const repo = readRepo();
  if (!repo) throw new Error('Set the GitHub repository first.');

  // Look the release up again so the download address never comes from the window.
  const { latest, asset } = await fetchLatestRelease(repo);
  if (compareVersions(latest, app.getVersion()) <= 0) return { updated: 0 };
  if (!asset) throw new Error(`Release ${latest} has no .exe file attached. Upload the portable .exe to the release.`);

  const url = new URL(asset.browser_download_url);
  if (url.hostname !== 'github.com' || !url.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/download/`)) {
    throw new Error('The file is not hosted in the release of this repository.');
  }

  // Fail early, before downloading, if the .exe's folder cannot be written to (for example Program Files).
  const probe = path.join(path.dirname(process.env.PORTABLE_EXECUTABLE_FILE), `.update-write-test-${process.pid}`);
  try {
    await fs.promises.writeFile(probe, '');
    await fs.promises.rm(probe, { force: true });
  } catch (error) {
    throw new Error('The folder this app runs from is not writable, so it cannot replace itself. Move the .exe to a folder you can write to, such as Documents or the Desktop.');
  }

  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'email-sub-manager-update-'));
  const file = path.join(folder, path.basename(asset.name));
  const discard = () => fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {});
  const report = (percent) => {
    try { if (sender && !sender.isDestroyed()) sender.send('update:progress', percent); } catch (error) { /* window closed */ }
  };

  let result;
  try {
    result = await downloadFile(url.toString(), file, asset.size, report);
  } catch (error) {
    await discard();
    throw error;
  }
  if (asset.size && result.size !== asset.size) {
    await discard();
    throw new Error('The downloaded file does not match the size of the release file. Nothing was changed.');
  }
  // GitHub lists "sha256:<hex>" for release files; check it whenever it is available.
  const verified = typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(asset.digest);
  if (verified && asset.digest.slice(7).toLowerCase() !== result.sha256) {
    await discard();
    throw new Error("The downloaded file did not match GitHub's checksum. Nothing was changed.");
  }

  const info = { updated: 1, version: latest, file, verified, launched: false, quitting: false };
  try {
    return await installPortable(file, asset.name, info);
  } catch (error) {
    error.message = `${error.message} (The download is at ${file}.)`;
    throw error;
  }
}

// A running .exe is locked by Windows (the portable launcher, antivirus scans), so the app cannot rename or
// overwrite itself. Instead: the new .exe is copied next to the current one, a small helper script is started,
// and this app closes. The script waits until the old .exe is free, moves it aside (".exe.old"), puts the new one
// in its place and starts it. If it cannot finish, it starts the old version again and writes data/update-log.txt.
function buildSwapScript({ current, target, staged, old, log, folder }) {
  const q = (value) => String(value).replace(/%/g, '%%');
  return [
    '@echo off',
    '@chcp 65001 >nul',
    'setlocal',
    `set "CUR=${q(current)}"`,
    `set "NEW=${q(target)}"`,
    `set "SRC=${q(staged)}"`,
    `set "OLD=${q(old)}"`,
    `set "LOG=${q(log)}"`,
    `set "DIR=${q(folder)}"`,
    'set /a TRIES=0',
    ':retry',
    'set /a TRIES+=1',
    'if not exist "%CUR%" goto place',
    'if exist "%OLD%" del /f /q "%OLD%" >nul 2>&1',
    'move /y "%CUR%" "%OLD%" >nul 2>&1',
    'if exist "%CUR%" goto again',
    ':place',
    'move /y "%SRC%" "%NEW%" >nul 2>&1',
    'if not exist "%SRC%" goto launch',
    'if exist "%OLD%" if not exist "%CUR%" move /y "%OLD%" "%CUR%" >nul 2>&1',
    ':again',
    'if %TRIES% GEQ 90 goto fail',
    'ping -n 3 127.0.0.1 >nul',
    'goto retry',
    ':launch',
    'start "" "%NEW%"',
    '(goto) 2>nul & del "%~f0" & rmdir "%DIR%" >nul 2>&1',
    ':fail',
    'echo %date% %time% The update could not replace "%CUR%". The new version is saved as "%SRC%". >> "%LOG%"',
    'if exist "%CUR%" start "" "%CUR%"',
    '(goto) 2>nul & del "%~f0" & rmdir "%DIR%" >nul 2>&1',
    ''
  ].join('\r\n');
}

async function installPortable(downloaded, assetName, info) {
  const current = process.env.PORTABLE_EXECUTABLE_FILE;
  const target = path.join(path.dirname(current), path.basename(assetName));
  const staged = `${target}.download`;
  const old = `${current}.old`;
  const folder = path.dirname(downloaded);
  const script = path.join(folder, 'apply-update.cmd');
  const log = path.join(path.dirname(configPath()), 'update-log.txt');
  const rm = (file) => fs.promises.rm(file, { force: true }).catch(() => {});

  try {
    await fs.promises.copyFile(downloaded, staged);
  } catch (error) {
    await rm(staged);
    throw new Error(`Could not save the new version next to the app (${error.code || error.message}).`);
  }
  try {
    await fs.promises.mkdir(path.dirname(log), { recursive: true });
    await fs.promises.writeFile(script, buildSwapScript({ current, target, staged, old, log, folder }), 'utf8');
    // The helper must not inherit the portable launcher's variables, or the new app would think it is the old one.
    const env = { ...process.env };
    Object.keys(env).filter((key) => key.startsWith('PORTABLE_EXECUTABLE_')).forEach((key) => delete env[key]);
    const child = spawn('cmd.exe', ['/d', '/c', script], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir(), env });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    await rm(downloaded);
  } catch (error) {
    await rm(staged);
    throw new Error(`Could not start the update helper (${error.code || error.message}). Nothing was changed.`);
  }

  try {
    let list = [];
    try { list = JSON.parse(await fs.promises.readFile(cleanupListPath(), 'utf8')); } catch (error) { /* none yet */ }
    list = (Array.isArray(list) ? list : []).concat(old);
    await fs.promises.mkdir(path.dirname(cleanupListPath()), { recursive: true });
    await fs.promises.writeFile(cleanupListPath(), `${JSON.stringify(list, null, 2)}\n`, 'utf8');
  } catch (error) { /* the old file just stays until deleted by hand */ }

  Object.assign(info, { file: target, launched: true, quitting: true });
  setTimeout(() => app.quit(), 1000);
  return info;
}

// Deletes the old .exe files that earlier updates renamed to ".exe.old".
async function cleanup() {
  let list;
  try {
    list = JSON.parse(await fs.promises.readFile(cleanupListPath(), 'utf8'));
  } catch (error) {
    return;
  }
  const keep = [];
  for (const file of Array.isArray(list) ? list : []) {
    if (typeof file !== 'string' || !file.toLowerCase().endsWith('.exe.old')) continue;
    try {
      await fs.promises.rm(file, { force: true });
    } catch (error) {
      keep.push(file);
    }
  }
  if (keep.length > 0) await fs.promises.writeFile(cleanupListPath(), `${JSON.stringify(keep, null, 2)}\n`, 'utf8');
  else await fs.promises.rm(cleanupListPath(), { force: true });
}

function restart() {
  app.relaunch();
  app.exit(0);
}

module.exports = { getInfo, saveConfig, checkForUpdates, applyUpdate, restart, cleanup };
