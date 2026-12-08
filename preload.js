'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rapa', {
  getState: () => ipcRenderer.invoke('get-state'),
  refresh: () => ipcRenderer.invoke('refresh'),
  restart: (unit) => ipcRenderer.invoke('restart', unit),
  runBackup: () => ipcRenderer.invoke('run-backup'),
  logs: (unit) => ipcRenderer.invoke('logs', unit),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  openSsh: () => ipcRenderer.invoke('open-ssh'),
  openRemote: () => ipcRenderer.invoke('open-remote'),
  openUrl: (u) => ipcRenderer.invoke('open-url', u),
  setPinned: (on) => ipcRenderer.invoke('set-pinned', on),
  hide: () => ipcRenderer.invoke('hide'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  quit: () => ipcRenderer.invoke('quit'),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
});
