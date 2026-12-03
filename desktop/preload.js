'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petBridge', {
  onSignals: (cb) => ipcRenderer.on('pet:signals', (_event, data) => cb(data)),
  onPower: (cb) => ipcRenderer.on('pet:power', (_event, data) => cb(data)),
  onKey: (cb) => ipcRenderer.on('pet:key', () => cb()),
  onMouse: (cb) => ipcRenderer.on('pet:mouse', (_event, data) => cb(data)),
  onSetMode: (cb) => ipcRenderer.on('pet:set-mode', (_event, mode) => cb(mode)),
  onClickThrough: (cb) => ipcRenderer.on('pet:click-through', (_event, enabled) => cb(enabled)),
  onSedentaryReminder: (cb) => ipcRenderer.on('pet:sedentary-reminder', (_event, data) => cb(data)),
  resize: (expanded) => ipcRenderer.invoke('pet:resize', expanded),
  getConfig: () => ipcRenderer.invoke('pet:config:get'),
  setConfig: (patch) => ipcRenderer.invoke('pet:config:set', patch),
  getDailyStats: () => ipcRenderer.invoke('pet:stats:get'),
  addFocusMinutes: (minutes) => ipcRenderer.invoke('pet:stats:add-focus', minutes),
  syncMode: (mode) => ipcRenderer.send('pet:mode-sync', mode),
  syncActivity: (st) => ipcRenderer.send('pet:activity-sync', st || {}),
  setIgnoreMouse: (ignore) => ipcRenderer.send('pet:ignore-mouse', !!ignore),
  openAccessibility: () => ipcRenderer.send('pet:open-accessibility'),
  openExternal: (url) => ipcRenderer.send('pet:open-external', url),
  dragStart: () => ipcRenderer.send('pet:drag:start'),
  dragMove: (dx, dy) => ipcRenderer.send('pet:drag:move', { dx: dx, dy: dy }),
  dragEnd: () => ipcRenderer.send('pet:drag:end'),
  quit: () => ipcRenderer.send('pet:quit')
});
