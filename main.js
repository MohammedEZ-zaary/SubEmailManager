const { app, BrowserWindow, dialog, ipcMain, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

// Keep a global reference of the window object
let mainWindow;
let localSaveQueue = Promise.resolve();
const localDataPath = path.join(__dirname, 'data', 'data.json');

function createWindow() {
  mainWindow = new BrowserWindow({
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

ipcMain.handle('clipboard:write', (_event, text) => {
  if (typeof text !== 'string') throw new Error('Clipboard content must be text.');
  clipboard.writeText(text);
});

ipcMain.handle('data:load-local', async () => {
  try {
    const content = await fs.promises.readFile(localDataPath, 'utf8');
    const data = JSON.parse(content);
    validateDataFile(data);
    return { found: true, content };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const legacyDataPath = path.join(app.getPath('userData'), 'data.json');
  try {
    const content = await fs.promises.readFile(legacyDataPath, 'utf8');
    const data = JSON.parse(content);
    validateDataFile(data);
    await fs.promises.mkdir(path.dirname(localDataPath), { recursive: true });
    await fs.promises.writeFile(localDataPath, content, 'utf8');
    return { found: true, content };
  } catch (error) {
    if (error.code === 'ENOENT') return { found: false };
    throw error;
  }
});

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

ipcMain.handle('data:save', async (_event, content) => {
  if (typeof content !== 'string') throw new Error('No JSON content was provided.');
  const data = JSON.parse(content);
  validateDataFile(data);

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save subscription data',
    defaultPath: 'email-subscriptions.json',
    filters: [{ name: 'JSON files', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };

  const targetPath = path.resolve(result.filePath);
  const schemaPath = path.resolve(__dirname, 'example-data-schema.json');
  if (targetPath.toLowerCase() === schemaPath.toLowerCase()) {
    throw new Error('The example-data-schema.json file is read-only. Choose a different file name.');
  }
  if (path.extname(targetPath).toLowerCase() !== '.json') {
    throw new Error('Choose a file name ending in .json.');
  }

  await fs.promises.writeFile(targetPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { canceled: false, filePath: targetPath };
});

ipcMain.handle('data:open', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open subscription data',
    properties: ['openFile'],
    filters: [{ name: 'JSON files', extensions: ['json'] }]
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true };

  const filePath = result.filePaths[0];
  const content = await fs.promises.readFile(filePath, 'utf8');
  const data = JSON.parse(content);
  validateDataFile(data);
  return { canceled: false, filePath, content };
});

// This method will be called when Electron has finished initialization
app.whenReady().then(() => {
  createWindow();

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