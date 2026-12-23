'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tanay', {
  capture: {
    send: (arrayBuffer) => ipcRenderer.send('tanay:audio', arrayBuffer),
    fail: (message) => ipcRenderer.send('tanay:capture-error', String(message)),
  },
  // "Ready" means the page is listening. Announcing it when this preload ran let
  // a start sent at launch arrive before the page's handler, and get lost.
  onCommand: (cb) => {
    ipcRenderer.on('tanay:capture-command', (_e, cmd) => cb(cmd));
    ipcRenderer.send('tanay:capture-ready');
  },
});
