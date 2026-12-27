'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { requireBinary } = require('./tools');

const execFileAsync = promisify(execFile);

const HDR10_PQ_M1 = 2610.0 / 16384.0;
const HDR10_PQ_M2 = (2523.0 / 4096.0) * 128.0;
const HDR10_PQ_C1 = 3424.0 / 4096.0;
const HDR10_PQ_C2 = (2413.0 / 4096.0) * 32.0;
const HDR10_PQ_C3 = (2392.0 / 4096.0) * 32.0;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Precompute CRC32 table once for chunk serialization
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(tag, data) {
  const tagBuf = Buffer.from(tag, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([tagBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function readPngDimensions(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  } catch {
    return null;
  }
}

function isHdr10Png(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const sig = Buffer.alloc(8);
      if (fs.readSync(fd, sig, 0, 8, null) < 8 || !sig.equals(PNG_SIGNATURE)) {
        return false;
      }
      const header = Buffer.alloc(8);
      let offset = 8;
      while (fs.readSync(fd, header, 0, 8, offset) === 8) {
        const length = header.readUInt32BE(0);
        const type = header.subarray(4, 8).toString('ascii');
        if (type === 'cICP') {
          const payload = Buffer.alloc(Math.min(length, 4));
          fs.readSync(fd, payload, 0, payload.length, offset + 8);
          return payload.length === 4 && payload[0] === 9 && payload[1] === 16;
        }
        if (type === 'IDAT' || type === 'IEND') {
          return false;
        }
        offset += 8 + length + 4;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Convert an 8-bit sRGB RGBA pixel buffer into 16-bit big-endian BT.2020 + SMPTE ST 2084 PQ RGBA rows
 * ready to serialize into a PNG IDAT payload.
 */
function srgbUint8ToHdr10PqRgba16Rows(rgbaU8, width, height, whiteNits = 203.0) {
  const rowStride = 1 + width * 8;
  const raw = Buffer.alloc(rowStride * height);
  const scaleWhite = whiteNits / 10000.0;

  for (let y = 0; y < height; y += 1) {
    const rowOut = y * rowStride;
    raw[rowOut] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < width; x += 1) {
      const pxIn = (y * width + x) * 4;
      const r = rgbaU8[pxIn] / 255.0;
      const g = rgbaU8[pxIn + 1] / 255.0;
      const b = rgbaU8[pxIn + 2] / 255.0;
      const a = rgbaU8[pxIn + 3];

      const lr = r <= 0.04045 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
      const lg = g <= 0.04045 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
      const lb = b <= 0.04045 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);

      const c2020 = [
        Math.min(1, Math.max(0, 0.627404 * lr + 0.329283 * lg + 0.043313 * lb)),
        Math.min(1, Math.max(0, 0.069097 * lr + 0.919540 * lg + 0.011362 * lb)),
        Math.min(1, Math.max(0, 0.016391 * lr + 0.088013 * lg + 0.895595 * lb)),
      ];

      const outOffset = rowOut + 1 + x * 8;
      for (let ch = 0; ch < 3; ch += 1) {
        const lum = Math.pow(Math.min(1, Math.max(0, c2020[ch] * scaleWhite)), HDR10_PQ_M1);
        const pq = Math.pow((HDR10_PQ_C1 + HDR10_PQ_C2 * lum) / (1.0 + HDR10_PQ_C3 * lum), HDR10_PQ_M2);
        const val16 = Math.min(65535, Math.max(0, Math.round(pq * 65535.0)));
        raw.writeUInt16BE(val16, outOffset + ch * 2);
      }
      raw.writeUInt16BE(a * 257, outOffset + 6);
    }
  }
  return raw;
}

async function writeHdr10Png16Cicp(destPngPath, rgbaU8, width, height, whiteNits = 203.0) {
  const rawRows = srgbUint8ToHdr10PqRgba16Rows(rgbaU8, width, height, whiteNits);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 16; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const cicp = Buffer.from([9, 16, 0, 1]); // BT.2020 primaries, ST 2084 PQ transfer, Identity matrix, full range
  const idat = zlib.deflateSync(rawRows, { level: 6 });

  const outBuf = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('cICP', cicp),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  await fsp.mkdir(path.dirname(destPngPath), { recursive: true });
  await fsp.writeFile(destPngPath, outBuf);
  return destPngPath;
}

async function decodeHdr10PngToSrgbRgba(filePath, whiteNits = 203.0) {
  const dims = readPngDimensions(filePath);
  if (!dims) {
    throw new Error(`Could not inspect HDR10 PNG dimensions for ${filePath}`);
  }
  const { width, height } = dims;
  const { path: ffmpegBin, env } = requireBinary('ffmpeg');
  const { stdout } = await execFileAsync(
    ffmpegBin,
    ['-hide_banner', '-loglevel', 'error', '-i', filePath, '-pix_fmt', 'rgba64le', '-f', 'rawvideo', '-'],
    { env, encoding: 'buffer', maxBuffer: width * height * 8 + 1024 * 64, timeout: 30000 }
  );

  const expectedBytes = width * height * 8;
  if (stdout.length < expectedBytes) {
    throw new Error('Unexpected raw HDR10 PNG size from FFmpeg.');
  }

  const rgba8 = Buffer.alloc(width * height * 4);
  const scaleInv = 10000.0 / whiteNits;

  for (let i = 0; i < width * height; i += 1) {
    const inOff = i * 8;
    const outOff = i * 4;
    const pqs = [
      stdout.readUInt16LE(inOff) / 65535.0,
      stdout.readUInt16LE(inOff + 2) / 65535.0,
      stdout.readUInt16LE(inOff + 4) / 65535.0,
    ];
    const alpha8 = Math.min(255, Math.floor(stdout.readUInt16LE(inOff + 6) / 257));

    const l2020 = [0, 0, 0];
    for (let ch = 0; ch < 3; ch += 1) {
      const ep = Math.pow(Math.min(1, Math.max(0, pqs[ch])), 1.0 / HDR10_PQ_M2);
      const num = Math.max(ep - HDR10_PQ_C1, 0.0);
      const den = Math.max(HDR10_PQ_C2 - HDR10_PQ_C3 * ep, 1e-12);
      l2020[ch] = Math.pow(num / den, 1.0 / HDR10_PQ_M1) * scaleInv;
    }

    const l709 = [
      Math.min(1, Math.max(0, 1.660491 * l2020[0] - 0.587641 * l2020[1] - 0.072850 * l2020[2])),
      Math.min(1, Math.max(0, -0.124550 * l2020[0] + 1.132900 * l2020[1] - 0.008349 * l2020[2])),
      Math.min(1, Math.max(0, -0.018151 * l2020[0] - 0.100579 * l2020[1] + 1.118730 * l2020[2])),
    ];

    for (let ch = 0; ch < 3; ch += 1) {
      const c = l709[ch];
      const srgb = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1.0 / 2.4) - 0.055;
      rgba8[outOff + ch] = Math.min(255, Math.max(0, Math.round(srgb * 255.0)));
    }
    rgba8[outOff + 3] = alpha8;
  }

  return { width, height, rgba: rgba8 };
}

/**
 * Reusable hidden Chromium 2D Canvas worker for zero-Python logo preprocessing and subtitle banner rendering.
 */
class CanvasRendererWorker {
  constructor() {
    this.win = null;
    this.pendingReady = null;
  }

  async ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    if (this.pendingReady) return this.pendingReady;

    const { BrowserWindow } = require('electron');
    this.pendingReady = (async () => {
      const win = new BrowserWindow({
        show: false,
        width: 2400,
        height: 800,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      });
      win.on('closed', () => {
        if (this.win === win) this.win = null;
      });
      const workerHtml = path.join(__dirname, 'canvas-worker.html');
      await win.loadFile(workerHtml);
      this.win = win;
      return win;
    })();

    try {
      return await this.pendingReady;
    } finally {
      this.pendingReady = null;
    }
  }

  async processLogo(inputPayload) {
    const win = await this.ensureWindow();
    return win.webContents.executeJavaScript(
      `window.__clipflowCanvasWorker.processLogo(${JSON.stringify(inputPayload)})`
    );
  }

  async renderCaptionBanner(bannerPayload) {
    const win = await this.ensureWindow();
    return win.webContents.executeJavaScript(
      `window.__clipflowCanvasWorker.renderCaptionBanner(${JSON.stringify(bannerPayload)})`
    );
  }

  destroy() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}

const canvasWorker = new CanvasRendererWorker();

async function prepareLogoWatermark(rawPath, destPngPath, { boxSize = 150, hdr10 = false } = {}) {
  const inputIsHdr10 = isHdr10Png(rawPath);
  if (inputIsHdr10 && hdr10) {
    return rawPath;
  }

  await fsp.mkdir(path.dirname(destPngPath), { recursive: true });
  let payload;
  if (inputIsHdr10) {
    const decoded = await decodeHdr10PngToSrgbRgba(rawPath);
    payload = {
      type: 'rgba',
      width: decoded.width,
      height: decoded.height,
      rgbaBase64: decoded.rgba.toString('base64'),
      boxSize,
    };
  } else {
    const ext = path.extname(rawPath).toLowerCase();
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : ext === '.bmp'
              ? 'image/bmp'
              : ext === '.tiff'
                ? 'image/tiff'
                : 'image/png';
    const fileBuf = await fsp.readFile(rawPath);
    payload = {
      type: 'dataUrl',
      dataUrl: `data:${mime};base64,${fileBuf.toString('base64')}`,
      boxSize,
    };
  }

  const processed = await canvasWorker.processLogo(payload);
  if (hdr10) {
    const rgbaBuf = Buffer.from(processed.rgbaBase64, 'base64');
    await writeHdr10Png16Cicp(destPngPath, rgbaBuf, processed.width, processed.height);
  } else {
    const pngBuf = Buffer.from(processed.pngBase64, 'base64');
    await fsp.writeFile(destPngPath, pngBuf);
  }
  return destPngPath;
}

async function renderHdr10PreviewPng(rawPath) {
  const decoded = await decodeHdr10PngToSrgbRgba(rawPath);
  const processed = await canvasWorker.processLogo({
    type: 'rgba',
    width: decoded.width,
    height: decoded.height,
    rgbaBase64: decoded.rgba.toString('base64'),
    boxSize: Math.min(512, Math.max(decoded.width, decoded.height)),
  });
  return Buffer.from(processed.pngBase64, 'base64');
}

async function renderCaptionBannerPng({ tokens, activeIndex, width, height, fontSize, scaleFactor, outputPath }) {
  const result = await canvasWorker.renderCaptionBanner({
    tokens,
    activeIndex: activeIndex === undefined ? null : activeIndex,
    width,
    height,
    fontSize,
    scaleFactor,
  });
  const pngBuf = Buffer.from(result.pngBase64, 'base64');
  await fsp.writeFile(outputPath, pngBuf);
}

async function createBlankTransparentPng(width, height, outputPath) {
  const result = await canvasWorker.renderCaptionBanner({
    tokens: [],
    activeIndex: null,
    width,
    height,
    fontSize: 44,
    scaleFactor: 1,
    blankOnly: true,
  });
  await fsp.writeFile(outputPath, Buffer.from(result.pngBase64, 'base64'));
}

module.exports = {
  isHdr10Png,
  readPngDimensions,
  srgbUint8ToHdr10PqRgba16Rows,
  writeHdr10Png16Cicp,
  decodeHdr10PngToSrgbRgba,
  prepareLogoWatermark,
  renderHdr10PreviewPng,
  renderCaptionBannerPng,
  createBlankTransparentPng,
  canvasWorker,
};
