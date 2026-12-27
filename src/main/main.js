'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  nativeTheme,
  protocol,
  shell,
} = require('electron');

const {
  ALLOWED_LOGO_EXTENSIONS,
  ALLOWED_VIDEO_EXTENSIONS,
  MAX_LOGO_BYTES,
  getRuntimePaths,
  ensureRuntimeDirectories,
  getGeminiApiKey,
} = require('./config');
const { checkSystemTools } = require('./tools');
const {
  canvasWorker,
  isHdr10Png,
  renderHdr10PreviewPng,
} = require('./imaging');
const {
  buildStoryboardPrompt,
  finalizeAiMetadata,
  generateWithFile,
} = require('./gemini');
const {
  extractClipAudioWav,
  transcribeClipAudio,
} = require('./subtitles');
const {
  createHttpError,
  probeVideo,
  validateYoutubeUrl,
  extractYoutubeVideoId,
  downloadYoutubeSource,
  resolveAndValidateSegments,
  extractStoryboardGrid,
  discoverFolderLogos,
  listCustomLogos,
  findCustomLogoFile,
  renderClip,
} = require('./media');
const {
  getYoutubeStatus,
  disconnectYoutube,
  connectYoutubeInteractive,
  getNextYoutubeSlots,
  uploadToYoutube,
} = require('./youtube');
const {
  getInstagramStatus,
  uploadInstagramReel,
} = require('./instagram');
const {
  saveLocalExports,
} = require('./localExport');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'clipflow-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

app.setName('Clipflow');

let paths = null;
const sourcesMap = new Map();
const youtubeCacheMap = new Map();
const renderedMap = new Map();
const activeTaskControllers = new Map();
const taskProgressMap = new Map();

let mainWindow = null;

function sendEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send(channel, payload);
  }
}

function setProgress(progressId, percent, stage, status = 'running') {
  const payload = { progressId, percent, stage, status };
  taskProgressMap.set(progressId, payload);
  sendEvent('task:progress', payload);
}

function getDialogParent() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

function mimeFromExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.webm': 'video/webm',
    '.avi': 'video/x-msvideo',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.tiff': 'image/tiff',
  };
  return map[ext] || 'application/octet-stream';
}

function serializeSource(source) {
  return {
    id: source.id,
    name: source.name,
    duration: source.duration,
    width: source.width,
    height: source.height,
    filePath: source.path,
    previewUrl: `clipflow-media://source/${source.id}`,
  };
}

async function registerVideoSource(filePath, displayName) {
  const info = await probeVideo(filePath);
  const source = {
    id: crypto.randomUUID().replace(/-/g, ''),
    path: filePath,
    name: displayName || path.basename(filePath),
    duration: info.duration,
    width: info.width,
    height: info.height,
    colorOptions: info.colorOptions,
  };
  sourcesMap.set(source.id, source);
  return source;
}

async function loadCachedYoutubeSource(videoId) {
  const inMem = youtubeCacheMap.get(videoId);
  if (inMem && fs.existsSync(inMem.path)) return inMem;

  const metaPath = path.join(paths.sourceDir, `youtube-${videoId}.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta?.videoId !== videoId || !meta?.filename || !meta?.name) return null;
    const ext = path.extname(meta.filename).toLowerCase();
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) return null;
    const sourcePath = path.join(paths.sourceDir, path.basename(meta.filename));
    if (!fs.existsSync(sourcePath)) return null;
    const source = await registerVideoSource(sourcePath, meta.name);
    youtubeCacheMap.set(videoId, source);
    return source;
  } catch {
    return null;
  }
}

async function saveCachedYoutubeSource(videoId, source) {
  const metaPath = path.join(paths.sourceDir, `youtube-${videoId}.json`);
  const tmpPath = `${metaPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(
    tmpPath,
    JSON.stringify({ videoId, filename: path.basename(source.path), name: source.name }),
    'utf8'
  );
  await fsp.rename(tmpPath, metaPath);
  youtubeCacheMap.set(videoId, source);
}

function resolveLogoFileById(logoId) {
  const folderLogos = discoverFolderLogos(paths);
  if (folderLogos.has(logoId)) return folderLogos.get(logoId).path;
  const custom = findCustomLogoFile(paths, logoId);
  if (custom) return custom.path;
  return null;
}

function buildLogoListResponse() {
  const items = [];
  const folderLogos = discoverFolderLogos(paths);
  for (const logo of folderLogos.values()) {
    items.push({
      id: logo.id,
      name: logo.name,
      url: `clipflow-media://logo/${logo.id}?v=${encodeURIComponent(logo.name)}`,
      isBuiltin: true,
      isHdr10: logo.isHdr10,
      source: 'folder',
    });
  }
  for (const logo of listCustomLogos(paths)) {
    items.push({
      id: logo.id,
      name: logo.name,
      url: `clipflow-media://logo/${logo.id}`,
      isBuiltin: false,
      isHdr10: logo.isHdr10,
      source: 'uploaded',
    });
  }
  const hasDefault = items.some((item) => item.id === 'default-logo');
  const defaultLogoId = hasDefault ? 'default-logo' : (items[0]?.id || 'none');
  return {
    logos: items,
    defaultLogoId,
    folderPath: paths.userLogoDir,
  };
}

function registerMediaProtocol() {
  protocol.handle('clipflow-media', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname === 'logo') {
        const logoId = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
        const filePath = resolveLogoFileById(logoId);
        if (!filePath || !fs.existsSync(filePath)) {
          return new Response('Logo not found', { status: 404 });
        }
        if (isHdr10Png(filePath)) {
          const previewBuf = await renderHdr10PreviewPng(filePath);
          return new Response(previewBuf, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Cache-Control': 'no-cache',
            },
          });
        }
        const buf = await fsp.readFile(filePath);
        return new Response(buf, {
          status: 200,
          headers: {
            'Content-Type': mimeFromExt(filePath),
            'Cache-Control': 'no-cache',
          },
        });
      }

      if (url.hostname === 'source') {
        const sourceId = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
        const source = sourcesMap.get(sourceId);
        if (!source || !fs.existsSync(source.path)) {
          return new Response('Source not found', { status: 404 });
        }
        const stat = await fsp.stat(source.path);
        const total = stat.size;
        const mime = mimeFromExt(source.path);
        const rangeHeader = request.headers.get('range');

        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
          if (!match) {
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` },
            });
          }
          let start = match[1] ? Number.parseInt(match[1], 10) : 0;
          let end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
          if (!match[1] && match[2]) {
            start = Math.max(0, total - Number.parseInt(match[2], 10));
            end = total - 1;
          }
          if (start >= total || end >= total || start > end) {
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` },
            });
          }
          const stream = fs.createReadStream(source.path, { start, end });
          return new Response(Readable.toWeb(stream), {
            status: 206,
            headers: {
              'Content-Type': mime,
              'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
            },
          });
        }

        const stream = fs.createReadStream(source.path);
        return new Response(Readable.toWeb(stream), {
          status: 200,
          headers: {
            'Content-Type': mime,
            'Content-Length': String(total),
            'Accept-Ranges': 'bytes',
          },
        });
      }

      return new Response('Not found', { status: 404 });
    } catch (err) {
      return new Response(err.message || 'Internal error', { status: 500 });
    }
  });
}

function cancelAllActiveTasks() {
  for (const controller of activeTaskControllers.values()) {
    try {
      controller.abort();
    } catch {
      // Ignore abort failures
    }
  }
  activeTaskControllers.clear();
}

function openDirectoryInFinder(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return shell.openPath(dirPath);
}

function buildMacMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Local Video…',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendEvent('menu:action', 'pick-local-video'),
        },
        { type: 'separator' },
        {
          label: 'Open Saved Shorts Folder',
          click: () => openDirectoryInFinder(paths.outputDir),
        },
        {
          label: 'Open Saved Reels Folder',
          click: () => openDirectoryInFinder(paths.reelDir),
        },
        {
          label: 'Open Extracted Clips Folder',
          click: () => openDirectoryInFinder(paths.clipsDir),
        },
        {
          label: 'Open Logo Folder',
          click: () => openDirectoryInFinder(paths.userLogoDir),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'View Engine Diagnostics…',
          click: async () => {
            const tools = await checkSystemTools();
            const diagText = [
              `Mode: Native Electron Desktop App (Node ${process.versions.node}, Electron ${process.versions.electron})`,
              `FFmpeg: ${tools.ffmpeg.available ? tools.ffmpeg.path : 'Missing'}`,
              `FFprobe: ${tools.ffprobe.available ? tools.ffprobe.path : 'Missing'}`,
              `yt-dlp: ${tools.ytdlp.available ? tools.ytdlp.path : 'Missing'}`,
              `Shorts Folder: ${paths.outputDir}`,
              `Reels Folder: ${paths.reelDir}`,
              `Clips Folder: ${paths.clipsDir}`,
              `Logos Folder: ${paths.userLogoDir}`,
              `YouTube Token: ${fs.existsSync(paths.youtubeTokenFile) ? 'Present' : 'Not signed in'}`,
            ].join('\n');
            dialog.showMessageBox(getDialogParent(), {
              type: 'info',
              title: 'Clipflow Engine Diagnostics',
              message: 'Clipflow Native macOS Desktop Engine',
              detail: diagText,
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    title: 'Clipflow',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 15 } : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131713' : '#f4f4ee',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(getDialogParent(), {
      type: 'question',
      buttons: ['Leave & Stop', 'Keep Working'],
      defaultId: 1,
      cancelId: 1,
      title: 'Clipflow is busy',
      message: 'Closing now will cancel the active rendering, extraction, or upload job.',
      detail: 'Are you sure you want to close Clipflow?',
    });
    if (choice === 0) {
      cancelAllActiveTasks();
      event.preventDefault();
    }
  });

  mainWindow.on('closed', () => {
    cancelAllActiveTasks();
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function registerIpcHandlers() {
  ipcMain.handle('system:check-tools', async () => checkSystemTools());

  ipcMain.handle('system:get-paths', async () => ({
    shortsFolder: path.resolve(paths.outputDir),
    reelsFolder: path.resolve(paths.reelDir),
    clipsFolder: path.resolve(paths.clipsDir),
    logosFolder: path.resolve(paths.userLogoDir),
  }));

  ipcMain.handle('dialog:select-video', async () => {
    const res = await dialog.showOpenDialog(getDialogParent(), {
      title: 'Select Source Video',
      properties: ['openFile'],
      filters: [{ name: 'Video Files', extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('dialog:select-logo', async () => {
    const res = await dialog.showOpenDialog(getDialogParent(), {
      title: 'Select Logo Image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tiff'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('source:load-local', async (_event, { filePath }) => {
    if (!filePath || typeof filePath !== 'string') {
      throw createHttpError(400, 'Choose a valid video file.');
    }
    const ext = path.extname(filePath).toLowerCase();
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      throw createHttpError(415, 'Choose a supported video file (MP4, MOV, MKV, WebM or AVI).');
    }
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size === 0) {
      throw createHttpError(400, 'The selected video file could not be read or is empty.');
    }
    const source = await registerVideoSource(filePath, path.basename(filePath));
    return serializeSource(source);
  });

  ipcMain.handle('source:load-youtube', async (_event, { url, rightsConfirmed }) => {
    if (!rightsConfirmed) {
      throw createHttpError(400, 'Confirm that you own or are authorized to reuse this video.');
    }
    validateYoutubeUrl(url);
    const videoId = extractYoutubeVideoId(url);
    if (videoId) {
      const cached = await loadCachedYoutubeSource(videoId);
      if (cached) return serializeSource(cached);
    }

    const controller = new AbortController();
    const taskId = `ytdl-${crypto.randomUUID()}`;
    activeTaskControllers.set(taskId, controller);
    try {
      const downloaded = await downloadYoutubeSource(url, paths.sourceDir, { signal: controller.signal });
      const source = await registerVideoSource(downloaded.path, downloaded.name);
      if (videoId) {
        await saveCachedYoutubeSource(videoId, source);
      }
      return serializeSource(source);
    } finally {
      activeTaskControllers.delete(taskId);
    }
  });

  ipcMain.handle('logos:list', async () => buildLogoListResponse());

  ipcMain.handle('logos:upload', async (_event, { filePath, fileName, base64Data }) => {
    await fsp.mkdir(paths.customLogoDir, { recursive: true });
    let rawName = fileName || (filePath ? path.basename(filePath) : 'logo.png');
    const ext = path.extname(rawName).toLowerCase();
    if (!ALLOWED_LOGO_EXTENSIONS.has(ext)) {
      throw createHttpError(415, 'Choose a supported image file (PNG, JPG, WebP, GIF, BMP, or TIFF).');
    }

    let contentBuf;
    if (filePath && fs.existsSync(filePath)) {
      contentBuf = await fsp.readFile(filePath);
    } else if (base64Data) {
      contentBuf = Buffer.from(base64Data, 'base64');
    } else {
      throw createHttpError(400, 'No logo file was provided.');
    }

    if (!contentBuf.length) throw createHttpError(400, 'The selected logo image is empty.');
    if (contentBuf.length > MAX_LOGO_BYTES) throw createHttpError(413, 'The logo image must be 25 MB or smaller.');

    const logoId = crypto.randomUUID().replace(/-/g, '');
    const destPath = path.join(paths.customLogoDir, `${logoId}${ext}`);
    await fsp.writeFile(destPath, contentBuf);

    const displayName = path.parse(rawName).name.slice(0, 60) || 'Custom Logo';
    await fsp.writeFile(
      path.join(paths.customLogoDir, `${logoId}.json`),
      JSON.stringify({ name: displayName }),
      'utf8'
    );

    return {
      id: logoId,
      name: displayName,
      url: `clipflow-media://logo/${logoId}`,
      isBuiltin: false,
      isHdr10: isHdr10Png(destPath),
      source: 'uploaded',
    };
  });

  ipcMain.handle('logos:delete', async (_event, { logoId }) => {
    if (!/^[a-f0-9]{32}$/.test(String(logoId || ''))) {
      throw createHttpError(400, 'Built-in folder logos cannot be deleted here.');
    }
    const metaPath = path.join(paths.customLogoDir, `${logoId}.json`);
    await fsp.unlink(metaPath).catch(() => {});
    for (const ext of ALLOWED_LOGO_EXTENSIONS) {
      await fsp.unlink(path.join(paths.customLogoDir, `${logoId}${ext}`)).catch(() => {});
    }
    return { deleted: true };
  });

  ipcMain.handle('ai:metadata', async (_event, request) => {
    const source = sourcesMap.get(request.sourceId);
    if (!source || !fs.existsSync(source.path)) {
      throw createHttpError(404, 'This source is no longer available. Load the video again.');
    }
    const { resolvedSegments, totalDuration } = resolveAndValidateSegments(
      request.segments,
      request.start,
      request.end,
      source.duration
    );

    await fsp.mkdir(paths.aiGridDir, { recursive: true });
    const gridPath = path.join(paths.aiGridDir, `grid_${crypto.randomUUID().replace(/-/g, '')}.jpg`);
    try {
      await extractStoryboardGrid(source.path, resolvedSegments, source.duration, gridPath);
      const prompt = buildStoryboardPrompt(totalDuration, request.aspectRatio || '9:16');
      const rawText = await generateWithFile(gridPath, prompt, { apiKey: getGeminiApiKey(paths) });
      return finalizeAiMetadata(rawText, {
        segments: resolvedSegments,
        clipType: request.clipType || 'short',
        aspectRatio: request.aspectRatio || '9:16',
      });
    } finally {
      await fsp.unlink(gridPath).catch(() => {});
    }
  });

  ipcMain.handle('ai:subtitles', async (_event, request) => {
    const source = sourcesMap.get(request.sourceId);
    if (!source || !fs.existsSync(source.path)) {
      throw createHttpError(404, 'This source is no longer available. Load the video again.');
    }
    const { resolvedSegments, totalDuration } = resolveAndValidateSegments(
      request.segments,
      request.start,
      request.end,
      source.duration
    );

    const wavPath = path.join(paths.subtitlesTmpDir, `sub_${crypto.randomUUID().replace(/-/g, '')}.wav`);
    try {
      await extractClipAudioWav(source.path, resolvedSegments, wavPath);
    } catch {
      await fsp.unlink(wavPath).catch(() => {});
      return {
        hasAudio: false,
        languageCode: 'none',
        languageName: 'No audio stream',
        confidence: 0,
        engine: 'none',
        cues: [],
      };
    }

    try {
      const result = await transcribeClipAudio(wavPath, totalDuration, paths);
      return {
        hasAudio: true,
        languageCode: result.languageCode || 'unknown',
        languageName: result.languageName || 'Unknown',
        confidence: Number(result.confidence || 0),
        engine: result.engine || 'gemini',
        cues: result.cues || [],
      };
    } finally {
      await fsp.unlink(wavPath).catch(() => {});
    }
  });

  ipcMain.handle('shorts:render', async (_event, request) => {
    const source = sourcesMap.get(request.sourceId);
    if (!source || !fs.existsSync(source.path)) {
      throw createHttpError(404, 'This source is no longer available. Load the video again.');
    }
    const progressId = request.progressId || crypto.randomUUID().replace(/-/g, '');
    const controller = new AbortController();
    activeTaskControllers.set(progressId, controller);

    try {
      const result = await renderClip(source, { ...request, progressId }, paths, {
        onProgress: (percent, stage, status) => setProgress(progressId, percent, stage, status),
        signal: controller.signal,
      });
      renderedMap.set(result.id, result.outputPath);
      return result;
    } finally {
      activeTaskControllers.delete(progressId);
    }
  });

  ipcMain.handle('tasks:cancel', async (_event, { progressIds = [] } = {}) => {
    let cancelled = 0;
    for (const id of progressIds) {
      const ctrl = activeTaskControllers.get(id);
      if (ctrl) {
        ctrl.abort();
        cancelled += 1;
      }
      setProgress(id, 100, 'Canceled', 'canceled');
    }
    return { cancelled };
  });

  ipcMain.handle('task:progress', async (_event, progressId) => {
    return taskProgressMap.get(progressId) || { percent: 0, stage: 'Waiting', status: 'running' };
  });

  ipcMain.handle('youtube:status', async () => getYoutubeStatus(paths));

  ipcMain.handle('youtube:disconnect', async () => disconnectYoutube(paths));

  ipcMain.handle('youtube:connect', async () => {
    const result = await connectYoutubeInteractive(paths, {
      openExternal: (url) => shell.openExternal(url),
      onComplete: (res) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.focus();
          sendEvent('youtube:oauth-complete', res);
        }
      },
    });
    return result;
  });

  ipcMain.handle('youtube:next-slots', async (_event, { count = 1, exclude = [] } = {}) => {
    return getNextYoutubeSlots(paths, { count, exclude });
  });

  ipcMain.handle('youtube:upload', async (_event, request) => {
    const renderedPath = renderedMap.get(request.renderedId);
    const progressId = request.progressId || crypto.randomUUID().replace(/-/g, '');
    const controller = new AbortController();
    activeTaskControllers.set(progressId, controller);

    try {
      return await uploadToYoutube(renderedPath, request, paths, {
        onProgress: (percent, stage, status) => setProgress(progressId, percent, stage, status),
        signal: controller.signal,
      });
    } finally {
      activeTaskControllers.delete(progressId);
    }
  });

  ipcMain.handle('instagram:status', async () => getInstagramStatus(paths));

  ipcMain.handle('instagram:upload', async (_event, request) => {
    const renderedPath = renderedMap.get(request.renderedId);
    const progressId = request.progressId || crypto.randomUUID().replace(/-/g, '');
    const controller = new AbortController();
    activeTaskControllers.set(progressId, controller);

    try {
      return await uploadInstagramReel(renderedPath, request, paths, {
        onProgress: (percent, stage, status) => setProgress(progressId, percent, stage, status),
        signal: controller.signal,
      });
    } finally {
      activeTaskControllers.delete(progressId);
    }
  });

  ipcMain.handle('export:save-local', async (_event, request) => {
    return saveLocalExports(request, renderedMap, paths);
  });

  ipcMain.handle('shell:open-folder', async (_event, folderType) => {
    const map = {
      shorts: paths.outputDir,
      reels: paths.reelDir,
      clips: paths.clipsDir,
      logos: paths.userLogoDir,
    };
    const target = map[folderType] || paths.outputDir;
    const err = await openDirectoryInFinder(target);
    return { opened: !err, path: target };
  });

  ipcMain.handle('shell:open-external', async (_event, url) => {
    if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
      await shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });
}

app.whenReady().then(() => {
  paths = ensureRuntimeDirectories(getRuntimePaths());
  if (process.platform === 'darwin' && app.dock && !app.isPackaged) {
    const devIcon = path.join(paths.appRoot, 'build', 'icon.png');
    if (fs.existsSync(devIcon)) {
      app.dock.setIcon(devIcon);
    }
  }
  registerMediaProtocol();
  buildMacMenu();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('before-quit', () => {
  cancelAllActiveTasks();
  canvasWorker.destroy();
});

app.on('window-all-closed', () => {
  cancelAllActiveTasks();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
