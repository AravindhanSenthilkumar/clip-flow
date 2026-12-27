'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const config = require('../src/main/config');
const tools = require('../src/main/tools');
const imaging = require('../src/main/imaging');
const gemini = require('../src/main/gemini');
const subtitles = require('../src/main/subtitles');
const media = require('../src/main/media');
const youtube = require('../src/main/youtube');
const localExport = require('../src/main/localExport');

test('config getRuntimePaths stores data/outputs under Desktop/data cleanly with fallback', () => {
  const prevEnv = process.env.CLIPFLOW_DATA_DIR;
  delete process.env.CLIPFLOW_DATA_DIR;
  try {
    const fakePackagedApp = {
      isPackaged: true,
      getPath(key) {
        if (key === 'desktop') return '/Users/test/Desktop';
        if (key === 'userData') return '/Users/test/Library/Application Support/Clipflow';
        if (key === 'home') return '/Users/test';
        throw new Error(`Failed to get '${key}' path`);
      },
    };
    const p1 = config.getRuntimePaths(fakePackagedApp);
    assert.equal(p1.dataDir, path.join('/Users/test/Desktop', 'data'));
    assert.equal(p1.exportBaseDir, path.join('/Users/test/Desktop', 'data'));
    assert.equal(p1.outputDir, path.join('/Users/test/Desktop', 'data', 'shorts'));
    assert.equal(p1.reelDir, path.join('/Users/test/Desktop', 'data', 'reels'));
    assert.equal(p1.clipsDir, path.join('/Users/test/Desktop', 'data', 'clips'));

    const brokenApp = {
      isPackaged: true,
      getPath(key) {
        throw new Error(`Failed to get '${key}' path`);
      },
    };
    const p2 = config.getRuntimePaths(brokenApp);
    assert.ok(p2.dataDir.endsWith(path.join('Desktop', 'data')));
    assert.ok(p2.clipsDir.endsWith(path.join('Desktop', 'data', 'clips')));
  } finally {
    if (prevEnv !== undefined) process.env.CLIPFLOW_DATA_DIR = prevEnv;
  }
});

test('system tools preflight detects ffmpeg and ffprobe', async () => {
  const result = await tools.checkSystemTools();
  assert.equal(result.ffmpeg.available, true, 'ffmpeg must be installed');
  assert.equal(result.ffprobe.available, true, 'ffprobe must be installed');
  assert.ok(result.ffmpeg.path);
  assert.ok(result.ffprobe.path);
});

test('imaging detects HDR10 cICP chunk and writes valid 16-bit HDR10 PNG', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clipflow-img-'));
  try {
    const outPng = path.join(tmpDir, 'hdr-test.png');
    const rgba = Buffer.from([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      255, 255, 255, 128,
    ]);
    await imaging.writeHdr10Png16Cicp(outPng, rgba, 2, 2);
    assert.equal(imaging.isHdr10Png(outPng), true);
    const dims = imaging.readPngDimensions(outPng);
    assert.deepEqual(dims, { width: 2, height: 2 });

    const realHdrLogo = path.join(config.APP_ROOT, 'logo', 'logo-2.png');
    if (fs.existsSync(realHdrLogo)) {
      assert.equal(imaging.isHdr10Png(realHdrLogo), true);
    }
    const realSdrLogo = path.join(config.APP_ROOT, 'logo', 'logo.png');
    if (fs.existsSync(realSdrLogo)) {
      assert.equal(imaging.isHdr10Png(realSdrLogo), false);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('media target dimensions preserve 4K, 1440p, 1080p, IG cap, and Quick WebM 4K', () => {
  assert.deepEqual(media.targetRenderDimensions(3840, 2160, false, false, false), [2160, 3840]);
  assert.deepEqual(media.targetRenderDimensions(3840, 2160, true, false, false), [3840, 2160]);
  assert.deepEqual(media.targetRenderDimensions(2560, 1440, false, false, false), [1440, 2560]);
  assert.deepEqual(media.targetRenderDimensions(1920, 1080, false, true, false), [1080, 1920]);
  assert.deepEqual(media.targetRenderDimensions(3840, 2160, false, true, false), [1080, 1920]);
  // Quick clip forces full 4K even from 1080p source
  assert.deepEqual(media.targetRenderDimensions(1920, 1080, false, false, true), [2160, 3840]);
});

test('segment validation and storyboard timestamp sampling', () => {
  const { resolvedSegments, totalDuration } = media.resolveAndValidateSegments(
    [{ start: 1, end: 5 }, { start: 10, end: 18 }],
    null,
    null,
    30
  );
  assert.equal(resolvedSegments.length, 2);
  assert.equal(totalDuration, 12);

  assert.throws(
    () => media.resolveAndValidateSegments([{ start: 10, end: 8 }], null, null, 30),
    /greater than start time/
  );
  assert.throws(
    () => media.resolveAndValidateSegments([{ start: 1, end: 35 }], null, null, 30),
    /exceeds/
  );

  const samples = media.sampleStoryboardTimestamps(resolvedSegments, 30, 24);
  assert.equal(samples.length, 24);
  assert.ok(samples.every((t) => t >= 0 && t <= 30));
});

test('gemini metadata parser & finalizer enforce #gta6 and tag limits', () => {
  const raw = `
TITLE: Insane Escape in Vice City #Shorts
DESCRIPTION: High-speed chaos through downtown streets!
TAGS: GTA 6, Vice City, GTA 6, Stunts, Gaming
CAPTION: Crazy Vice City getaway #gtavi
`;
  const finalized = gemini.finalizeAiMetadata(raw, {
    segments: [{ start: 0, end: 25 }],
    clipType: 'short',
    aspectRatio: '9:16',
  });
  assert.ok(finalized.title.includes('#gta6'));
  assert.ok(!/#shorts?/i.test(finalized.title));
  assert.equal(finalized.tags, 'GTA 6, Vice City, Stunts, Gaming');
  assert.equal(finalized.caption, 'Crazy Vice City getaway #gtavi');
});

test('subtitles cue grouping, timeline slice expansion, and SRT formatting', () => {
  const words = [
    { word: 'Watch', start: 0.1, end: 0.35 },
    { word: 'this', start: 0.38, end: 0.6 },
    { word: 'drift!', start: 0.62, end: 1.0 },
    { word: 'Incredible', start: 1.7, end: 2.2 },
    { word: 'save', start: 2.25, end: 2.7 },
  ];
  const cues = subtitles.groupWordsIntoCues(words, 5.0);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, 'Watch this drift!');
  assert.equal(cues[1].text, 'Incredible save');

  const slices = subtitles.expandCuesToFrames(cues, 5.0);
  assert.equal(slices.length, 5);
  assert.equal(slices[0].activeIdx, 0);

  const srt = subtitles.formatCuesAsSrt(cues);
  assert.match(srt, /^1\n00:00:00,100 --> 00:00:01,000\nWatch this drift!/);
  assert.equal(subtitles.languageDisplayName('ta'), 'Tamil');
});

test('youtube slot calculator fills 6 AM / 1 PM / 7 PM IST slots chronologically', () => {
  // 2026-12-27 07:00 UTC == 2026-12-27 12:30 IST
  // 13:00 IST is only 30 min away (> 15 min buffer), so 13:00 IST on 27th is eligible!
  const now = new Date('2026-12-27T07:00:00Z');
  const occupied = new Set(['2026-12-27 13']);
  const slots = youtube.calculateNextAvailableSlots(occupied, 2, [], now);
  assert.equal(slots.length, 2);
  assert.equal(slots[0].localInput, '2026-12-27T19:00');
  assert.equal(slots[1].localInput, '2026-12-28T06:00');
});

test('localExport moves rendered files once and writes matching .txt and .srt without duplication', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clipflow-exp-'));
  try {
    const paths = {
      outputDir: path.join(tmpDir, 'shorts'),
      reelDir: path.join(tmpDir, 'reels'),
      instagramReelDir: path.join(tmpDir, 'ig-tmp'),
    };
    await fsp.mkdir(paths.outputDir, { recursive: true });
    await fsp.mkdir(paths.instagramReelDir, { recursive: true });

    const renderedShort = path.join(paths.outputDir, 'abc123.webm');
    const renderedReel = path.join(paths.instagramReelDir, 'def456.mp4');
    await fsp.writeFile(renderedShort, 'short-video-bytes');
    await fsp.writeFile(renderedReel, 'reel-video-bytes');

    const renderedMap = new Map([
      ['abc123', renderedShort],
      ['def456', renderedReel],
    ]);

    const res1 = await localExport.saveLocalExports(
      {
        shorts: [
          {
            id: 1,
            renderedId: 'abc123',
            title: 'Test Chase #gta6',
            description: 'Awesome chase',
            tags: 'GTA 6',
            aspectRatio: '9:16',
            subtitlesEnabled: true,
            subtitleLanguage: 'English',
            subtitleCues: [{ start: 0, end: 1.5, text: 'Go fast!' }],
            segments: [{ start: 0, end: 5 }],
          },
        ],
        reels: [
          {
            id: 1,
            renderedId: 'def456',
            caption: 'Night Cruise\n#gtavi',
            shareToFeed: true,
            aspectRatio: '9:16',
            segments: [{ start: 2, end: 8 }],
          },
        ],
      },
      renderedMap,
      paths
    );

    assert.equal(res1.savedShorts.length, 1);
    assert.equal(res1.savedReels.length, 1);
    assert.equal(res1.savedShorts[0].alreadyPresent, false);
    assert.equal(fs.existsSync(renderedShort), false, 'raw temp file should be moved, not duplicated');
    assert.equal(fs.existsSync(res1.savedShorts[0].videoPath), true);
    assert.equal(fs.existsSync(res1.savedShorts[0].txtPath), true);
    assert.equal(fs.existsSync(res1.savedShorts[0].videoPath.replace(/\.webm$/, '.srt')), true);

    // Second save updates txt in place without creating duplicate videos
    const res2 = await localExport.saveLocalExports(
      {
        shorts: [
          {
            id: 1,
            renderedId: 'abc123',
            title: 'Test Chase #gta6',
            description: 'Updated desc',
            tags: 'GTA 6',
            aspectRatio: '9:16',
            segments: [{ start: 0, end: 5 }],
          },
        ],
        reels: [],
      },
      renderedMap,
      paths
    );
    assert.equal(res2.savedShorts[0].alreadyPresent, true);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ffmpeg probe + storyboard extraction work end-to-end on real synthetic video', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clipflow-ff-'));
  try {
    const sampleMp4 = path.join(tmpDir, 'sample.mp4');
    const gridJpg = path.join(tmpDir, 'grid.jpg');
    const { path: ffmpegBin, env } = tools.requireBinary('ffmpeg');

    await execFileAsync(
      ffmpegBin,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=640x360:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        sampleMp4,
      ],
      { env, timeout: 30000 }
    );

    const info = await media.probeVideo(sampleMp4);
    assert.equal(info.width, 640);
    assert.equal(info.height, 360);
    assert.ok(info.duration >= 1.9);
    assert.equal(await media.hasAudioStream(sampleMp4), true);

    await media.extractStoryboardGrid(sampleMp4, [{ start: 0, end: 1.8 }], info.duration, gridJpg);
    const gridStat = await fsp.stat(gridJpg);
    assert.ok(gridStat.size > 1000, 'storyboard grid jpg should be non-empty');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
