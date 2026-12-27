'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const {
  ALLOWED_VIDEO_EXTENSIONS,
  ALLOWED_LOGO_EXTENSIONS,
  ALLOWED_YOUTUBE_HOSTS,
  MAX_SHORT_SECONDS,
  MAX_VIDEO_SECONDS,
  MIN_INSTAGRAM_REEL_SECONDS,
  MAX_INSTAGRAM_REEL_SECONDS,
} = require('./config');
const { requireBinary } = require('./tools');
const { isHdr10Png, prepareLogoWatermark } = require('./imaging');
const { buildSubtitleFfconcatOverlay } = require('./subtitles');

const execFileAsync = promisify(execFile);

function createHttpError(statusCode, detail) {
  const err = new Error(detail);
  err.statusCode = statusCode;
  err.detail = detail;
  return err;
}

function sanitizeFilename(name, maxLength = 120) {
  return String(name || '')
    .replace(/[\\/*?:"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, maxLength)
    .trim();
}

async function probeVideo(filePath) {
  const { path: ffprobeBin, env } = requireBinary('ffprobe');
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      ffprobeBin,
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,color_range,color_space,color_transfer,color_primaries:format=duration',
        '-of', 'json',
        filePath,
      ],
      { env, timeout: 60000 }
    ));
  } catch (err) {
    if (err.killed) {
      throw createHttpError(422, 'Could not inspect the video before the probe timed out.');
    }
    throw createHttpError(422, 'Could not read this video. Check that it is a valid, supported video file.');
  }

  let details;
  try {
    details = JSON.parse(stdout);
  } catch {
    throw createHttpError(422, 'Could not read this video. Check that it is a valid, supported video file.');
  }

  const stream = details?.streams?.[0];
  const durationVal = details?.format?.duration;
  if (!stream || durationVal == null) {
    throw createHttpError(422, 'Could not read this video. Check that it is a valid, supported video file.');
  }

  const duration = Number(durationVal);
  const width = Number.parseInt(stream.width, 10);
  const height = Number.parseInt(stream.height, 10);
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw createHttpError(422, 'The video has invalid dimensions or duration.');
  }

  const colorMap = [
    ['color_primaries', '-color_primaries'],
    ['color_transfer', '-color_trc'],
    ['color_space', '-colorspace'],
    ['color_range', '-color_range'],
  ];
  const colorOptions = [];
  for (const [key, flag] of colorMap) {
    const val = stream[key];
    if (val && val !== 'unknown') {
      colorOptions.push(flag, val);
    }
  }

  return { duration, width, height, colorOptions };
}

async function hasAudioStream(filePath) {
  try {
    const { path: ffprobeBin, env } = requireBinary('ffprobe');
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'json', filePath],
      { env, timeout: 10000 }
    );
    const details = JSON.parse(stdout);
    return Array.isArray(details?.streams) && details.streams.length > 0;
  } catch {
    return false;
  }
}

function validateYoutubeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw createHttpError(400, 'Enter a valid HTTPS URL from youtube.com or youtu.be.');
  }
  if (
    parsed.protocol !== 'https:'
    || !ALLOWED_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())
    || parsed.username
    || parsed.password
    || (parsed.port && parsed.port !== '443')
  ) {
    throw createHttpError(400, 'Enter a valid HTTPS URL from youtube.com or youtu.be.');
  }
}

function extractYoutubeVideoId(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    let candidate = '';
    if (parsed.hostname === 'youtu.be' || parsed.hostname === 'www.youtu.be') {
      candidate = parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
    } else {
      const qId = parsed.searchParams.get('v');
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (qId) candidate = qId;
      else if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) candidate = parts[1];
    }
    return /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

async function downloadYoutubeSource(url, sourceDir, { signal } = {}) {
  const { path: ytdlpBin, env } = requireBinary('yt-dlp');
  await fsp.mkdir(sourceDir, { recursive: true });
  const downloadId = crypto.randomUUID().replace(/-/g, '');
  const downloadDir = path.join(sourceDir, downloadId);
  await fsp.mkdir(downloadDir, { recursive: true });

  const outTemplate = path.join(downloadDir, 'source.%(ext)s');
  try {
    await new Promise((resolve, reject) => {
      const proc = spawn(
        ytdlpBin,
        [
          '-f', 'bestvideo*+bestaudio/best',
          '--merge-output-format', 'mkv',
          '--no-playlist',
          '--retries', '3',
          '--fragment-retries', '3',
          '--quiet',
          '--no-warnings',
          '-o', outTemplate,
          url,
        ],
        { env }
      );
      let stderr = '';
      const onAbort = () => {
        proc.kill('SIGTERM');
        reject(createHttpError(409, 'Download canceled.'));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      proc.stderr?.on('data', (c) => { stderr += c.toString(); });
      proc.on('error', (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      });
      proc.on('close', (code) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(createHttpError(422, 'Could not download that video. Check that the link is public and valid, then try again.'));
      });
    });

    const entries = await fsp.readdir(downloadDir);
    const candidates = [];
    for (const entry of entries) {
      if (!entry.startsWith('source.')) continue;
      const full = path.join(downloadDir, entry);
      const stat = await fsp.stat(full);
      const ext = path.extname(entry).toLowerCase();
      if (stat.isFile() && ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
        candidates.push({ path: full, size: stat.size, ext });
      }
    }
    if (!candidates.length) {
      throw createHttpError(422, 'The video download did not produce a supported media file.');
    }
    candidates.sort((a, b) => b.size - a.size);
    const best = candidates[0];
    const finalPath = path.join(sourceDir, `${downloadId}${best.ext}`);
    await fsp.rename(best.path, finalPath);
    return {
      downloadId,
      path: finalPath,
      name: `YouTube video ${downloadId.slice(0, 8)}`,
    };
  } finally {
    await fsp.rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveAndValidateSegments(segments, start, end, sourceDuration) {
  let resolved = [];
  if (Array.isArray(segments) && segments.length) {
    resolved = segments.map((s) => ({ start: Number(s.start), end: Number(s.end) }));
  } else if (start != null && end != null) {
    resolved = [{ start: Number(start), end: Number(end) }];
  }
  if (!resolved.length) {
    throw createHttpError(422, 'At least one timing segment is required.');
  }
  let totalDuration = 0;
  resolved.forEach((seg, idx) => {
    if (!Number.isFinite(seg.start) || seg.start < 0) {
      throw createHttpError(422, `Cut ${idx + 1} start time cannot be negative.`);
    }
    if (!Number.isFinite(seg.end) || seg.end <= seg.start) {
      throw createHttpError(422, `Cut ${idx + 1} end time must be greater than start time.`);
    }
    if (seg.end > sourceDuration) {
      throw createHttpError(422, `Cut ${idx + 1} end time exceeds the source video duration.`);
    }
    totalDuration += seg.end - seg.start;
  });
  if (totalDuration <= 0) {
    throw createHttpError(422, 'Invalid clip range: total duration must be greater than zero.');
  }
  return { resolvedSegments: resolved, totalDuration };
}

function sampleStoryboardTimestamps(segments, sourceDuration, targetSamples = 24) {
  const totalDur = segments.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
  if (totalDur <= 0) return [0];

  const counts = [];
  let remaining = targetSamples;
  segments.forEach((seg, idx) => {
    let count;
    if (idx === segments.length - 1) {
      count = Math.max(1, remaining);
    } else {
      const share = Math.round(((seg.end - seg.start) / totalDur) * targetSamples);
      const leftSegs = segments.length - idx - 1;
      count = Math.max(1, Math.min(share, remaining - leftSegs));
    }
    counts.push(count);
    remaining -= count;
  });

  const maxSafe = Math.max(0, sourceDuration - 0.25);
  const timestamps = [];
  segments.forEach((seg, sIdx) => {
    const segStart = Math.max(0, seg.start);
    const segEnd = maxSafe > segStart ? Math.min(seg.end, maxSafe) : seg.end;
    const segSpan = Math.max(0, segEnd - segStart);
    const c = counts[sIdx];
    for (let i = 0; i < c; i += 1) {
      const frac = c > 1 ? (i + 0.5) / c : 0.5;
      const t = segStart + frac * segSpan;
      timestamps.push(Math.max(0, Math.min(t, segEnd)));
    }
  });
  return timestamps;
}

async function extractStoryboardGrid(sourcePath, segments, sourceDuration, gridPath) {
  const { path: ffmpegBin, env } = requireBinary('ffmpeg');
  await fsp.mkdir(path.dirname(gridPath), { recursive: true });
  const timestamps = sampleStoryboardTimestamps(segments, sourceDuration, 24);
  const cols = 6;
  const rows = Math.max(1, Math.ceil(timestamps.length / cols));

  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  const filters = [];
  const concatIns = [];
  timestamps.forEach((ts, idx) => {
    args.push('-ss', ts.toFixed(3), '-t', '1.0', '-i', sourcePath);
    filters.push(`[${idx}:v]trim=end_frame=1,scale=512:288,setpts=PTS-STARTPTS[v${idx}]`);
    concatIns.push(`[v${idx}]`);
  });
  args.push(
    '-filter_complex', `${filters.join(';')};${concatIns.join('')}concat=n=${timestamps.length}:v=1:a=0,tile=${cols}x${rows}`,
    '-frames:v', '1',
    '-q:v', '2',
    gridPath
  );

  try {
    await execFileAsync(ffmpegBin, args, { env, timeout: 120000 });
  } catch {
    const seg0 = segments[0];
    const seg0Dur = Math.max(0.5, seg0.end - seg0.start);
    try {
      await execFileAsync(
        ffmpegBin,
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-skip_frame', 'nokey',
          '-ss', seg0.start.toFixed(3),
          '-t', seg0Dur.toFixed(3),
          '-i', sourcePath,
          '-fps_mode', 'vfr',
          '-vf', `scale=512:288,tile=${cols}x${rows}`,
          '-frames:v', '1',
          '-q:v', '2',
          gridPath,
        ],
        { env, timeout: 120000 }
      );
    } catch (fbErr) {
      if (fbErr.killed) {
        throw createHttpError(504, 'Timed out while generating video storyboard.');
      }
      throw createHttpError(500, 'Could not extract video storyboard frame.');
    }
  }

  const stat = await fsp.stat(gridPath).catch(() => null);
  if (!stat || stat.size === 0) {
    throw createHttpError(500, 'Generated storyboard frame was empty.');
  }
  return gridPath;
}

function targetRenderDimensions(sourceWidth, sourceHeight, isLandscape, isInstagramReel, force4k = false) {
  if (isInstagramReel) {
    return isLandscape ? [1920, 1080] : [1080, 1920];
  }
  if (force4k) {
    return isLandscape ? [3840, 2160] : [2160, 3840];
  }
  const maxDim = Math.max(sourceWidth, sourceHeight);
  const minDim = Math.min(sourceWidth, sourceHeight);
  if (maxDim >= 3840 || minDim >= 2160) {
    return isLandscape ? [3840, 2160] : [2160, 3840];
  }
  if (maxDim >= 2560 || minDim >= 1440) {
    return isLandscape ? [2560, 1440] : [1440, 2560];
  }
  return isLandscape ? [1920, 1080] : [1080, 1920];
}

function folderLogoId(filename) {
  if (filename === 'logo.png') return 'default-logo';
  const digest = crypto.createHash('sha256').update(filename, 'utf8').digest('hex').slice(0, 16);
  return `folder-${digest}`;
}

function discoverFolderLogos(paths) {
  const logos = new Map();
  const dirsToScan = [paths.userLogoDir];
  if (paths.bundledLogoDir && paths.bundledLogoDir !== paths.userLogoDir) {
    dirsToScan.push(paths.bundledLogoDir);
  }

  for (const folder of dirsToScan) {
    if (!folder || !fs.existsSync(folder)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(folder);
    } catch {
      continue;
    }
    const candidates = entries
      .filter((name) => !name.startsWith('.') && ALLOWED_LOGO_EXTENSIONS.has(path.extname(name).toLowerCase()))
      .map((name) => ({ name, full: path.join(folder, name) }))
      .filter((item) => {
        try {
          return fs.statSync(item.full).isFile();
        } catch {
          return false;
        }
      })
      .sort((a, b) => {
        const aDef = a.name === 'logo.png' ? 0 : 1;
        const bDef = b.name === 'logo.png' ? 0 : 1;
        if (aDef !== bDef) return aDef - bDef;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

    for (const item of candidates) {
      const id = folderLogoId(item.name);
      if (!logos.has(id)) {
        logos.set(id, { id, name: item.name, path: item.full, isBuiltin: true, isHdr10: isHdr10Png(item.full) });
      }
    }
  }

  if (!logos.has('default-logo') && paths.rootFallbackLogo && fs.existsSync(paths.rootFallbackLogo)) {
    logos.set('default-logo', {
      id: 'default-logo',
      name: 'logo.png',
      path: paths.rootFallbackLogo,
      isBuiltin: true,
      isHdr10: isHdr10Png(paths.rootFallbackLogo),
    });
  }
  return logos;
}

function listCustomLogos(paths) {
  const custom = [];
  if (!fs.existsSync(paths.customLogoDir)) return custom;
  const files = fs.readdirSync(paths.customLogoDir).sort();
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const logoId = file.slice(0, -5);
    if (!/^[a-f0-9]{32}$/.test(logoId)) continue;
    const full = findCustomLogoFile(paths, logoId);
    if (full) {
      custom.push({
        id: logoId,
        name: full.name,
        path: full.path,
        isBuiltin: false,
        isHdr10: isHdr10Png(full.path),
      });
    }
  }
  return custom;
}

function findCustomLogoFile(paths, logoId) {
  if (!/^[a-f0-9]{32}$/.test(logoId)) return null;
  let displayName = `Logo ${logoId.slice(0, 6)}`;
  const metaPath = path.join(paths.customLogoDir, `${logoId}.json`);
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta?.name) displayName = String(meta.name);
    } catch {
      // Ignore corrupt meta
    }
  }
  for (const ext of ALLOWED_LOGO_EXTENSIONS) {
    const candidate = path.join(paths.customLogoDir, `${logoId}${ext}`);
    if (fs.existsSync(candidate)) {
      return { name: displayName, path: candidate };
    }
  }
  return null;
}

function resolveLogoPath(paths, logoMode, logoId) {
  if (logoMode === 'none' || logoId === 'none') return null;
  const folderLogos = discoverFolderLogos(paths);

  if (!logoId || logoId === 'default-logo') {
    const def = folderLogos.get('default-logo');
    if (def) return def.path;
    if (logoMode === 'custom' && logoId === 'default-logo') {
      throw createHttpError(404, 'The default logo file was not found.');
    }
    return null;
  }

  if (folderLogos.has(logoId)) {
    return folderLogos.get(logoId).path;
  }

  const custom = findCustomLogoFile(paths, logoId);
  if (custom) return custom.path;

  throw createHttpError(404, 'The selected logo could not be found. Choose another logo or upload it again.');
}

async function nextAvailableClipPath(clipsDir, sourceName, clipNumber) {
  await fsp.mkdir(clipsDir, { recursive: true });
  const stem = sanitizeFilename(path.parse(sourceName).name, 60) || 'clip';
  const baseName = clipNumber != null ? `${stem}_Clip_${String(clipNumber).padStart(2, '0')}` : `${stem}_Clip`;
  let candidate = path.join(clipsDir, `${baseName}.webm`);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(clipsDir, `${baseName} (${counter}).webm`);
    counter += 1;
  }
  return candidate;
}

async function runFfmpegWithProgress(commandArgs, duration, { progressId, progressSpan, onProgress, signal }) {
  if (signal?.aborted) {
    const err = new Error('Canceled');
    err.code = 'CANCELLED';
    throw err;
  }
  const { path: ffmpegBin, env } = requireBinary('ffmpeg');
  const finalArgs = [
    ...commandArgs.slice(0, -1),
    '-progress', 'pipe:1',
    '-stats_period', '0.5',
    '-nostats',
    commandArgs[commandArgs.length - 1],
  ];

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin, finalArgs, { env });
    const errorLines = [];
    let buffer = '';
    let timedOut = false;

    const killProc = () => {
      if (!proc.killed) {
        proc.kill('SIGTERM');
        setTimeout(() => {
          if (!proc.killed) proc.kill('SIGKILL');
        }, 4000).unref();
      }
    };

    const onAbort = () => killProc();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timeout = setTimeout(() => {
      timedOut = true;
      killProc();
    }, 3600 * 1000);

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      if (line.startsWith('out_time_us=')) {
        const us = Number.parseInt(line.slice('out_time_us='.length), 10);
        if (Number.isFinite(us) && duration > 0) {
          const secs = us / 1_000_000;
          const pct = Math.min(Math.round(Math.min(secs / duration, 1) * progressSpan), progressSpan - 1);
          onProgress?.(pct, 'Rendering', 'running');
        }
      } else if (line.startsWith('progress=') && line.slice('progress='.length) === 'end') {
        onProgress?.(Math.max(0, progressSpan - 1), 'Rendering', 'running');
      } else if (!/^(frame=|fps=|stream_|bitrate=|total_size=|out_time=|dup_frames=|drop_frames=)/.test(line)) {
        errorLines.push(line);
        if (errorLines.length > 40) errorLines.shift();
      }
    };

    const onData = (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const l of lines) handleLine(l);
    };

    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);

    proc.on('error', (err) => {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(createHttpError(503, `Could not start the video renderer: ${err.message}`));
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (buffer.trim()) handleLine(buffer);

      if (signal?.aborted) {
        const cancelErr = new Error('This render was canceled.');
        cancelErr.code = 'CANCELLED';
        cancelErr.statusCode = 409;
        return reject(cancelErr);
      }
      if (timedOut) {
        return reject(createHttpError(504, 'Rendering took too long and was stopped.'));
      }
      if (code !== 0) {
        const detail = errorLines.slice(-6).join('\n');
        return reject(createHttpError(
          422,
          detail
            ? `Could not render this clip. ${detail}`
            : 'Could not render this clip. Check that the source video is valid and try a different time range.'
        ));
      }
      resolve();
    });
  });
}

async function renderClip(source, request, paths, { onProgress, signal } = {}) {
  const { resolvedSegments, totalDuration } = resolveAndValidateSegments(
    request.segments,
    request.start,
    request.end,
    source.duration
  );

  const isInstagramReel = request.outputType === 'instagram_reel';
  const isQuickClip = request.outputType === 'quick_clip';
  const isLandscape = request.aspectRatio === '16:9';

  const maxDuration = isInstagramReel
    ? MAX_INSTAGRAM_REEL_SECONDS
    : isLandscape || isQuickClip
      ? MAX_VIDEO_SECONDS
      : MAX_SHORT_SECONDS;
  const minDuration = isInstagramReel ? MIN_INSTAGRAM_REEL_SECONDS : 0;

  if (totalDuration < minDuration || totalDuration <= 0 || totalDuration > maxDuration) {
    const detail = isInstagramReel
      ? 'Choose a Reel range from 3 seconds to 15 minutes.'
      : isLandscape || isQuickClip
        ? 'Choose a valid video range up to 12 hours.'
        : 'Choose a valid clip range of up to 3 minutes.';
    throw createHttpError(422, detail);
  }

  onProgress?.(0, isQuickClip ? 'Extracting' : 'Rendering', 'running');

  const renderedId = crypto.randomUUID().replace(/-/g, '');
  let outputDir;
  let outputPath;
  if (isInstagramReel) {
    outputDir = paths.instagramReelDir;
    outputPath = path.join(outputDir, `${renderedId}.mp4`);
  } else if (isQuickClip) {
    outputDir = paths.clipsDir;
    outputPath = path.join(outputDir, `.tmp_${renderedId}.webm`);
  } else {
    outputDir = paths.outputDir;
    outputPath = path.join(outputDir, `${renderedId}.webm`);
  }
  await fsp.mkdir(outputDir, { recursive: true });

  const [targetWidth, targetHeight] = targetRenderDimensions(
    source.width,
    source.height,
    isLandscape,
    isInstagramReel,
    isQuickClip
  );
  const resScale = Math.max(1.0, Math.min(targetWidth, targetHeight) / 1080.0);
  const logoBoxSize = Math.round((isLandscape ? 48 : 120) * resScale);
  const logoMargin = Math.round(40 * resScale);

  const scaleFilter = request.resizeMode === 'fit'
    ? `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`
    : `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetWidth}:${targetHeight},setsar=1`;

  const isHdr10Vp9 = !isInstagramReel && source.colorOptions.includes('smpte2084');
  const rawLogoPath = resolveLogoPath(paths, request.logoMode || 'default', request.logoId || null);
  const hasLogo = Boolean(rawLogoPath && fs.existsSync(rawLogoPath));
  let logoPath = rawLogoPath;
  let preparedLogoPath = null;

  if (hasLogo && rawLogoPath) {
    const candidateTmpLogo = path.join(paths.subtitlesTmpDir, `logo_${renderedId}.png`);
    try {
      logoPath = await prepareLogoWatermark(rawLogoPath, candidateTmpLogo, {
        boxSize: logoBoxSize,
        hdr10: isHdr10Vp9,
      });
      preparedLogoPath = logoPath !== rawLogoPath ? logoPath : null;
    } catch (err) {
      await fsp.unlink(candidateTmpLogo).catch(() => {});
      if (request.logoMode === 'custom') {
        throw createHttpError(422, 'The selected logo image could not be processed. Choose another image or re-upload it.');
      }
      logoPath = rawLogoPath;
    }
  }

  let subWorkDir = null;
  let subOverlay = null;
  if (request.subtitlesEnabled && Array.isArray(request.subtitleCues) && request.subtitleCues.length) {
    subWorkDir = path.join(paths.subtitlesTmpDir, renderedId);
    try {
      subOverlay = await buildSubtitleFfconcatOverlay(
        request.subtitleCues,
        totalDuration,
        targetWidth,
        targetHeight,
        subWorkDir
      );
    } catch (err) {
      await fsp.rm(subWorkDir, { recursive: true, force: true }).catch(() => {});
      subWorkDir = null;
      throw createHttpError(500, `Could not render subtitle frames: ${err.message}`);
    }
  }

  const command = ['-hide_banner', '-loglevel', 'error', '-y'];

  if (resolvedSegments.length === 1) {
    const seg = resolvedSegments[0];
    const clipDuration = seg.end - seg.start;
    command.push('-ss', String(seg.start), '-i', source.path);
    let nextIdx = 1;
    const filterParts = [];

    if (hasLogo || subOverlay) {
      let currentV = 'bg';
      filterParts.push(`[0:v]${scaleFilter}[${currentV}]`);
      if (hasLogo) {
        command.push('-i', logoPath);
        const logoIdx = nextIdx++;
        if (isHdr10Vp9) {
          filterParts.push(
            `[${logoIdx}:v]scale=${logoBoxSize}:-1:flags=lanczos:out_color_matrix=bt2020:out_range=tv,format=yuva420p10le[logo]`
          );
          filterParts.push(`[${currentV}][logo]overlay=${logoMargin}:${logoMargin}:format=yuv420p10[withlogo]`);
        } else {
          filterParts.push(`[${logoIdx}:v]format=rgba,scale=${logoBoxSize}:-1[logo]`);
          filterParts.push(`[${currentV}][logo]overlay=${logoMargin}:${logoMargin}:format=auto[withlogo]`);
        }
        currentV = 'withlogo';
      }
      if (subOverlay) {
        command.push('-f', 'concat', '-safe', '0', '-i', subOverlay.ffconcatPath);
        const subIdx = nextIdx++;
        const overlayFmt = isHdr10Vp9 ? ':format=yuv420p10' : '';
        filterParts.push(`[${currentV}][${subIdx}:v]overlay=0:${subOverlay.overlayY}:eof_action=pass${overlayFmt}[outv]`);
        currentV = 'outv';
      } else {
        filterParts[filterParts.length - 1] = filterParts[filterParts.length - 1].replace('[withlogo]', '[outv]');
        currentV = 'outv';
      }
      command.push('-filter_complex', filterParts.join(';'), '-map', `[${currentV}]`);
    } else {
      command.push('-vf', scaleFilter, '-map', '0:v:0');
    }

    if (isInstagramReel) {
      command.push(
        '-map', '0:a:0?',
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '17',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '192k',
        ...source.colorOptions,
        '-g', '60', '-sc_threshold', '0', '-flags', '+cgop',
        '-maxrate', '40M', '-bufsize', '80M', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart'
      );
    } else {
      const vp9Opts = [
        '-map', '0:a:0?',
        '-c:v', 'libvpx-vp9',
        '-crf', '15',
        '-b:v', '0',
        '-deadline', 'good',
        '-cpu-used', '2',
        '-row-mt', '1',
      ];
      if (isHdr10Vp9) vp9Opts.push('-profile:v', '2');
      if (Math.max(targetWidth, targetHeight) >= 2560) vp9Opts.push('-tile-columns', '2');
      command.push(
        ...vp9Opts,
        '-pix_fmt', isHdr10Vp9 ? 'yuv420p10le' : 'yuv420p',
        '-c:a', 'libopus',
        '-b:a', '192k',
        ...source.colorOptions
      );
    }
    if (isQuickClip) command.push('-f', 'webm');
    command.push('-t', String(clipDuration), outputPath);
  } else {
    const hasAudio = await hasAudioStream(source.path);
    const filterParts = [];
    const videoIns = [];
    const audioIns = [];

    resolvedSegments.forEach((seg, idx) => {
      const dur = seg.end - seg.start;
      command.push('-ss', seg.start.toFixed(3), '-t', dur.toFixed(3), '-i', source.path);
      const vTag = `v${idx}`;
      filterParts.push(`[${idx}:v]setpts=PTS-STARTPTS[${vTag}]`);
      videoIns.push(`[${vTag}]`);
      if (hasAudio) {
        const aTag = `a${idx}`;
        filterParts.push(`[${idx}:a]asetpts=PTS-STARTPTS[${aTag}]`);
        audioIns.push(`[${aTag}]`);
      }
    });

    const numSegs = resolvedSegments.length;
    let nextIdx = numSegs;
    if (hasAudio) {
      const paired = videoIns.map((v, i) => `${v}${audioIns[i]}`).join('');
      filterParts.push(`${paired}concat=n=${numSegs}:v=1:a=1[vjoined][ajoined]`);
    } else {
      filterParts.push(`${videoIns.join('')}concat=n=${numSegs}:v=1:a=0[vjoined]`);
    }

    if (hasLogo || subOverlay) {
      let currentV = 'bg';
      filterParts.push(`[vjoined]${scaleFilter}[${currentV}]`);
      if (hasLogo) {
        command.push('-i', logoPath);
        const logoIdx = nextIdx++;
        const targetTag = subOverlay ? 'withlogo' : 'outv';
        if (isHdr10Vp9) {
          filterParts.push(
            `[${logoIdx}:v]scale=${logoBoxSize}:-1:flags=lanczos:out_color_matrix=bt2020:out_range=tv,format=yuva420p10le[logo]`
          );
          filterParts.push(`[${currentV}][logo]overlay=${logoMargin}:${logoMargin}:format=yuv420p10[${targetTag}]`);
        } else {
          filterParts.push(`[${logoIdx}:v]format=rgba,scale=${logoBoxSize}:-1[logo]`);
          filterParts.push(`[${currentV}][logo]overlay=${logoMargin}:${logoMargin}:format=auto[${targetTag}]`);
        }
        currentV = targetTag;
      }
      if (subOverlay) {
        command.push('-f', 'concat', '-safe', '0', '-i', subOverlay.ffconcatPath);
        const subIdx = nextIdx++;
        const overlayFmt = isHdr10Vp9 ? ':format=yuv420p10' : '';
        filterParts.push(`[${currentV}][${subIdx}:v]overlay=0:${subOverlay.overlayY}:eof_action=pass${overlayFmt}[outv]`);
      }
    } else {
      filterParts.push(`[vjoined]${scaleFilter}[outv]`);
    }

    command.push('-filter_complex', filterParts.join(';'), '-map', '[outv]');
    if (hasAudio) command.push('-map', '[ajoined]');

    if (isInstagramReel) {
      command.push(
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '17',
        '-pix_fmt', 'yuv420p',
        ...source.colorOptions,
        '-g', '60', '-sc_threshold', '0', '-flags', '+cgop',
        '-maxrate', '40M', '-bufsize', '80M',
        '-movflags', '+faststart'
      );
      if (hasAudio) command.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    } else {
      const vp9Opts = [
        '-c:v', 'libvpx-vp9',
        '-crf', '15',
        '-b:v', '0',
        '-deadline', 'good',
        '-cpu-used', '2',
        '-row-mt', '1',
      ];
      if (isHdr10Vp9) vp9Opts.push('-profile:v', '2');
      if (Math.max(targetWidth, targetHeight) >= 2560) vp9Opts.push('-tile-columns', '2');
      command.push(
        ...vp9Opts,
        '-pix_fmt', isHdr10Vp9 ? 'yuv420p10le' : 'yuv420p',
        ...source.colorOptions
      );
      if (hasAudio) command.push('-c:a', 'libopus', '-b:a', '192k');
    }
    if (isQuickClip) command.push('-f', 'webm');
    command.push('-t', String(totalDuration), outputPath);
  }

  try {
    await runFfmpegWithProgress(command, totalDuration, {
      progressId: request.progressId,
      progressSpan: isInstagramReel || isQuickClip ? 100 : 50,
      onProgress,
      signal,
    });
  } catch (err) {
    await fsp.unlink(outputPath).catch(() => {});
    if (err.code === 'CANCELLED') {
      onProgress?.(100, 'Canceled', 'canceled');
    } else {
      onProgress?.(100, err.statusCode === 504 ? 'Rendering timed out' : 'Rendering failed', 'failed');
    }
    throw err;
  } finally {
    if (subWorkDir) await fsp.rm(subWorkDir, { recursive: true, force: true }).catch(() => {});
    if (preparedLogoPath) await fsp.unlink(preparedLogoPath).catch(() => {});
  }

  if (isInstagramReel || isQuickClip) {
    const stat = await fsp.stat(outputPath).catch(() => null);
    if (!stat || stat.size === 0) {
      await fsp.unlink(outputPath).catch(() => {});
      throw createHttpError(422, 'The rendered clip is empty. Choose another source range.');
    }
  }

  if (isQuickClip) {
    const finalClipPath = await nextAvailableClipPath(paths.clipsDir, source.name, request.clipNumber);
    try {
      await fsp.rename(outputPath, finalClipPath);
    } catch (err) {
      await fsp.unlink(outputPath).catch(() => {});
      throw createHttpError(500, `Could not save the extracted clip to clips folder: ${err.message}`);
    }
    const finalStat = await fsp.stat(finalClipPath);
    onProgress?.(100, 'Extracted', 'completed');
    return {
      id: renderedId,
      outputPath: finalClipPath,
      fileName: path.basename(finalClipPath),
      folder: path.resolve(paths.clipsDir),
      filePath: path.resolve(finalClipPath),
      fileSize: finalStat.size,
    };
  }

  if (isInstagramReel) {
    onProgress?.(100, 'Ready', 'completed');
    return {
      id: renderedId,
      outputPath,
      fileName: `instagram_reel_${renderedId}.mp4`,
      folder: path.resolve(paths.instagramReelDir),
    };
  }

  onProgress?.(50, 'Rendered', 'running');
  return {
    id: renderedId,
    outputPath,
  };
}

module.exports = {
  createHttpError,
  sanitizeFilename,
  probeVideo,
  hasAudioStream,
  validateYoutubeUrl,
  extractYoutubeVideoId,
  downloadYoutubeSource,
  resolveAndValidateSegments,
  sampleStoryboardTimestamps,
  extractStoryboardGrid,
  targetRenderDimensions,
  folderLogoId,
  discoverFolderLogos,
  listCustomLogos,
  findCustomLogoFile,
  resolveLogoPath,
  nextAvailableClipPath,
  renderClip,
};
