'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { sanitizeFilename, createHttpError } = require('./media');
const { formatCuesAsSrt } = require('./subtitles');

function formatSeconds(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function generateShortTxt(clip) {
  let timingStr = '';
  if (Array.isArray(clip.segments) && clip.segments.length) {
    const cuts = clip.segments.map((s) => `${formatSeconds(s.start)} - ${formatSeconds(s.end)}`);
    const tot = clip.segments.reduce((acc, s) => acc + (Number(s.end) - Number(s.start)), 0);
    timingStr = `${cuts.join(', ')} (Total: ${tot.toFixed(1)}s)`;
  } else if (clip.start != null && clip.end != null) {
    timingStr = `${formatSeconds(clip.start)} - ${formatSeconds(clip.end)} (${(clip.end - clip.start).toFixed(1)}s)`;
  }

  const publishDateStr = String(clip.publishAt || '').trim() || 'Not scheduled (Immediate)';
  const aspectLabel = clip.aspectRatio === '16:9' ? '16:9 (Landscape — Video)' : '9:16 (Vertical — Short)';
  const headerTitle = clip.aspectRatio === '16:9' ? 'YOUTUBE VIDEO (16:9) METADATA' : 'YOUTUBE SHORT (9:16) METADATA';

  const lines = [
    '================================================================================',
    headerTitle,
    '================================================================================',
    '',
    'ASPECT RATIO:',
    aspectLabel,
    '',
    'TITLE:',
    String(clip.title || '').trim(),
    '',
    '--------------------------------------------------------------------------------',
    'DESCRIPTION:',
    String(clip.description || '').trim(),
    '',
    '--------------------------------------------------------------------------------',
    'TAGS:',
    String(clip.tags || '').trim(),
    '',
    '--------------------------------------------------------------------------------',
    'PUBLISHED / SCHEDULED DATE:',
    publishDateStr,
  ];
  if (timingStr) {
    lines.push(
      '',
      '--------------------------------------------------------------------------------',
      'TIMING / CUTS:',
      timingStr
    );
  }
  if (clip.subtitlesEnabled) {
    const lang = String(clip.subtitleLanguage || '').trim() || 'Auto-detected';
    lines.push(
      '',
      '--------------------------------------------------------------------------------',
      'SUBTITLES:',
      `Burned into video (${lang})`
    );
  }
  if (String(clip.logoName || '').trim()) {
    lines.push(
      '',
      '--------------------------------------------------------------------------------',
      'TOP-LEFT LOGO:',
      String(clip.logoName).trim()
    );
  }
  lines.push('================================================================================', '');
  return lines.join('\n');
}

function generateReelTxt(reel) {
  let timingStr = '';
  if (Array.isArray(reel.segments) && reel.segments.length) {
    const cuts = reel.segments.map((s) => `${formatSeconds(s.start)} - ${formatSeconds(s.end)}`);
    const tot = reel.segments.reduce((acc, s) => acc + (Number(s.end) - Number(s.start)), 0);
    timingStr = `${cuts.join(', ')} (Total: ${tot.toFixed(1)}s)`;
  } else if (reel.start != null && reel.end != null) {
    timingStr = `${formatSeconds(reel.start)} - ${formatSeconds(reel.end)} (${(reel.end - reel.start).toFixed(1)}s)`;
  }

  const aspectLabel = reel.aspectRatio === '16:9' ? '16:9 (Landscape — Video)' : '9:16 (Vertical — Reel)';
  const headerTitle = reel.aspectRatio === '16:9' ? 'INSTAGRAM VIDEO (16:9) METADATA' : 'INSTAGRAM REEL (9:16) METADATA';

  const lines = [
    '================================================================================',
    headerTitle,
    '================================================================================',
    '',
    'ASPECT RATIO:',
    aspectLabel,
    '',
    'CAPTION:',
    String(reel.caption || '').trim(),
    '',
    '--------------------------------------------------------------------------------',
    'SHARE TO FEED:',
    reel.shareToFeed !== false ? 'Yes — share to feed' : 'No — Reels tab only',
  ];
  if (timingStr) {
    lines.push(
      '',
      '--------------------------------------------------------------------------------',
      'TIMING / CUTS:',
      timingStr
    );
  }
  if (reel.subtitlesEnabled) {
    const lang = String(reel.subtitleLanguage || '').trim() || 'Auto-detected';
    lines.push(
      '',
      '--------------------------------------------------------------------------------',
      'SUBTITLES:',
      `Burned into video (${lang})`
    );
  }
  if (String(reel.logoName || '').trim()) {
    lines.push(
      '',
      '--------------------------------------------------------------------------------',
      'TOP-LEFT LOGO:',
      String(reel.logoName).trim()
    );
  }
  lines.push('================================================================================', '');
  return lines.join('\n');
}

async function moveOrCopyFile(srcPath, destPath) {
  try {
    await fsp.rename(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EXDEV') {
      await fsp.copyFile(srcPath, destPath);
      await fsp.unlink(srcPath);
    } else {
      throw err;
    }
  }
}

async function relocateRenderedVideo(sourcePath, targetPath, claimedSources) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  if (sourcePath && fs.existsSync(sourcePath)) {
    const resolvedSrc = path.resolve(sourcePath);
    const resolvedDst = path.resolve(targetPath);
    if (resolvedSrc === resolvedDst) {
      claimedSources.add(resolvedDst);
      const stat = await fsp.stat(targetPath);
      return { fileSize: stat.size, alreadyPresent: true };
    }
    try {
      if (claimedSources.has(resolvedSrc)) {
        await fsp.copyFile(sourcePath, targetPath);
      } else {
        await moveOrCopyFile(sourcePath, targetPath);
        claimedSources.add(resolvedDst);
      }
      const stat = await fsp.stat(targetPath);
      return { fileSize: stat.size, alreadyPresent: false };
    } catch {
      throw createHttpError(500, 'Could not store the rendered video locally. Check folder permissions and disk space.');
    }
  }

  if (fs.existsSync(targetPath)) {
    claimedSources.add(path.resolve(targetPath));
    const stat = await fsp.stat(targetPath);
    return { fileSize: stat.size, alreadyPresent: true };
  }
  return { fileSize: null, alreadyPresent: false };
}

async function saveLocalExports(request, renderedMap, paths) {
  const savedShorts = [];
  const savedReels = [];
  const usedShortNames = new Set();
  const usedReelNames = new Set();
  const claimedSources = new Set();

  for (const clip of request.shorts || []) {
    const cleanTitle = sanitizeFilename(clip.title) || `Short_${String(clip.id).padStart(2, '0')}`;
    let baseName = cleanTitle;
    let counter = 2;
    while (usedShortNames.has(baseName.toLowerCase())) {
      baseName = `${cleanTitle} (${counter})`;
      counter += 1;
    }
    usedShortNames.add(baseName.toLowerCase());

    const videoFilename = `${baseName}.webm`;
    const txtFilename = `${baseName}.txt`;
    const targetVideoPath = path.join(paths.outputDir, videoFilename);
    const targetTxtPath = path.join(paths.outputDir, txtFilename);

    let sourceVideoPath = null;
    if (clip.renderedId) {
      sourceVideoPath = renderedMap.get(clip.renderedId) || null;
      if (!sourceVideoPath || !fs.existsSync(sourceVideoPath)) {
        const candidate = path.join(paths.outputDir, `${clip.renderedId}.webm`);
        if (fs.existsSync(candidate)) sourceVideoPath = candidate;
      }
    }

    const { fileSize, alreadyPresent } = await relocateRenderedVideo(sourceVideoPath, targetVideoPath, claimedSources);
    if (clip.renderedId && fs.existsSync(targetVideoPath)) {
      renderedMap.set(clip.renderedId, targetVideoPath);
    }

    await fsp.writeFile(targetTxtPath, generateShortTxt(clip), 'utf8');
    if (clip.subtitlesEnabled && Array.isArray(clip.subtitleCues) && clip.subtitleCues.length) {
      const srtContent = formatCuesAsSrt(clip.subtitleCues);
      if (srtContent) {
        await fsp.writeFile(path.join(paths.outputDir, `${baseName}.srt`), srtContent, 'utf8');
      }
    }

    savedShorts.push({
      kind: 'short',
      id: clip.id,
      title: clip.title || `Short ${clip.id}`,
      videoFileName: videoFilename,
      txtFileName: txtFilename,
      videoPath: path.resolve(targetVideoPath),
      txtPath: path.resolve(targetTxtPath),
      folder: path.resolve(paths.outputDir),
      fileSize,
      alreadyPresent,
    });
  }

  for (const reel of request.reels || []) {
    const trimmedCaption = String(reel.caption || '').trim();
    const firstLine = trimmedCaption ? trimmedCaption.split(/\r?\n/)[0] : '';
    const cleanCaption = sanitizeFilename(firstLine) || `Reel_${String(reel.id).padStart(2, '0')}`;

    let baseName = cleanCaption;
    let counter = 2;
    while (usedReelNames.has(baseName.toLowerCase())) {
      baseName = `${cleanCaption} (${counter})`;
      counter += 1;
    }
    usedReelNames.add(baseName.toLowerCase());

    const videoFilename = `${baseName}.mp4`;
    const txtFilename = `${baseName}.txt`;
    const targetVideoPath = path.join(paths.reelDir, videoFilename);
    const targetTxtPath = path.join(paths.reelDir, txtFilename);

    let sourceVideoPath = null;
    if (reel.renderedId) {
      sourceVideoPath = renderedMap.get(reel.renderedId) || null;
      if (!sourceVideoPath || !fs.existsSync(sourceVideoPath)) {
        for (const dir of [paths.instagramReelDir, paths.reelDir]) {
          const candidate = path.join(dir, `${reel.renderedId}.mp4`);
          if (fs.existsSync(candidate)) {
            sourceVideoPath = candidate;
            break;
          }
        }
      }
    }

    const { fileSize, alreadyPresent } = await relocateRenderedVideo(sourceVideoPath, targetVideoPath, claimedSources);
    if (reel.renderedId && fs.existsSync(targetVideoPath)) {
      renderedMap.set(reel.renderedId, targetVideoPath);
    }

    await fsp.writeFile(targetTxtPath, generateReelTxt(reel), 'utf8');
    if (reel.subtitlesEnabled && Array.isArray(reel.subtitleCues) && reel.subtitleCues.length) {
      const srtContent = formatCuesAsSrt(reel.subtitleCues);
      if (srtContent) {
        await fsp.writeFile(path.join(paths.reelDir, `${baseName}.srt`), srtContent, 'utf8');
      }
    }

    savedReels.push({
      kind: 'reel',
      id: reel.id,
      title: firstLine || `Reel ${reel.id}`,
      videoFileName: videoFilename,
      txtFileName: txtFilename,
      videoPath: path.resolve(targetVideoPath),
      txtPath: path.resolve(targetTxtPath),
      folder: path.resolve(paths.reelDir),
      fileSize,
      alreadyPresent,
    });
  }

  const allItems = [...savedShorts, ...savedReels];
  const reusedCount = allItems.filter((item) => item.alreadyPresent).length;
  const message = reusedCount && reusedCount === allItems.length
    ? `All ${reusedCount} video file(s) are already present locally; updated metadata text files without creating duplicates.`
    : `Successfully stored ${savedShorts.length} Short(s) and ${savedReels.length} Reel(s) locally without duplicate copies.`;

  return {
    success: true,
    savedShorts,
    savedReels,
    shortsFolder: path.resolve(paths.outputDir),
    reelsFolder: path.resolve(paths.reelDir),
    message,
  };
}

module.exports = {
  formatSeconds,
  generateShortTxt,
  generateReelTxt,
  relocateRenderedVideo,
  saveLocalExports,
};
