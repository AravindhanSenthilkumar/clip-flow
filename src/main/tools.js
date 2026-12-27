'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const EXTRA_PATHS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/opt/anaconda3/bin',
  '/Library/Frameworks/Python.framework/Versions/Current/bin',
  '/opt/local/bin',
  '/usr/bin',
  '/bin',
];

function getAugmentedEnv(baseEnv = process.env) {
  const current = baseEnv.PATH || '';
  const merged = [];
  for (const segment of [...EXTRA_PATHS, ...current.split(path.delimiter)]) {
    const clean = (segment || '').trim();
    if (clean && !merged.includes(clean)) {
      merged.push(clean);
    }
  }
  return {
    ...baseEnv,
    PATH: merged.join(path.delimiter),
  };
}

function resolveExecutable(name, customEnv = getAugmentedEnv()) {
  const dirs = (customEnv.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Keep scanning
    }
  }
  return null;
}

async function probeBinaryVersion(binPath, args, env) {
  if (!binPath) return { available: false, path: null, version: null, error: 'Not found on PATH' };
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, { env, timeout: 5000 });
    const firstLine = (stdout || stderr || '').trim().split(/\r?\n/)[0] || '';
    return {
      available: true,
      path: binPath,
      version: firstLine.slice(0, 100),
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      path: binPath,
      version: null,
      error: err.message || 'Execution failed',
    };
  }
}

async function checkSystemTools() {
  const env = getAugmentedEnv();
  const ffmpegPath = resolveExecutable('ffmpeg', env);
  const ffprobePath = resolveExecutable('ffprobe', env);
  const ytdlpPath = resolveExecutable('yt-dlp', env);
  const whisperCliPath = resolveExecutable('whisper-cli', env);

  const [ffmpeg, ffprobe, ytdlp, whisperCli] = await Promise.all([
    probeBinaryVersion(ffmpegPath, ['-version'], env),
    probeBinaryVersion(ffprobePath, ['-version'], env),
    probeBinaryVersion(ytdlpPath, ['--version'], env),
    probeBinaryVersion(whisperCliPath, ['--help'], env),
  ]);

  return {
    ffmpeg,
    ffprobe,
    ytdlp,
    whisperCli,
  };
}

function requireBinary(name) {
  const env = getAugmentedEnv();
  const resolved = resolveExecutable(name, env);
  if (!resolved) {
    const err = new Error(`${name} is required. Install it (for example via Homebrew) and try again.`);
    err.code = 'MISSING_TOOL';
    err.statusCode = 503;
    throw err;
  }
  return { path: resolved, env };
}

module.exports = {
  getAugmentedEnv,
  resolveExecutable,
  checkSystemTools,
  requireBinary,
};
