// In-app updater with two modes:
//  - "release": checks the latest GitHub Release, downloads the installer attached to it, verifies it and
//    starts it. This is the mode for installed (packaged) builds.
//  - "branch": compares the app's files with a GitHub branch and replaces the ones that differ.
//    Only for running the app from source. Never touches data/, node_modules/, update-backups/ or dot-folders.
const { app, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const appDir = __dirname;
const backupRoot = path.join(appDir, 'update-backups');
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_INSTALLER_BYTES = 800 * 1024 * 1024;
const KEEP_BACKUPS = 5;
const USER_AGENT = 'email-sub-manager-updater';

// A portable Windows build (electron-builder "portable") runs from a temporary folder and tells us where the .exe is.
const isPortable = () => process.platform === 'win32' && Boolean(process.env.PORTABLE_EXECUTABLE_FILE);

// Where the app keeps its data: next to the portable .exe, otherwise in the app folder.
function dataDir() {
  return process.env.PORTABLE_EXECUTABLE_DIR
    ? path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data')
    : path.join(appDir, 'data');
}

// Installer builds keep the settings in the per-user folder (the app folder is replaced on update).
function configPath() {
  return app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR
    ? path.join(app.getPath('userData'), 'update-config.json')
    : path.join(dataDir(), 'update-config.json');
}

const cleanupListPath = () => path.join(path.dirname(configPath()), 'update-cleanup.json');
const appMeta = () => ({ version: app.getVersion(), packaged: app.isPackaged, portable: isPortable() });

const defaultMode = () => (app.isPackaged ? 'release' : 'branch');

function parseRepo(input) {
  const value = String(input || '').trim()
    .replace(/^(?:git\+)?(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|github:)/i, '')
    .replace(/\/+$/, '')
    .split('/').slice(0, 2).join('/')
    .replace(/\.git$/i, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) ? value : '';
}

function normalizeConfig(config) {
  const value = config && typeof config === 'object' ? config : {};
  const branch = String(value.branch || '').trim();
  let mode = value.mode === 'release' || value.mode === 'branch' ? value.mode : defaultMode();
  if (app.isPackaged) mode = 'release'; // an installed build has no source files to compare
  return { repo: parseRepo(value.repo), branch: /^[A-Za-z0-9_./-]+$/.test(branch) ? branch : 'main', mode };
}

// Repository from package.json ("repository" field), used until one is saved in Settings.
function packageRepo() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    return parseRepo(typeof pkg.repository === 'string' ? pkg.repository : pkg.repository && pkg.repository.url);
  } catch (error) {
    return '';
  }
}

function readConfig() {
  let config;
  try {
    config = normalizeConfig(JSON.parse(fs.readFileSync(configPath(), 'utf8')));
  } catch (error) {
    config = normalizeConfig({});
  }
  if (!config.repo) config.repo = packageRepo();
  return config;
}

async function saveConfig(input) {
  const config = normalizeConfig(input);
  if (!config.repo) throw new Error('Enter the repository as owner/name or paste its GitHub URL.');
  await fs.promises.mkdir(path.dirname(configPath()), { recursive: true });
  await fs.promises.writeFile(configPath(), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { ...config, ...appMeta() };
}

function getInfo() {
  return { ...readConfig(), ...appMeta() };
}

function httpGet(url, redirects = 5, accept = '*/*') {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept }, timeout: 20000 }, (response) => {
      const { statusCode, headers } = response;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        response.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects from GitHub.'));
        return resolve(httpGet(new URL(headers.location, url).toString(), redirects - 1, accept));
      }
      const chunks = [];
      let received = 0;
      response.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_DOWNLOAD_BYTES) request.destroy(new Error('A download was larger than expected.'));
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
    response = await httpGet(url, 5, 'application/vnd.github+json');
  } catch (error) {
    if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code)) {
      throw new Error('Could not reach GitHub. Check your internet connection.');
    }
    throw error;
  }
  if (response.status === 404) throw new Error(notFoundMessage || 'Repository or branch not found. Check the name (private repositories are not supported).');
  if ((response.status === 403 || response.status === 429) && response.headers['x-ratelimit-remaining'] === '0') {
    throw new Error('GitHub rate limit reached. Try again in a little while.');
  }
  if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status}.`);
  return JSON.parse(response.body.toString('utf8'));
}

function gitBlobSha(buffer) {
  return crypto.createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
}

// Line endings can differ between a Windows checkout and the repository, so try both.
function matchesBlob(buffer, sha) {
  if (gitBlobSha(buffer) === sha) return true;
  const text = buffer.toString('latin1');
  return gitBlobSha(Buffer.from(text.replace(/\r\n/g, '\n'), 'latin1')) === sha
    || gitBlobSha(Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'latin1')) === sha;
}

function isProtected(relPath) {
  const segments = relPath.split('/');
  return segments.some((segment) => segment.startsWith('.'))
    || ['data', 'node_modules', 'update-backups'].includes(segments[0]);
}

function localPath(relPath) {
  if (!relPath || relPath.includes('\\') || path.posix.isAbsolute(relPath) || relPath.split('/').includes('..')) return null;
  const full = path.resolve(appDir, ...relPath.split('/'));
  return full.startsWith(appDir + path.sep) ? full : null;
}

async function checkForUpdates() {
  const config = readConfig();
  const base = { ...config, ...appMeta() };
  if (!config.repo) return { ...base, configured: false };
  if (config.mode === 'release') return checkRelease(config, base);

  const apiBase = `https://api.github.com/repos/${config.repo}`;
  const commit = await githubJson(`${apiBase}/commits/${encodeURI(config.branch)}`);
  const tree = await githubJson(`${apiBase}/git/trees/${commit.commit.tree.sha}?recursive=1`);

  const changes = [];
  for (const entry of tree.tree) {
    if (entry.type !== 'blob' || entry.mode === '120000' || isProtected(entry.path)) continue;
    const full = localPath(entry.path);
    if (!full) continue;
    let local = null;
    try {
      local = await fs.promises.readFile(full);
    } catch (error) {
      if (error.code !== 'ENOENT') continue;
    }
    if (local && matchesBlob(local, entry.sha)) continue;
    changes.push({ path: entry.path, sha: entry.sha, size: entry.size || 0, status: local ? 'modified' : 'new' });
  }

  return {
    ...base,
    configured: true,
    checkedAt: new Date().toISOString(),
    commit: {
      sha: commit.sha,
      message: String(commit.commit.message || '').split('\n')[0],
      date: commit.commit.committer && commit.commit.committer.date,
      author: commit.commit.author && commit.commit.author.name
    },
    changes,
    truncated: Boolean(tree.truncated),
    upToDate: changes.length === 0,
    needsInstall: changes.some((change) => ['package.json', 'package-lock.json'].includes(change.path))
  };
}

// ---------- Release mode ----------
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

function pickAsset(assets) {
  const files = (Array.isArray(assets) ? assets : [])
    .filter((asset) => asset && asset.name && asset.browser_download_url && asset.state !== 'starter')
    .filter((asset) => !/\.(?:blockmap|ya?ml|sha\d*|sig|txt)$/i.test(asset.name));
  const extensions = process.platform === 'win32' ? ['.exe', '.msi']
    : process.platform === 'darwin' ? ['.dmg', '.zip']
      : ['.appimage', '.deb', '.rpm'];
  for (const extension of extensions) {
    const matches = files.filter((asset) => asset.name.toLowerCase().endsWith(extension));
    if (matches.length === 0) continue;
    // A portable build wants the portable file; an installer build wants the setup file.
    const kind = (asset) => (isPortable()
      ? (/portable/i.test(asset.name) ? 3 : 0) - (/setup|installer/i.test(asset.name) ? 2 : 0)
      : (/setup|installer/i.test(asset.name) ? 1 : 0));
    const score = (asset) => (asset.name.toLowerCase().includes(process.arch) ? 2 : 0) + kind(asset);
    return matches.sort((a, b) => score(b) - score(a))[0];
  }
  return null;
}

async function fetchLatestRelease(repo) {
  const release = await githubJson(
    `https://api.github.com/repos/${repo}/releases/latest`,
    'No published release found. Publish a GitHub Release first (private repositories are not supported).'
  );
  const tag = String(release.tag_name || '');
  if (!/^v?\d+(?:\.\d+)*/i.test(tag)) throw new Error(`The latest release tag "${tag}" is not a version number such as v1.2.0.`);
  return { release, latest: tag.replace(/^v/i, ''), asset: pickAsset(release.assets) };
}

async function checkRelease(config, base) {
  const { release, latest, asset } = await fetchLatestRelease(config.repo);
  const hasUpdate = compareVersions(latest, app.getVersion()) > 0;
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
    hasUpdate,
    changes: [],
    upToDate: !hasUpdate
  };
}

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
      if (total > MAX_INSTALLER_BYTES) {
        response.resume();
        return fail(new Error('The installer is larger than expected.'));
      }
      const hash = crypto.createHash('sha256');
      out = fs.createWriteStream(dest);
      let received = 0;
      let lastPercent = -1;
      response.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_INSTALLER_BYTES) return request.destroy(new Error('The installer is larger than expected.'));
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

async function applyRelease(config, sender) {
  if (!config.repo) throw new Error('Set the GitHub repository first.');
  // Look the release up again here so the download address never comes from the window.
  const { latest, asset } = await fetchLatestRelease(config.repo);
  if (compareVersions(latest, app.getVersion()) <= 0) return { updated: 0, mode: 'release' };
  if (!asset) throw new Error(`Release ${latest} has no installer for this system. Attach one to the release.`);

  const url = new URL(asset.browser_download_url);
  if (url.hostname !== 'github.com' || !url.pathname.toLowerCase().startsWith(`/${config.repo.toLowerCase()}/releases/download/`)) {
    throw new Error('The installer is not hosted in the release of this repository.');
  }

  if (isPortable()) {
    // Fail early, before downloading, if the .exe's folder cannot be written to (for example Program Files).
    const probe = path.join(path.dirname(process.env.PORTABLE_EXECUTABLE_FILE), `.update-write-test-${process.pid}`);
    try {
      await fs.promises.writeFile(probe, '');
      await fs.promises.rm(probe, { force: true });
    } catch (error) {
      throw new Error('The folder this app runs from is not writable, so it cannot replace itself. Move the .exe to a folder you can write to, such as Documents or the Desktop.');
    }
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
    throw new Error('The downloaded installer does not match the size of the release file. Nothing was installed.');
  }
  // GitHub lists "sha256:<hex>" for release files; check it whenever it is available.
  const verified = typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(asset.digest);
  if (verified && asset.digest.slice(7).toLowerCase() !== result.sha256) {
    await discard();
    throw new Error("The downloaded installer did not match GitHub's checksum. Nothing was installed.");
  }

  const info = { updated: 1, mode: 'release', version: latest, file, verified, launched: false, quitting: false };
  if (isPortable()) {
    try {
      return await installPortable(file, asset.name, info);
    } catch (error) {
      error.message = `${error.message} (The download is at ${file}.)`;
      throw error;
    }
  }
  if (process.platform === 'linux') {
    shell.showItemInFolder(file);
    return info;
  }
  const problem = await shell.openPath(file);
  if (problem) throw new Error(`The installer was downloaded to ${file} but could not be started: ${problem}`);
  info.launched = true;
  if (process.platform === 'win32') {
    // The installer cannot replace files that are in use, so close the app once it has started.
    info.quitting = true;
    setTimeout(() => app.quit(), 1500);
  }
  return info;
}

// Portable build: put the new .exe next to the current one, move the running .exe aside (Windows lets you
// rename a running file but not overwrite it), start the new one and close this one.
async function installPortable(downloaded, assetName, info) {
  const current = process.env.PORTABLE_EXECUTABLE_FILE;
  const target = path.join(path.dirname(current), path.basename(assetName));
  const staged = `${target}.download`;
  const old = `${current}.old`;
  const rm = (file) => fs.promises.rm(file, { force: true }).catch(() => {});

  try {
    await fs.promises.copyFile(downloaded, staged);
  } catch (error) {
    await rm(staged);
    throw new Error(`Could not save the new version next to the app (${error.code || error.message}).`);
  }
  try {
    await rm(old);
    await fs.promises.rename(current, old);
  } catch (error) {
    await rm(staged);
    throw new Error(`Could not move the current app file aside (${error.code || error.message}).`);
  }
  const restore = async () => {
    await rm(staged);
    try {
      if (path.resolve(target).toLowerCase() !== path.resolve(current).toLowerCase()) await rm(target);
      await fs.promises.rename(old, current);
    } catch (error) { /* best effort */ }
  };
  try {
    await fs.promises.rename(staged, target);
    const env = { ...process.env };
    Object.keys(env).filter((key) => key.startsWith('PORTABLE_EXECUTABLE_')).forEach((key) => delete env[key]);
    const child = spawn(target, [], { detached: true, stdio: 'ignore', cwd: path.dirname(target), env });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  } catch (error) {
    await restore();
    throw new Error(`Could not start the new version (${error.code || error.message}). The old version was restored.`);
  }

  try {
    let list = [];
    try { list = JSON.parse(await fs.promises.readFile(cleanupListPath(), 'utf8')); } catch (error) { /* none yet */ }
    list = (Array.isArray(list) ? list : []).concat(old);
    await fs.promises.writeFile(cleanupListPath(), `${JSON.stringify(list, null, 2)}\n`, 'utf8');
  } catch (error) { /* the old file just stays until deleted by hand */ }

  Object.assign(info, { file: target, launched: true, quitting: true, portable: true });
  setTimeout(() => app.quit(), 1500);
  return info;
}

// Deletes the old portable .exe files that earlier updates renamed to ".old".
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

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function pruneBackups() {
  try {
    const names = (await fs.promises.readdir(backupRoot)).sort();
    await Promise.all(names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))
      .map((name) => fs.promises.rm(path.join(backupRoot, name), { recursive: true, force: true })));
  } catch (error) { /* nothing to prune */ }
}

async function applyUpdate(sender) {
  const config = readConfig();
  if (config.mode === 'release') return applyRelease(config, sender);
  if (app.isPackaged) throw new Error('This installed build cannot update from source files. Use release updates.');
  const result = await checkForUpdates();
  if (!result.configured) throw new Error('Set the GitHub repository first.');
  if (result.changes.length === 0) return { updated: 0 };
  if (result.changes.reduce((sum, change) => sum + change.size, 0) > MAX_DOWNLOAD_BYTES) throw new Error('The update is larger than expected.');

  const [owner, repo] = result.repo.split('/');
  // Download and verify everything first, so a network problem never leaves a half-updated app.
  const downloads = [];
  for (const change of result.changes) {
    const url = `https://raw.githubusercontent.com/${owner}/${repo}/${result.commit.sha}/${change.path.split('/').map(encodeURIComponent).join('/')}`;
    const response = await httpGet(url);
    if (response.status !== 200) throw new Error(`Could not download ${change.path} (HTTP ${response.status}).`);
    if (gitBlobSha(response.body) !== change.sha) throw new Error(`${change.path} did not match GitHub's checksum. Nothing was changed.`);
    downloads.push({ change, body: response.body });
  }

  const backupDir = path.join(backupRoot, stamp());
  const written = [];
  try {
    for (const { change, body } of downloads) {
      const target = localPath(change.path);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const backup = path.join(backupDir, ...change.path.split('/'));
      if (change.status === 'modified') {
        await fs.promises.mkdir(path.dirname(backup), { recursive: true });
        await fs.promises.copyFile(target, backup);
      }
      written.push({ target, backup, existed: change.status === 'modified' });
      const temp = `${target}.update-tmp`;
      await fs.promises.writeFile(temp, body);
      try {
        await fs.promises.rename(temp, target);
      } catch (error) {
        await fs.promises.writeFile(target, body);
        await fs.promises.rm(temp, { force: true });
      }
    }
  } catch (error) {
    for (const item of written.reverse()) {
      try {
        if (item.existed) await fs.promises.copyFile(item.backup, item.target);
        else await fs.promises.rm(item.target, { force: true });
      } catch (rollbackError) { /* best effort */ }
    }
    throw new Error(`Update failed and was rolled back: ${error.message}`);
  }
  await pruneBackups();
  return { updated: downloads.length, backupDir, needsInstall: result.needsInstall, commit: result.commit };
}

function restart() {
  app.relaunch();
  app.exit(0);
}

module.exports = { getInfo, saveConfig, checkForUpdates, applyUpdate, restart, cleanup };
