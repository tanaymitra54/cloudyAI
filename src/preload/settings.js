'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tanaySettings', {
  get: () => ipcRenderer.invoke('settings:get'),
  models: () => ipcRenderer.invoke('settings:models'),
  save: (payload) => ipcRenderer.invoke('settings:save', payload),
  look: (patch, save) => ipcRenderer.send('settings:look', patch, save),
  onLook: (cb) => ipcRenderer.on('settings:look', (_e, look) => cb(look)),
  resetShortcuts: () => ipcRenderer.invoke('settings:reset-shortcuts'),
  pickDocument: (kind) => ipcRenderer.invoke('settings:pick-document', kind),
  clearDocument: (kind) => ipcRenderer.invoke('settings:clear-document', kind),
  openConfig: () => ipcRenderer.send('settings:open-config'),
  close: () => ipcRenderer.send('settings:close'),
});
