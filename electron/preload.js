'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('boardpilotDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickDirectory: (defaultPath) => ipcRenderer.invoke('boardpilot:pick-directory', defaultPath),
});
