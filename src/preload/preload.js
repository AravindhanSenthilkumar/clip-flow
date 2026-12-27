'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function invokeSafe(channel, payload) {
  return ipcRenderer.invoke(channel, payload).catch((err) => {
    const msg = String(err?.message || 'Unexpected application error').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
    const normalized = new Error(msg);
    throw normalized;
  });
}

contextBridge.exposeInMainWorld('clipflow', {
  checkTools: () => invokeSafe('system:check-tools'),
  getPaths: () => invokeSafe('system:get-paths'),
  selectVideo: () => invokeSafe('dialog:select-video'),
  selectLogo: () => invokeSafe('dialog:select-logo'),

  loadLocalSource: (filePath) => invokeSafe('source:load-local', { filePath }),
  loadYoutubeSource: (url, rightsConfirmed) => invokeSafe('source:load-youtube', { url, rightsConfirmed }),

  listLogos: () => invokeSafe('logos:list'),
  uploadLogo: (payload) => invokeSafe('logos:upload', payload),
  deleteLogo: (logoId) => invokeSafe('logos:delete', { logoId }),

  generateAiMetadata: (payload) => invokeSafe('ai:metadata', payload),
  generateAiSubtitles: (payload) => invokeSafe('ai:subtitles', payload),

  renderClip: (payload) => invokeSafe('shorts:render', payload),
  cancelTasks: (progressIds) => invokeSafe('tasks:cancel', { progressIds }),
  getTaskProgress: (progressId) => invokeSafe('task:progress', progressId),

  getYoutubeStatus: () => invokeSafe('youtube:status'),
  disconnectYoutube: () => invokeSafe('youtube:disconnect'),
  connectYoutube: () => invokeSafe('youtube:connect'),
  getNextYoutubeSlots: (params) => invokeSafe('youtube:next-slots', params),
  uploadToYoutube: (payload) => invokeSafe('youtube:upload', payload),

  getInstagramStatus: () => invokeSafe('instagram:status'),
  uploadInstagramReel: (payload) => invokeSafe('instagram:upload', payload),

  saveLocalExports: (payload) => invokeSafe('export:save-local', payload),
  openFolder: (folderType) => invokeSafe('shell:open-folder', folderType),
  openExternal: (url) => invokeSafe('shell:open-external', url),

  getDroppedPath: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file);
      }
      return file?.path || '';
    } catch {
      return '';
    }
  },

  onTaskProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('task:progress', handler);
    return () => ipcRenderer.removeListener('task:progress', handler);
  },

  onYoutubeOAuthComplete: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('youtube:oauth-complete', handler);
    return () => ipcRenderer.removeListener('youtube:oauth-complete', handler);
  },

  onMenuAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('menu:action', handler);
    return () => ipcRenderer.removeListener('menu:action', handler);
  },
});
