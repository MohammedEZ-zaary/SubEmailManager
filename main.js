const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const updater = require('./updater');

// Keep a global reference of the window object
let mainWindow;
let localSaveQueue = Promise.resolve();
let badSaveQueue = Promise.resolve();
// Where the data lives. A portable build unpacks itself to a temporary folder on every start (and an
// installed build's app folder is replaced on update), so the data must never be stored inside the app:
//  - portable .exe  -> a "data" folder next to the .exe (electron-builder sets PORTABLE_EXECUTABLE_DIR)
//  - other packaged -> the per-user app data folder
//  - from source    -> the project's "data" folder, as before
const dataDir = process.env.PORTABLE_EXECUTABLE_DIR
  ? path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data')
  : app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(__dirname, 'data');
const localDataPath = path.join(dataDir, 'data.json');
const badDataPath = path.join(dataDir, 'badRecords.json');

// Remote workers: their config file (remoteServerConfigData.json) and requests to the Remote Runner API.
require('./remoteServer').register(ipcMain, dataDir);
// Custom actions and the log of finished actions (remoteActionsData.json).
require('./remoteActionsStore').register(ipcMain, dataDir);
// Proxies page: health history, spare pool and replacements (proxyData.json).
require('./proxyStore').register(ipcMain, dataDir);

function createWindow() {
  // The built .exe already carries its icon (build/icon.ico); this sets it for `npm start` too.
  const iconPath = path.join(__dirname, 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    width: 1280,
    height: 850,
    minWidth: 760,
    minHeight: 600,
    title: 'Email Sub Manager',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  // Load the index.html file in the app's resources
  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  // Open DevTools in development mode (optional)
  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('closed', function () {
    mainWindow = null;
  });
}

function validateDataFile(data) {
  if (!data || typeof data !== 'object' || !data.actions || typeof data.actions !== 'object' || !Array.isArray(data.all_sub_lists)) {
    throw new Error('The JSON file must contain an actions object and an all_sub_lists array.');
  }
}

// Desktop notification, shown by Windows even when the app is in the background. Clicking it brings the
// window back, and the taskbar button flashes until the window is focused.
ipcMain.handle('app:notify', (_event, options) => {
  if (!Notification.isSupported()) return { shown: false };
  const title = String((options && options.title) || 'Email Sub Manager').slice(0, 100);
  const body = String((options && options.body) || '').slice(0, 300);
  const iconPath = path.join(__dirname, 'build', 'icon.png');
  const notification = new Notification({ title, body, ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}) });
  notification.on('click', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  notification.show();
  if (mainWindow && !mainWindow.isFocused()) mainWindow.flashFrame(true);
  return { shown: true };
});

ipcMain.handle('clipboard:write', (_event, text) => {
  if (typeof text !== 'string') throw new Error('Clipboard content must be text.');
  clipboard.writeText(text);
});

const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const stripBom = (text) => String(text).replace(/^\uFEFF/, '');

// Every folder a "data" folder could be in, most likely first. The first one is where data is saved.
function dataFolders() {
  const folders = [];
  const add = (folder) => { if (folder && !folders.some((known) => sameFile(known, folder))) folders.push(folder); };
  add(dataDir);
  if (process.env.PORTABLE_EXECUTABLE_DIR) add(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data'));
  if (process.env.PORTABLE_EXECUTABLE_FILE) add(path.join(path.dirname(process.env.PORTABLE_EXECUTABLE_FILE), 'data'));
  add(path.join(path.dirname(process.execPath), 'data'));
  add(path.join(process.cwd(), 'data'));
  add(path.join(__dirname, 'data'));
  add(path.join(app.getAppPath(), '..', 'data'));
  add(path.join(app.getPath('userData'), 'data'));
  add(app.getPath('userData'));
  return folders;
}

async function readIfExists(file) {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
}

// Finds data.json / badRecords.json: the main location first, then every other likely folder. A file found
// elsewhere is copied into the main location so it is found directly next time. A missing or empty file
// is not an error; a damaged one is, and the message says which file.
async function loadDataFile(targetPath, name) {
  const searched = [targetPath];
  const validate = (text, file) => {
    try {
      validateDataFile(JSON.parse(stripBom(text)));
    } catch (error) {
      throw new Error(`${file} is not a valid data file: ${error.message}`);
    }
  };

  const direct = await readIfExists(targetPath);
  if (direct !== null && direct.trim() !== '') {
    validate(direct, targetPath);
    return { found: true, content: stripBom(direct), filePath: targetPath };
  }

  for (const folder of dataFolders()) {
    const file = path.join(folder, name);
    if (sameFile(file, targetPath)) continue;
    searched.push(file);
    let text;
    try { text = await readIfExists(file); } catch (error) { continue; }
    if (text === null || text.trim() === '') continue;
    try { validate(text, file); } catch (error) { continue; }
    try {
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.promises.writeFile(targetPath, stripBom(text), 'utf8');
    } catch (error) { /* it is still loaded; saving reports a problem if the folder is not writable */ }
    return { found: true, content: stripBom(text), filePath: file };
  }
  return { found: false, searched };
}

ipcMain.handle('data:load-local', () => loadDataFile(localDataPath, 'data.json'));

ipcMain.handle('data:save-local', async (_event, content) => {
  if (typeof content !== 'string') throw new Error('No JSON content was provided.');
  const data = JSON.parse(content);
  validateDataFile(data);
  localSaveQueue = localSaveQueue.catch(() => {}).then(async () => {
    await fs.promises.mkdir(path.dirname(localDataPath), { recursive: true });
    await fs.promises.writeFile(localDataPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  });
  await localSaveQueue;
  return { filePath: localDataPath };
});

ipcMain.handle('bad:load-local', () => loadDataFile(badDataPath, 'badRecords.json'));

ipcMain.handle('bad:save-local', async (_event, content) => {
  if (typeof content !== 'string') throw new Error('No JSON content was provided.');
  const data = JSON.parse(content);
  validateDataFile(data);
  badSaveQueue = badSaveQueue.catch(() => {}).then(async () => {
    await fs.promises.mkdir(path.dirname(badDataPath), { recursive: true });
    await fs.promises.writeFile(badDataPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  });
  await badSaveQueue;
  return { filePath: badDataPath };
});

ipcMain.handle('update:get-config', () => updater.getInfo());
ipcMain.handle('update:set-config', (_event, config) => updater.saveConfig(config));
ipcMain.handle('update:check', () => updater.checkForUpdates());
ipcMain.handle('update:apply', (event) => updater.applyUpdate(event.sender));
ipcMain.handle('update:restart', () => updater.restart());

ipcMain.handle('data:export-excel', async (_event, list) => {
  if (!list || typeof list !== 'object' || !Array.isArray(list.email_list)) {
    throw new Error('The selected list does not contain valid email records.');
  }
  const safeName = String(list.name || 'subscription-list').replace(/[<>:"/\\|?*\x00-\x1F]/g, '-').trim() || 'subscription-list';
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Download subscription list as Excel',
    defaultPath: `${safeName}.xlsx`,
    filters: [{ name: 'Excel workbooks', extensions: ['xlsx'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  if (path.extname(result.filePath).toLowerCase() !== '.xlsx') {
    throw new Error('Choose a file name ending in .xlsx.');
  }

  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Email records');
  worksheet.columns = [
    { header: 'Email', key: 'email', width: 30 },
    { header: 'Password', key: 'password', width: 24 },
    { header: 'Proxy', key: 'proxy', width: 22 },
    { header: 'Proxy port', key: 'proxy_port', width: 14 },
    { header: 'Backup email', key: 'backup_email', width: 30 },
    { header: 'Authentication code', key: 'authontication_code', width: 38 },
    { header: 'Backup code', key: 'backup_code', width: 28 }
  ];
  list.email_list.forEach((email) => worksheet.addRow(email));
  worksheet.getRow(1).font = { bold: true };
  await workbook.xlsx.writeFile(result.filePath);
  return { canceled: false, filePath: result.filePath };
});

// Export / Import: one backup file that holds every data file of the app.
const BACKUP_FORMAT = 'email-sub-manager-backup';
const BACKUP_FILES = ['data.json', 'badRecords.json', 'remoteServerConfigData.json', 'remoteActionsData.json', 'proxyData.json'];

function parseFile(name, text) {
  try {
    return JSON.parse(stripBom(text));
  } catch (error) {
    throw new Error(`${name} is not valid JSON: ${error.message}`);
  }
}

ipcMain.handle('data:save', async (_event, content, badContent) => {
  if (typeof content !== 'string') throw new Error('No JSON content was provided.');
  // Main and Bad Records come from the window (newer than the disk); the rest are read from the data folder.
  const current = { 'data.json': content, 'badRecords.json': badContent };
  const files = {};
  for (const name of BACKUP_FILES) {
    const text = typeof current[name] === 'string' ? current[name] : await readIfExists(path.join(dataDir, name));
    if (text !== null && text.trim() !== '') files[name] = parseFile(name, text);
  }
  validateDataFile(files['data.json']);

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export all data',
    defaultPath: 'email-sub-manager-backup.json',
    filters: [{ name: 'JSON files', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };

  const targetPath = path.resolve(result.filePath);
  if (sameFile(targetPath, path.join(__dirname, 'example-data-schema.json'))) {
    throw new Error('The example-data-schema.json file is read-only. Choose a different file name.');
  }
  if (BACKUP_FILES.some((name) => sameFile(targetPath, path.join(dataDir, name)))) {
    throw new Error('That is one of the app\'s own data files. Save the backup under another name or folder.');
  }
  if (path.extname(targetPath).toLowerCase() !== '.json') {
    throw new Error('Choose a file name ending in .json.');
  }

  const backup = { format: BACKUP_FORMAT, exportedAt: new Date().toISOString(), files };
  await fs.promises.writeFile(targetPath, `${JSON.stringify(backup, null, 2)}\n`, 'utf8');
  return { canceled: false, filePath: targetPath, names: Object.keys(files) };
});

ipcMain.handle('data:open', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import data',
    properties: ['openFile'],
    filters: [{ name: 'JSON files', extensions: ['json'] }]
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true };

  const filePath = result.filePaths[0];
  const content = await fs.promises.readFile(filePath, 'utf8');
  const data = parseFile(filePath, content);
  // An older export (only data.json) is opened by the window as before.
  if (!data || data.format !== BACKUP_FORMAT) {
    validateDataFile(data);
    return { canceled: false, filePath, content: stripBom(content) };
  }

  // A full backup: check everything first, keep a copy of the current files, then replace them.
  const files = data.files || {};
  const names = BACKUP_FILES.filter((name) => files[name] && typeof files[name] === 'object');
  validateDataFile(files['data.json']);
  if (files['badRecords.json']) validateDataFile(files['badRecords.json']);
  const safetyDir = path.join(dataDir, `before-import-${Date.now()}`);
  await fs.promises.mkdir(safetyDir, { recursive: true });
  for (const name of BACKUP_FILES) {
    const text = await readIfExists(path.join(dataDir, name));
    if (text !== null) await fs.promises.writeFile(path.join(safetyDir, name), text, 'utf8');
  }
  for (const name of names) {
    await fs.promises.writeFile(path.join(dataDir, name), `${JSON.stringify(files[name], null, 2)}\n`, 'utf8');
  }
  return { canceled: false, filePath, restored: names };
});

// This method will be called when Electron has finished initialization
app.whenReady().then(() => {
  // Windows needs an app id to show notifications for this app.
  if (process.platform === 'win32') app.setAppUserModelId('com.emailsubmanager.app');
  // Remove the default menu bar (File, Edit, View, ...).
  Menu.setApplicationMenu(null);
  createWindow();
  // Remove the previous portable .exe that an update renamed (it may still be closing, so wait a bit).
  setTimeout(() => updater.cleanup().catch(() => {}), 10000);

  app.on('activate', function () {
    // On macOS, usually there is only one Browser Window open at a time
    if (mainWindow === null) {
      createWindow();
    }
  });
});

// This method will be called when Electron exits
app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});