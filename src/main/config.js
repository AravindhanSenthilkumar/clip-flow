'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..', '..');

const MAX_SHORT_SECONDS = 180;
const MAX_VIDEO_SECONDS = 43200;
const MIN_INSTAGRAM_REEL_SECONDS = 3;
const MAX_INSTAGRAM_REEL_SECONDS = 900;
const MAX_INSTAGRAM_REEL_BYTES = 300 * 1024 * 1024;
const MAX_LOGO_BYTES = 25 * 1024 * 1024;

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);
const ALLOWED_LOGO_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff']);
const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
]);

const TARGET_SLOT_HOURS = [6, 13, 19]; // 6:00 AM, 1:00 PM, 7:00 PM IST
const MIN_SCHEDULE_BUFFER_MINUTES = 15;
const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];
const YOUTUBE_UPLOAD_DEFAULTS = {
  categoryId: '20',
  madeForKids: false,
  metadataLanguage: 'en-IN',
  gameTitleTag: 'Grand Theft Auto VI',
};

const GEMINI_DEFAULT_API_KEY = 'AQ.Ab8RN6K6WSOQcNxBaEogZvo5hUc7tDM7pHEKlep8ybdfjfV57g';

function getElectronApp() {
  try {
    const electron = require('electron');
    return electron && electron.app ? electron.app : null;
  } catch {
    return null;
  }
}

function safeGetElectronPath(electronApp, key, fallbackFn) {
  if (electronApp && typeof electronApp.getPath === 'function') {
    try {
      const resolved = electronApp.getPath(key);
      if (resolved) return resolved;
    } catch {
      // Fall through to OS fallback when a platform path key is unavailable
    }
  }
  return fallbackFn();
}

function getRuntimePaths(overrideApp) {
  const electronApp = overrideApp || getElectronApp();
  const isPackaged = Boolean(electronApp && electronApp.isPackaged);
  const envDataDir = (process.env.CLIPFLOW_DATA_DIR || '').trim();
  const homeDir = safeGetElectronPath(electronApp, 'home', () => os.homedir());

  let dataDir;
  let exportBaseDir;
  if (envDataDir) {
    dataDir = path.resolve(envDataDir);
    exportBaseDir = dataDir;
  } else if (isPackaged && electronApp) {
    const userDataDir = safeGetElectronPath(
      electronApp,
      'userData',
      () => path.join(homeDir, 'Library', 'Application Support', 'Clipflow')
    );
    const videosDir = safeGetElectronPath(
      electronApp,
      'videos',
      () => path.join(homeDir, 'Movies')
    );
    dataDir = path.join(userDataDir, 'data');
    exportBaseDir = path.join(videosDir, 'Clipflow');
  } else {
    dataDir = path.join(APP_ROOT, 'data');
    exportBaseDir = dataDir;
  }

  const resourcesRoot = isPackaged && process.resourcesPath ? process.resourcesPath : APP_ROOT;
  const userLogoDir = isPackaged && electronApp
    ? path.join(
        safeGetElectronPath(electronApp, 'userData', () => path.join(homeDir, 'Library', 'Application Support', 'Clipflow')),
        'logo'
      )
    : path.join(APP_ROOT, 'logo');

  const bundledLogoDir = path.join(resourcesRoot, 'logo');
  const rootFallbackLogo = path.join(bundledLogoDir, 'logo.png');

  return {
    appRoot: APP_ROOT,
    resourcesRoot,
    isPackaged,
    dataDir,
    exportBaseDir,
    sourceDir: path.join(dataDir, 'sources'),
    outputDir: path.join(exportBaseDir, 'shorts'),
    reelDir: path.join(exportBaseDir, 'reels'),
    clipsDir: path.join(exportBaseDir, 'clips'),
    instagramReelDir: path.join(dataDir, 'instagram-reels'),
    aiGridDir: path.join(dataDir, 'ai_grids'),
    subtitlesTmpDir: path.join(dataDir, 'subtitles_tmp'),
    customLogoDir: path.join(dataDir, 'logos'),
    userLogoDir,
    bundledLogoDir,
    rootFallbackLogo,
    keyFile: path.join(resourcesRoot, 'key', 'key.json'),
    legacyInstagramConfigFile: path.join(resourcesRoot, 'key', 'instagram_api_token.json'),
    legacyInstagramCredFile: path.join(resourcesRoot, 'key', 'instagram_api_token.txt'),
    legacySecretsFile: path.join(resourcesRoot, 'key', 'client_secrets.json'),
    youtubeTokenFile: path.join(dataDir, 'youtube-token.json'),
    uploadedShortsFile: path.join(dataDir, 'uploaded-shorts.json'),
  };
}

function ensureRuntimeDirectories(paths = getRuntimePaths()) {
  for (const dir of [
    paths.dataDir,
    paths.exportBaseDir,
    paths.sourceDir,
    paths.outputDir,
    paths.reelDir,
    paths.clipsDir,
    paths.instagramReelDir,
    paths.aiGridDir,
    paths.subtitlesTmpDir,
    paths.customLogoDir,
    paths.userLogoDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

function loadEnvFile(envPath = path.join(APP_ROOT, '.env')) {
  const vars = {};
  if (!fs.existsSync(envPath)) return vars;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      vars[key] = val;
    }
  } catch {
    // Ignore malformed .env
  }
  return vars;
}

function getSetting(name, fallback = '') {
  const envVal = (process.env[name] || '').trim();
  if (envVal) return envVal;
  const fileVars = loadEnvFile();
  if (fileVars[name]) return String(fileVars[name]).trim();
  return fallback;
}

function readJsonKeyFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Bundled resource directory might be read-only
      }
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readKeyBundle(paths = getRuntimePaths()) {
  const customKeyPath = getSetting('CLIPFLOW_KEY_FILE');
  const candidates = [
    customKeyPath ? path.resolve(customKeyPath) : '',
    paths.keyFile,
    path.join(APP_ROOT, 'key', 'key.json'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const parsed = readJsonKeyFile(candidate);
    if (parsed) return { data: parsed, filePath: candidate };
  }
  return { data: {}, filePath: null };
}

function getGeminiApiKey(paths = getRuntimePaths()) {
  const { data } = readKeyBundle(paths);
  const geminiCfg = data.gemini_config || data.gemini;
  if (geminiCfg && typeof geminiCfg === 'object' && geminiCfg.api_key) {
    return String(geminiCfg.api_key).trim();
  }
  const envKey = getSetting('GEMINI_API_KEY');
  if (envKey) return envKey;
  return GEMINI_DEFAULT_API_KEY;
}

module.exports = {
  APP_ROOT,
  MAX_SHORT_SECONDS,
  MAX_VIDEO_SECONDS,
  MIN_INSTAGRAM_REEL_SECONDS,
  MAX_INSTAGRAM_REEL_SECONDS,
  MAX_INSTAGRAM_REEL_BYTES,
  MAX_LOGO_BYTES,
  ALLOWED_VIDEO_EXTENSIONS,
  ALLOWED_LOGO_EXTENSIONS,
  ALLOWED_YOUTUBE_HOSTS,
  TARGET_SLOT_HOURS,
  MIN_SCHEDULE_BUFFER_MINUTES,
  YOUTUBE_SCOPES,
  YOUTUBE_UPLOAD_DEFAULTS,
  GEMINI_DEFAULT_API_KEY,
  getRuntimePaths,
  ensureRuntimeDirectories,
  loadEnvFile,
  getSetting,
  readJsonKeyFile,
  readKeyBundle,
  getGeminiApiKey,
};
