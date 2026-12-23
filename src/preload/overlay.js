'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Only plain data crosses the bridge: no ipcRenderer object, no fs, no shell.
contextBridge.exposeInMainWorld('tanay', {
  platform: process.platform,
  onCaption: (cb) => ipcRenderer.on('tanay:caption', (_e, text) => cb(text)),
  onTranscript: (cb) => ipcRenderer.on('tanay:transcript', (_e, text) => cb(text)),
  onTranscriptReset: (cb) => ipcRenderer.on('tanay:transcript-reset', () => cb()),
  onAnswerStart: (cb) => ipcRenderer.on('tanay:answer-start', (_e, asked) => cb(asked)),
  onAnswerDelta: (cb) => ipcRenderer.on('tanay:answer-delta', (_e, text) => cb(text)),
  onAnswerEnd: (cb) => ipcRenderer.on('tanay:answer-end', () => cb()),
  onStatus: (cb) => ipcRenderer.on('tanay:status', (_e, s) => cb(s)),
  onError: (cb) => ipcRenderer.on('tanay:error', (_e, message) => cb(message)),
  onMeta: (cb) => ipcRenderer.on('tanay:meta', (_e, meta) => cb(meta)),
  onTextSize: (cb) => ipcRenderer.on('tanay:text-size', (_e, px) => cb(px)),
  onShot: (cb) => ipcRenderer.on('tanay:shot', (_e, payload) => cb(payload)),
  onSendRequest: (cb) => ipcRenderer.on('tanay:send', () => cb()),
  answer: () => ipcRenderer.send('tanay:answer'),
  listen: () => ipcRenderer.send('tanay:listen-toggle'),
  askText: (text, images) => ipcRenderer.send('tanay:ask-text', text, images),
  capture: () => ipcRenderer.invoke('tanay:capture'),
  clear: () => ipcRenderer.send('tanay:clear'),
  settings: () => ipcRenderer.send('tanay:settings'),
  openMicSettings: () => ipcRenderer.send('tanay:open-mic-settings'),
  openScreenSettings: () => ipcRenderer.send('tanay:open-screen-settings'),
  close: () => ipcRenderer.send('tanay:overlay-hide'),
  resize: (height) => ipcRenderer.send('tanay:overlay-resize', height),
});
