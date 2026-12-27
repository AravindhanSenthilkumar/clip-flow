'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { requireBinary, resolveExecutable, getAugmentedEnv } = require('./tools');
const { getGeminiApiKey } = require('./config');
const { generateWithFile } = require('./gemini');
const { renderCaptionBannerPng, createBlankTransparentPng } = require('./imaging');

const LANGUAGE_NAMES = {
  en: 'English',
  ta: 'Tamil',
  hi: 'Hindi',
  te: 'Telugu',
  ml: 'Malayalam',
  kn: 'Kannada',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  ru: 'Russian',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  ar: 'Arabic',
  tr: 'Turkish',
  id: 'Indonesian',
  vi: 'Vietnamese',
  th: 'Thai',
  nl: 'Dutch',
  pl: 'Polish',
  uk: 'Ukrainian',
  bn: 'Bengali',
  mr: 'Marathi',
  gu: 'Gujarati',
  pa: 'Punjabi',
  ur: 'Urdu',
};

function languageDisplayName(code) {
  const clean = String(code || '').trim().toLowerCase();
  if (!clean) return 'Unknown';
  return LANGUAGE_NAMES[clean] || clean.toUpperCase();
}

function groupWordsIntoCues(words, totalDuration) {
  if (!Array.isArray(words) || !words.length) return [];
  const cues = [];
  let bucket = [];

  function flushBucket() {
    if (!bucket.length) return;
    const start = Math.max(0.0, Number(bucket[0].start));
    const end = Math.min(totalDuration, Math.max(start + 0.12, Number(bucket[bucket.length - 1].end)));
    const text = bucket.map((w) => w.word).join(' ').trim();
    if (text) {
      cues.push({
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
        text,
        words: bucket.map((w) => ({
          word: w.word,
          start: Number(Math.max(start, Number(w.start)).toFixed(3)),
          end: Number(Math.min(end, Math.max(Number(w.start) + 0.05, Number(w.end))).toFixed(3)),
        })),
      });
    }
    bucket = [];
  }

  for (const item of words) {
    const wordText = String(item?.word || '').trim();
    if (!wordText) continue;
    const wStart = Number(item.start || 0);
    const wEnd = Math.max(wStart + 0.05, Number(item.end || wStart + 0.2));

    if (bucket.length) {
      const prevEnd = Number(bucket[bucket.length - 1].end);
      const currentChars = bucket.reduce((acc, w) => acc + w.word.length + 1, 0) + wordText.length;
      if (wStart - prevEnd > 0.45 || bucket.length >= 4 || currentChars > 24) {
        flushBucket();
      }
    }
    bucket.push({ word: wordText, start: wStart, end: wEnd });
    if (/[.!?।؟]$/.test(wordText)) {
      flushBucket();
    }
  }
  flushBucket();
  return cues;
}

async function extractClipAudioWav(sourcePath, segments, wavOutputPath) {
  const { path: ffmpegBin, env } = requireBinary('ffmpeg');
  await fsp.mkdir(path.dirname(wavOutputPath), { recursive: true });

  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (segments.length === 1) {
    const seg = segments[0];
    const dur = Math.max(0.05, Number(seg.end) - Number(seg.start));
    args.push(
      '-ss', Number(seg.start).toFixed(3),
      '-t', dur.toFixed(3),
      '-i', sourcePath,
      '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
      wavOutputPath
    );
  } else {
    const filterParts = [];
    const concatIns = [];
    segments.forEach((seg, idx) => {
      const dur = Math.max(0.05, Number(seg.end) - Number(seg.start));
      args.push('-ss', Number(seg.start).toFixed(3), '-t', dur.toFixed(3), '-i', sourcePath);
      filterParts.push(`[${idx}:a]asetpts=PTS-STARTPTS[a${idx}]`);
      concatIns.push(`[a${idx}]`);
    });
    filterParts.push(`${concatIns.join('')}concat=n=${segments.length}:v=0:a=1[aout]`);
    args.push(
      '-filter_complex', filterParts.join(';'),
      '-map', '[aout]',
      '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
      wavOutputPath
    );
  }

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin, args, { env });
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new Error('Timed out extracting audio track.'));
    }, 120000);
    proc.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
    });
  });
}

async function transcribeWithGeminiAudio(wavPath, totalDuration, paths) {
  const apiKey = getGeminiApiKey(paths);
  const prompt = [
    `Analyze the speech in this ${totalDuration.toFixed(1)}-second audio clip.`,
    '1. Detect the primary spoken language (ISO 639-1 code and English name).',
    '2. Transcribe all spoken dialogue accurately into short subtitle cues (2-5 words per cue) '
      + `with exact start and end timestamps in seconds between 0.0 and ${totalDuration.toFixed(2)}.`,
    'Return ONLY valid JSON matching:',
    '{"languageCode": "en", "languageName": "English", "cues": [{"start": 0.2, "end": 1.4, "text": "Watch this move"}]}',
    'If there is no speech, return an empty cues array.',
  ].join('\n');

  const raw = await generateWithFile(wavPath, prompt, { apiKey });
  const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gim, '').trim();
  const data = JSON.parse(cleaned);
  const langCode = String(data.languageCode || '').trim() || 'unknown';
  const langName = String(data.languageName || '').trim() || languageDisplayName(langCode);
  const parsedCues = [];

  for (const item of data.cues || []) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text || '').trim();
    if (!text) continue;
    const start = Math.max(0.0, Math.min(totalDuration, Number(item.start || 0)));
    const end = Math.max(start + 0.15, Math.min(totalDuration, Number(item.end || start + 1.0)));
    const tokens = text.split(/\s+/).filter(Boolean);
    const step = (end - start) / Math.max(1, tokens.length);
    const words = tokens.map((tok, i) => ({
      word: tok,
      start: Number((start + i * step).toFixed(3)),
      end: Number((start + (i + 1) * step).toFixed(3)),
    }));
    parsedCues.push({
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      text,
      words,
    });
  }

  return {
    engine: 'gemini',
    languageCode: langCode,
    languageName: langName,
    confidence: 0.9,
    cues: parsedCues,
  };
}

async function transcribeWithWhisperCli(wavPath, totalDuration, paths) {
  const env = getAugmentedEnv();
  const whisperBin = resolveExecutable('whisper-cli', env);
  const modelPath = (process.env.CLIPFLOW_WHISPER_MODEL_PATH || '').trim();
  if (!whisperBin || !modelPath) {
    throw new Error('whisper-cli or CLIPFLOW_WHISPER_MODEL_PATH not configured');
  }

  const outBase = `${wavPath}.whisper`;
  await new Promise((resolve, reject) => {
    const proc = spawn(
      whisperBin,
      ['-m', modelPath, '-f', wavPath, '-l', 'auto', '-ojf', '-of', outBase],
      { env }
    );
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`whisper-cli exit ${code}`))));
  });

  const jsonData = JSON.parse(await fsp.readFile(`${outBase}.json`, 'utf8'));
  const langCode = String(jsonData?.result?.language || 'unknown');
  const words = [];
  const fallbackCues = [];

  for (const item of jsonData.transcription || []) {
    const segText = String(item.text || '').trim();
    const sStart = Number(item.offsets?.from || 0) / 1000;
    const sEnd = Math.min(totalDuration, Number(item.offsets?.to || 0) / 1000);
    if (Array.isArray(item.tokens) && item.tokens.length) {
      for (const tok of item.tokens) {
        const w = String(tok.text || '').trim();
        if (!w || /^\[.*\]$/.test(w)) continue;
        words.push({
          word: w,
          start: Number(tok.offsets?.from || 0) / 1000,
          end: Math.min(totalDuration, Number(tok.offsets?.to || 0) / 1000),
        });
      }
    } else if (segText) {
      fallbackCues.push({
        start: Number(sStart.toFixed(3)),
        end: Number(Math.max(sStart + 0.1, sEnd).toFixed(3)),
        text: segText,
        words: [],
      });
    }
  }
  await fsp.unlink(`${outBase}.json`).catch(() => {});

  return {
    engine: 'whisper-cli',
    languageCode: langCode,
    languageName: languageDisplayName(langCode),
    confidence: 0.9,
    cues: words.length ? groupWordsIntoCues(words, totalDuration) : fallbackCues,
  };
}

async function transcribeClipAudio(wavPath, totalDuration, paths) {
  try {
    return await transcribeWithWhisperCli(wavPath, totalDuration, paths);
  } catch {
    return transcribeWithGeminiAudio(wavPath, totalDuration, paths);
  }
}

function expandCuesToFrames(cues, totalDuration) {
  const slices = [];
  for (const cue of cues || []) {
    const cStart = Math.max(0.0, Number(cue.start));
    const cEnd = Math.min(totalDuration, Number(cue.end));
    const cText = String(cue.text || '').trim();
    if (!cText || cEnd <= cStart) continue;

    const alignedWords = (cue.words || [])
      .map((w) => ({
        word: String(w.word || '').trim(),
        start: Number(w.start),
        end: Number(w.end),
      }))
      .filter((w) => w.word);

    if (alignedWords.length && alignedWords.map((w) => w.word).join(' ') === cText) {
      for (let idx = 0; idx < alignedWords.length; idx += 1) {
        const w = alignedWords[idx];
        const wStart = Math.max(cStart, w.start);
        const nextStart = idx + 1 < alignedWords.length ? alignedWords[idx + 1].start : cEnd;
        const wEnd = Math.min(cEnd, Math.max(wStart + 0.04, nextStart));
        if (wEnd > wStart) {
          slices.push({ start: wStart, end: wEnd, tokens: alignedWords, activeIdx: idx });
        }
      }
    } else {
      const tokens = cText.split(/\s+/).filter(Boolean).map((word) => ({ word }));
      slices.push({ start: cStart, end: cEnd, tokens, activeIdx: null });
    }
  }

  slices.sort((a, b) => a.start - b.start);
  const cleaned = [];
  for (const item of slices) {
    if (cleaned.length && item.start < cleaned[cleaned.length - 1].end) {
      item.start = cleaned[cleaned.length - 1].end;
    }
    if (item.end - item.start >= 0.03) {
      cleaned.push(item);
    }
  }
  return cleaned;
}

async function buildSubtitleFfconcatOverlay(cues, totalDuration, targetWidth, targetHeight, workDir) {
  const slices = expandCuesToFrames(cues, totalDuration);
  if (!slices.length) return null;

  await fsp.mkdir(workDir, { recursive: true });
  const isLandscape = targetWidth > targetHeight;
  const resScale = Math.max(1.0, Math.min(targetWidth, targetHeight) / 1080.0);
  const bannerWidth = targetWidth;
  const bannerHeight = Math.round((isLandscape ? 220 : 340) * resScale);
  const fontSize = Math.round((isLandscape ? 44 : 56) * resScale);
  const overlayY = isLandscape
    ? targetHeight - bannerHeight - Math.round(50 * resScale)
    : targetHeight - bannerHeight - Math.round(260 * resScale);

  const blankPath = path.resolve(workDir, 'blank.png');
  await createBlankTransparentPng(bannerWidth, bannerHeight, blankPath);

  const escapeConcatPath = (p) => p.replace(/'/g, "'\\''");
  const lines = ['ffconcat version 1.0'];
  let cursor = 0.0;

  for (let idx = 0; idx < slices.length; idx += 1) {
    const sl = slices[idx];
    const gap = sl.start - cursor;
    if (gap >= 0.02) {
      lines.push(`file '${escapeConcatPath(blankPath)}'`);
      lines.push(`duration ${gap.toFixed(3)}`);
      cursor += gap;
    }
    const dur = Math.max(0.03, sl.end - cursor);
    const pngPath = path.resolve(workDir, `cue_${String(idx).padStart(4, '0')}.png`);
    await renderCaptionBannerPng({
      tokens: sl.tokens,
      activeIndex: sl.activeIdx,
      width: bannerWidth,
      height: bannerHeight,
      fontSize,
      scaleFactor: resScale,
      outputPath: pngPath,
    });
    lines.push(`file '${escapeConcatPath(pngPath)}'`);
    lines.push(`duration ${dur.toFixed(3)}`);
    cursor += dur;
  }

  const tail = Math.max(0.05, totalDuration - cursor);
  lines.push(`file '${escapeConcatPath(blankPath)}'`);
  lines.push(`duration ${tail.toFixed(3)}`);
  lines.push(`file '${escapeConcatPath(blankPath)}'`);

  const ffconcatPath = path.resolve(workDir, 'subtitles.ffconcat');
  await fsp.writeFile(ffconcatPath, `${lines.join('\n')}\n`, 'utf8');
  return { ffconcatPath, overlayY };
}

function formatSrtTimestamp(seconds) {
  const msTotal = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(msTotal / 3600000);
  const rem1 = msTotal % 3600000;
  const minutes = Math.floor(rem1 / 60000);
  const rem2 = rem1 % 60000;
  const secs = Math.floor(rem2 / 1000);
  const ms = rem2 % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatCuesAsSrt(cues) {
  const blocks = [];
  let idx = 1;
  for (const cue of cues || []) {
    const start = Number(cue.start);
    const end = Number(cue.end);
    const text = String(cue.text || '').trim();
    if (!text || end <= start) continue;
    blocks.push(`${idx}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${text}`);
    idx += 1;
  }
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

module.exports = {
  languageDisplayName,
  groupWordsIntoCues,
  extractClipAudioWav,
  transcribeClipAudio,
  expandCuesToFrames,
  buildSubtitleFfconcatOverlay,
  formatSrtTimestamp,
  formatCuesAsSrt,
};
