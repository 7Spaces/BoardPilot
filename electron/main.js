'use strict';

const path = require('path');
const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { createBoardPilotServer } = require('../server/index');

let mainWindow = null;
let bpInstance = null;

async function isBoardPilotRunning(url) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 700);
    const res = await fetch(`${url}/api/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && data.ok && data.name === 'BoardPilot');
  } catch {
    return false;
  }
}

async function startBackend() {
  const desiredPort = Number(process.env.PORT || 3456);
  const desiredUrl = `http://127.0.0.1:${desiredPort}`;
  if (await isBoardPilotRunning(desiredUrl)) {
    return { url: desiredUrl, port: desiredPort, external: true };
  }
  try {
    bpInstance = createBoardPilotServer({ port: desiredPort, host: '127.0.0.1' });
    return await bpInstance.start();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      if (await isBoardPilotRunning(desiredUrl)) {
        bpInstance = null;
        return { url: desiredUrl, port: desiredPort, external: true };
      }
      // Fallback to an ephemeral port if 3456 is occupied by another unrelated app
      bpInstance = createBoardPilotServer({ port: 0, host: '127.0.0.1' });
      return await bpInstance.start();
    }
    throw err;
  }
}

async function createWindow() {
  const { url } = await startBackend();

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: 'BoardPilot',
    backgroundColor: '#0c0f14',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    shell.openExternal(targetUrl);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(url);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('boardpilot:pick-directory', async (_event, defaultPath) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Folder',
    defaultPath: defaultPath || undefined,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths?.length) return null;
  return res.filePaths[0];
});

app.whenReady().then(createWindow).catch((err) => {
  console.error('[BoardPilot Desktop] Failed to launch:', err);
  app.quit();
});

app.on('window-all-closed', () => {
  if (bpInstance) bpInstance.stop();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on('before-quit', () => {
  if (bpInstance) bpInstance.stop();
});
