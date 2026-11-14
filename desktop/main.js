// @ts-check
const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { BackendManager } = require('./backend-manager');

// Ensure standard tool directories are present in PATH for macOS GUI launches
const standardDirs = [
  '/usr/local/bin',
  '/usr/local/sbin',
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];
const currentPath = process.env.PATH || '';
const pathList = currentPath.split(path.delimiter);
const missingDirs = standardDirs.filter((dir) => fs.existsSync(dir) && !pathList.includes(dir));
if (missingDirs.length > 0) {
  process.env.PATH = [...missingDirs, ...pathList].join(path.delimiter);
}

// Enforce single instance lock
const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
  process.exit(0);
}

const isDev = process.argv.includes('--dev') || process.env.ELECTRON_DEV === '1';
const projectRoot = path.resolve(__dirname, '..');
const iconPath = path.join(projectRoot, 'logo.png');

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {BrowserWindow | null} */
let splashWindow = null;
let isQuitting = false;

// Handle secondary instance launch
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    try {
      mainWindow.webContents.reloadIgnoringCache();
    } catch {
      // Ignore if webContents not yet ready
    }
  }
});

/**
 * Checks if any source file in frontend/src is newer than the built dist/index.html.
 * @param {string} distIndexPath
 * @returns {boolean}
 */
function isFrontendOutdated(distIndexPath) {
  if (!fs.existsSync(distIndexPath)) {
    return true;
  }
  const distMtime = fs.statSync(distIndexPath).mtimeMs;
  const srcDir = path.join(projectRoot, 'frontend', 'src');
  if (!fs.existsSync(srcDir)) {
    return false;
  }

  /**
   * @param {string} dir
   * @returns {boolean}
   */
  function scanDir(dir) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (scanDir(fullPath)) return true;
        } else if (entry.isFile()) {
          const stat = fs.statSync(fullPath);
          if (stat.mtimeMs > distMtime) {
            return true;
          }
        }
      }
    } catch {
      // Ignore transient access errors
    }
    return false;
  }

  return scanDir(srcDir);
}

/**
 * Ensures the Angular frontend is compiled in production mode.
 * Automatically rebuilds if dist is missing or if frontend/src files were modified.
 * Gracefully falls back to existing compiled assets if rebuild is interrupted.
 * @param {(status: string) => void} [onStatusUpdate]
 */
function ensureFrontendBuilt(onStatusUpdate) {
  const distIndex = path.join(
    projectRoot,
    'frontend',
    'dist',
    'frontend',
    'browser',
    'index.html'
  );

  const distExists = fs.existsSync(distIndex);
  const needsBuild = !distExists || isFrontendOutdated(distIndex);

  if (needsBuild && !isDev) {
    if (onStatusUpdate) onStatusUpdate('Compiling updated frontend assets...');
    try {
      execSync('npm run --prefix frontend build', {
        cwd: projectRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf-8',
        env: {
          ...process.env,
          PATH: [
            '/usr/local/bin',
            '/usr/local/sbin',
            '/opt/homebrew/bin',
            '/opt/homebrew/sbin',
            '/usr/bin',
            '/bin',
            '/usr/sbin',
            '/sbin',
            process.env.PATH || '',
          ].join(path.delimiter),
        },
        timeout: 120000,
      });
    } catch (err) {
      // If compiled bundle already exists, never crash startup; continue with existing build
      if (fs.existsSync(distIndex)) {
        console.warn('Frontend rebuild skipped or interrupted; continuing with existing compiled build.');
        return;
      }
      throw new Error(
        `Failed to compile Angular frontend.\n\nPlease run 'npm run --prefix frontend build' manually.`
      );
    }
  }
}

/**
 * Creates the splash loading screen.
 */
function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 380,
    height: 280,
    resizable: false,
    frame: false,
    alwaysOnTop: true,
    center: true,
    show: false,
    icon: iconPath,
    backgroundColor: '#fbfcf9',
    transparent: process.platform === 'darwin',
    webPreferences: {
      preload: path.join(__dirname, 'splash-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.show();
    }
  });
}

/**
 * Creates and displays the main application window.
 * @param {string} startUrl
 */
function createMainWindow(startUrl) {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1080,
    minHeight: 720,
    show: false,
    center: true,
    icon: iconPath,
    backgroundColor: '#fbfcf9',
    title: 'Clipflow',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Handle external link clicks (target="_blank", window.open)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isValidExternalUrl(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Intercept navigation to prevent navigating away from Clipflow SPA
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      const isLocal =
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.protocol === 'file:';

      if (!isLocal) {
        event.preventDefault();
        if (isValidExternalUrl(targetUrl)) {
          shell.openExternal(targetUrl);
        }
      }
    } catch {
      // Allow relative/in-app navigation
    }
  });

  // Handle renderer crash
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('Renderer process gone:', details);
    if (details.reason !== 'clean-exit') {
      dialog
        .showMessageBox(mainWindow, {
          type: 'error',
          title: 'Clipflow Display Error',
          message: 'The user interface encountered an unexpected crash.',
          detail: `Reason: ${details.reason} (exitCode: ${details.exitCode})`,
          buttons: ['Reload Interface', 'Quit App'],
          defaultId: 0,
        })
        .then(({ response }) => {
          if (response === 0 && mainWindow) {
            mainWindow.reload();
          } else {
            app.quit();
          }
        });
    }
  });

  // Clear cache before loading so modified frontend assets always reflect immediately
  mainWindow.webContents.session
    .clearCache()
    .catch(() => {})
    .finally(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(startUrl);
      }
    });

  mainWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.close();
      splashWindow = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * Validates that a URL is safe to open externally.
 * @param {string} url
 * @returns {boolean}
 */
function isValidExternalUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Builds the native application menu with platform keyboard shortcuts.
 */
function setupMenu() {
  const isMac = process.platform === 'darwin';

  /** @type {Array<import('electron').MenuItemConstructorOptions>} */
  const template = [
    ...(isMac
      ? [
          {
            label: 'Clipflow',
            submenu: [
              { role: 'about', label: 'About Clipflow' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide', label: 'Hide Clipflow' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit', label: 'Quit Clipflow' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        ...(isMac ? [] : [{ role: 'quit', label: 'Exit' }]),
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
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [
              { type: 'separator' },
              { role: 'front', label: 'Bring All to Front' },
              { type: 'separator' },
              { role: 'window' },
            ]
          : [{ role: 'close' }]),
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Clipflow Documentation',
          click: async () => {
            await shell.openExternal('https://github.com');
          },
        },
      ],
    },
  ];

  // Remove empty File menu on macOS
  if (isMac && template[1] && (!template[1].submenu || template[1].submenu.length === 0)) {
    template.splice(1, 1);
  }

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// IPC Handlers
ipcMain.handle('open-external', async (_, url) => {
  if (isValidExternalUrl(url)) {
    await shell.openExternal(url);
    return true;
  }
  return false;
});

// App Lifecycle
const backendManager = new BackendManager({
  projectRoot,
  port: parseInt(process.env.CLIPFLOW_PORT || '8000', 10),
  host: '127.0.0.1',
  onUnexpectedExit: (err) => {
    if (isQuitting) return;
    dialog
      .showMessageBox({
        type: 'error',
        title: 'Clipflow Media Engine Stopped',
        message: 'The background media processing engine stopped unexpectedly.',
        detail: err.message,
        buttons: ['Restart App', 'Quit'],
        defaultId: 0,
      })
      .then(({ response }) => {
        if (response === 0) {
          app.relaunch();
          app.exit(0);
        } else {
          app.quit();
        }
      });
  },
});

app.whenReady().then(async () => {
  setupMenu();
  createSplashWindow();

  try {
    ensureFrontendBuilt((status) => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.webContents.send('status-update', status);
      }
    });

    const { url } = await backendManager.start((status) => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.webContents.send('status-update', status);
      }
    });

    const targetUrl = isDev ? 'http://localhost:4200' : url;
    createMainWindow(targetUrl);
  } catch (error) {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.close();
      splashWindow = null;
    }

    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox(
      'Clipflow Startup Failed',
      `Could not initialize Clipflow desktop application.\n\n${message}`
    );
    app.quit();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && mainWindow) {
      mainWindow.show();
    }
  });
});

// Process signal traps & graceful shutdown
async function gracefulShutdown() {
  if (isQuitting) return;
  isQuitting = true;

  try {
    await backendManager.stop();
  } finally {
    app.exit(0);
  }
}

app.on('before-quit', async (event) => {
  if (!isQuitting) {
    event.preventDefault();
    await gracefulShutdown();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

process.on('SIGINT', () => {
  gracefulShutdown();
});

process.on('SIGTERM', () => {
  gracefulShutdown();
});
