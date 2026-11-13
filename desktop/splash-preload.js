// @ts-check
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('splashApi', {
  onStatusUpdate: (callback) => {
    if (typeof callback === 'function') {
      ipcRenderer.on('status-update', (_, text) => callback(text));
    }
  },
});
