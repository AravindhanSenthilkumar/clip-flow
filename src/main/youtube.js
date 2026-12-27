'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const {
  MAX_SHORT_SECONDS,
  TARGET_SLOT_HOURS,
  MIN_SCHEDULE_BUFFER_MINUTES,
  YOUTUBE_SCOPES,
  YOUTUBE_UPLOAD_DEFAULTS,
  getSetting,
  readKeyBundle,
  readJsonKeyFile,
} = require('./config');
const { createHttpError } = require('./media');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
const YOUTUBE_UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';

function readYoutubeClientConfig(paths) {
  const customSecrets = getSetting('YOUTUBE_CLIENT_SECRETS_FILE');
  if (customSecrets) {
    const abs = path.isAbsolute(customSecrets) ? customSecrets : path.resolve(paths.appRoot, customSecrets);
    const parsed = readJsonKeyFile(abs);
    if (parsed && (parsed.installed || parsed.web)) {
      return parsed;
    }
  }

  const { data } = readKeyBundle(paths);
  if (data.youtube_config && (data.youtube_config.installed || data.youtube_config.web)) {
    return data.youtube_config;
  }

  const legacy = readJsonKeyFile(paths.legacySecretsFile);
  if (legacy && (legacy.installed || legacy.web)) {
    return legacy;
  }
  return null;
}

function getOAuthClientCredentials(configObj) {
  const block = configObj?.installed || configObj?.web;
  if (!block || !block.client_id || !block.client_secret) {
    throw createHttpError(503, 'Google OAuth configuration must contain client_id and client_secret.');
  }
  return {
    clientId: String(block.client_id),
    clientSecret: String(block.client_secret),
    tokenUri: String(block.token_uri || GOOGLE_TOKEN_URL),
    authUri: String(block.auth_uri || GOOGLE_AUTH_URL),
    redirectUris: Array.isArray(block.redirect_uris) ? block.redirect_uris : [],
  };
}

function loadStoredToken(paths) {
  if (!fs.existsSync(paths.youtubeTokenFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(paths.youtubeTokenFile, 'utf8'));
  } catch {
    throw createHttpError(401, 'Saved YouTube authorization is invalid. Reconnect your YouTube account.');
  }
}

async function saveStoredToken(paths, tokenObj) {
  await fsp.mkdir(path.dirname(paths.youtubeTokenFile), { recursive: true });
  await fsp.writeFile(paths.youtubeTokenFile, JSON.stringify(tokenObj, null, 2), 'utf8');
  if (process.platform !== 'win32') {
    await fsp.chmod(paths.youtubeTokenFile, 0o600).catch(() => {});
  }
}

function isTokenExpired(tokenObj) {
  if (!tokenObj?.expiry) return false;
  const expiryMs = Date.parse(tokenObj.expiry);
  if (!Number.isFinite(expiryMs)) return false;
  return Date.now() >= expiryMs - 60_000;
}

async function getValidYoutubeAccessToken(paths) {
  const tokenObj = loadStoredToken(paths);
  if (!tokenObj || (!tokenObj.token && !tokenObj.access_token)) {
    return null;
  }
  if (!isTokenExpired(tokenObj)) {
    return {
      accessToken: tokenObj.token || tokenObj.access_token,
      scopes: Array.isArray(tokenObj.scopes) ? tokenObj.scopes : [],
    };
  }
  if (!tokenObj.refresh_token) {
    throw createHttpError(401, 'YouTube authorization expired. Reconnect your account.');
  }

  let clientId = tokenObj.client_id;
  let clientSecret = tokenObj.client_secret;
  let tokenUri = tokenObj.token_uri || GOOGLE_TOKEN_URL;
  if (!clientId || !clientSecret) {
    const cfg = readYoutubeClientConfig(paths);
    if (cfg) {
      const creds = getOAuthClientCredentials(cfg);
      clientId = creds.clientId;
      clientSecret = creds.clientSecret;
      tokenUri = creds.tokenUri;
    }
  }

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: tokenObj.refresh_token,
    grant_type: 'refresh_token',
  });

  let res;
  try {
    res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
  } catch (err) {
    throw createHttpError(401, `YouTube authorization expired or could not be refreshed: ${err.message}`);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw createHttpError(401, 'YouTube authorization expired or could not be refreshed. Reconnect your account.');
  }

  const updated = {
    ...tokenObj,
    token: data.access_token,
    expiry: new Date(Date.now() + Number(data.expires_in || 3600) * 1000).toISOString(),
  };
  if (data.scope) {
    updated.scopes = String(data.scope).split(/\s+/).filter(Boolean);
  }
  await saveStoredToken(paths, updated);

  return {
    accessToken: updated.token,
    scopes: Array.isArray(updated.scopes) ? updated.scopes : [],
  };
}

async function getYoutubeStatus(paths) {
  const clientConfig = readYoutubeClientConfig(paths);
  const configured = Boolean(clientConfig);
  let connected = false;
  let hasReadScope = false;

  if (configured) {
    try {
      const tokenInfo = await getValidYoutubeAccessToken(paths);
      if (tokenInfo && tokenInfo.accessToken) {
        connected = true;
        hasReadScope = tokenInfo.scopes.some(
          (s) => s.includes('youtube.readonly') || s === 'https://www.googleapis.com/auth/youtube'
        );
      }
    } catch {
      connected = false;
    }
  }

  return { configured, connected, hasReadScope };
}

async function disconnectYoutube(paths) {
  await fsp.unlink(paths.youtubeTokenFile).catch(() => {});
  return { disconnected: true };
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

/**
 * Start a short-lived loopback HTTP server on 127.0.0.1 for desktop OAuth,
 * open the consent screen in the user's browser, exchange the auth code, and close cleanly.
 */
async function connectYoutubeInteractive(paths, { openExternal, onComplete } = {}) {
  const clientConfig = readYoutubeClientConfig(paths);
  if (!clientConfig) {
    throw createHttpError(503, 'Google OAuth is not configured. Add youtube_config to key/key.json.');
  }
  const creds = getOAuthClientCredentials(clientConfig);
  const state = crypto.randomBytes(24).toString('hex');

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutHandle = null;

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${server.address().port}`);
        if (reqUrl.pathname !== '/oauth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }

        const returnedState = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');
        const error = reqUrl.searchParams.get('error');

        if (error || !code || returnedState !== state) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center;"><h2>YouTube connection cancelled</h2><p>You can close this browser tab and return to Clipflow.</p></body></html>');
          cleanup();
          const result = { ok: false, status: 'cancelled' };
          onComplete?.(result);
          if (!settled) {
            settled = true;
            resolve(result);
          }
          return;
        }

        const redirectUri = `http://127.0.0.1:${server.address().port}/oauth/callback`;
        const bodyParams = new URLSearchParams({
          code,
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        });

        const tokenRes = await fetch(creds.tokenUri, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: bodyParams.toString(),
        });
        const tokenPayload = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenPayload.access_token) {
          throw new Error(tokenPayload.error_description || tokenPayload.error || 'Token exchange failed');
        }

        const existingToken = (() => {
          try {
            return loadStoredToken(paths);
          } catch {
            return null;
          }
        })();

        const saved = {
          token: tokenPayload.access_token,
          refresh_token: tokenPayload.refresh_token || existingToken?.refresh_token || null,
          token_uri: creds.tokenUri,
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          scopes: tokenPayload.scope ? String(tokenPayload.scope).split(/\s+/).filter(Boolean) : YOUTUBE_SCOPES,
          expiry: new Date(Date.now() + Number(tokenPayload.expires_in || 3600) * 1000).toISOString(),
        };
        await saveStoredToken(paths, saved);

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center;"><h2>Connected to Clipflow</h2><p>Your YouTube channel is now connected. You can close this tab and return to Clipflow.</p></body></html>');

        cleanup();
        const result = { ok: true, status: 'connected' };
        onComplete?.(result);
        if (!settled) {
          settled = true;
          resolve(result);
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center;"><h2>YouTube connection error</h2><p>${escapeHtml(err.message)}</p></body></html>`);
        cleanup();
        const result = { ok: false, status: 'error', error: err.message };
        onComplete?.(result);
        if (!settled) {
          settled = true;
          resolve(result);
        }
      }
    });

    function cleanup() {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      server.close();
    }

    server.on('error', (err) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    server.listen(0, '127.0.0.1', async () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
      const authParams = new URLSearchParams({
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: YOUTUBE_SCOPES.join(' '),
        access_type: 'offline',
        include_granted_scopes: 'true',
        prompt: 'consent',
        state,
      });
      const authorizationUrl = `${creds.authUri}?${authParams.toString()}`;

      timeoutHandle = setTimeout(() => {
        cleanup();
        const resTimeout = { ok: false, status: 'cancelled' };
        onComplete?.(resTimeout);
        if (!settled) {
          settled = true;
          resolve(resTimeout);
        }
      }, 3 * 60 * 1000);

      try {
        await openExternal(authorizationUrl);
      } catch (err) {
        cleanup();
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    });
  });
}

/**
 * Format a UTC Date into IST ("Asia/Kolkata", UTC+05:30 fixed offset with no DST).
 */
function toIstParts(dateInput) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const istMs = dt.getTime() + 330 * 60 * 1000;
  const shifted = new Date(istMs);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    istMs,
  };
}

function fromIstParts(year, month, day, hour, minute = 0, second = 0) {
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - 330 * 60 * 1000;
  return new Date(utcMs);
}

function slotHourKeyFromParts(parts) {
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  const h = String(parts.hour).padStart(2, '0');
  return `${parts.year}-${m}-${d} ${h}`;
}

function parseSlotInputAsIstDate(inputStr) {
  const clean = String(inputStr || '').trim().replace(' ', 'T');
  const shortMatch = clean.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (shortMatch) {
    return fromIstParts(
      Number(shortMatch[1]),
      Number(shortMatch[2]),
      Number(shortMatch[3]),
      Number(shortMatch[4]),
      Number(shortMatch[5]),
      0
    );
  }
  const dt = new Date(clean);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function markOccupiedNearStandardSlots(occupiedSet, dt) {
  const parts = toIstParts(dt);
  occupiedSet.add(slotHourKeyFromParts(parts));
  for (const h of TARGET_SLOT_HOURS) {
    const standardDate = fromIstParts(parts.year, parts.month, parts.day, h, 0, 0);
    if (Math.abs((dt.getTime() - standardDate.getTime()) / 1000) <= 5400) {
      occupiedSet.add(slotHourKeyFromParts(toIstParts(standardDate)));
    }
  }
}

function recordUploadedShort(paths, { videoId, title, publishAtIso }) {
  try {
    let records = [];
    if (fs.existsSync(paths.uploadedShortsFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(paths.uploadedShortsFile, 'utf8'));
        if (Array.isArray(parsed)) records = parsed;
      } catch {
        records = [];
      }
    }
    records.push({
      videoId,
      title,
      publishAt: publishAtIso || null,
      uploadedAt: new Date().toISOString(),
    });
    fs.mkdirSync(path.dirname(paths.uploadedShortsFile), { recursive: true });
    fs.writeFileSync(paths.uploadedShortsFile, JSON.stringify(records, null, 2), 'utf8');
  } catch {
    // Non-fatal history record failure
  }
}

function getLocalOccupiedSlots(paths) {
  const occupied = new Set();
  if (!fs.existsSync(paths.uploadedShortsFile)) return occupied;
  try {
    const records = JSON.parse(fs.readFileSync(paths.uploadedShortsFile, 'utf8'));
    if (!Array.isArray(records)) return occupied;
    for (const r of records) {
      const timeStr = r.publishAt || r.uploadedAt;
      if (!timeStr) continue;
      const dt = new Date(timeStr);
      if (!Number.isNaN(dt.getTime())) {
        markOccupiedNearStandardSlots(occupied, dt);
      }
    }
  } catch {
    // Ignore malformed history
  }
  return occupied;
}

function pruneLocalUploadedShorts(paths, liveVideoIds) {
  if (!fs.existsSync(paths.uploadedShortsFile)) return;
  try {
    const records = JSON.parse(fs.readFileSync(paths.uploadedShortsFile, 'utf8'));
    if (!Array.isArray(records)) return;
    const pruned = records.filter((r) => liveVideoIds.has(r.videoId));
    if (pruned.length !== records.length) {
      fs.writeFileSync(paths.uploadedShortsFile, JSON.stringify(pruned, null, 2), 'utf8');
    }
  } catch {
    // Ignore prune error
  }
}

function parseIso8601DurationSeconds(durationStr) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(durationStr || ''));
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

async function getOccupiedYoutubeSlots(paths, accessToken) {
  const occupied = new Set();
  let liveSynced = false;
  try {
    const authHeaders = { Authorization: `Bearer ${accessToken}` };
    const chRes = await fetch(`${YOUTUBE_API_BASE}/channels?mine=true&part=contentDetails`, {
      headers: authHeaders,
    });
    if (!chRes.ok) throw new Error(`channels.list HTTP ${chRes.status}`);
    const chJson = await chRes.json();
    const items = chJson.items || [];
    if (!items.length) return { occupied: getLocalOccupiedSlots(paths), liveSynced: true };

    const uploadsPlaylistId = items[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploadsPlaylistId) return { occupied: getLocalOccupiedSlots(paths), liveSynced: true };

    const videoIds = [];
    let nextPageToken = null;
    for (let page = 0; page < 3; page += 1) {
      const url = new URL(`${YOUTUBE_API_BASE}/playlistItems`);
      url.searchParams.set('playlistId', uploadsPlaylistId);
      url.searchParams.set('part', 'contentDetails');
      url.searchParams.set('maxResults', '50');
      if (nextPageToken) url.searchParams.set('pageToken', nextPageToken);

      const plRes = await fetch(url, { headers: authHeaders });
      if (!plRes.ok) throw new Error(`playlistItems.list HTTP ${plRes.status}`);
      const plJson = await plRes.json();
      for (const item of plJson.items || []) {
        const vid = item?.contentDetails?.videoId;
        if (vid && !videoIds.includes(vid)) videoIds.push(vid);
      }
      nextPageToken = plJson.nextPageToken;
      if (!nextPageToken) break;
    }

    if (!videoIds.length) return { occupied, liveSynced: true };

    for (let i = 0; i < videoIds.length; i += 50) {
      const chunk = videoIds.slice(i, i + 50);
      const vidUrl = new URL(`${YOUTUBE_API_BASE}/videos`);
      vidUrl.searchParams.set('id', chunk.join(','));
      vidUrl.searchParams.set('part', 'snippet,contentDetails,status');

      const vidRes = await fetch(vidUrl, { headers: authHeaders });
      if (!vidRes.ok) throw new Error(`videos.list HTTP ${vidRes.status}`);
      const vidJson = await vidRes.json();

      for (const video of vidJson.items || []) {
        const durSec = parseIso8601DurationSeconds(video?.contentDetails?.duration || '');
        if (durSec > MAX_SHORT_SECONDS && durSec > 0) continue;
        const publishStr = video?.status?.publishAt || video?.snippet?.publishedAt;
        if (!publishStr) continue;
        const dt = new Date(publishStr);
        if (!Number.isNaN(dt.getTime())) {
          markOccupiedNearStandardSlots(occupied, dt);
        }
      }
    }

    liveSynced = true;
    pruneLocalUploadedShorts(paths, new Set(videoIds));
    return { occupied, liveSynced };
  } catch {
    return { occupied: getLocalOccupiedSlots(paths), liveSynced: false };
  }
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatIstSlotObject(dateObj) {
  const p = toIstParts(dateObj);
  const yyyy = String(p.year).padStart(4, '0');
  const mm = String(p.month).padStart(2, '0');
  const dd = String(p.day).padStart(2, '0');
  const hh24 = String(p.hour).padStart(2, '0');
  const min = String(p.minute).padStart(2, '0');
  const sec = String(p.second).padStart(2, '0');

  const ampm = p.hour >= 12 ? 'PM' : 'AM';
  const h12 = String(p.hour % 12 || 12).padStart(2, '0');
  const monthName = MONTHS_SHORT[p.month - 1];

  return {
    localInput: `${yyyy}-${mm}-${dd}T${hh24}:${min}`,
    formatted: `${dd} ${monthName} ${yyyy}, ${h12}:${min} ${ampm} IST`,
    iso: `${yyyy}-${mm}-${dd}T${hh24}:${min}:${sec}+05:30`,
    utcIso: dateObj.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

function calculateNextAvailableSlots(occupiedSlots, count = 1, excludedSlots = [], now = new Date()) {
  const occupied = new Set(occupiedSlots);
  for (const ex of excludedSlots || []) {
    if (!ex) continue;
    const dt = parseSlotInputAsIstDate(ex);
    if (dt) occupied.add(slotHourKeyFromParts(toIstParts(dt)));
  }

  const earliestAllowedMs = now.getTime() + MIN_SCHEDULE_BUFFER_MINUTES * 60 * 1000;
  const available = [];
  const startParts = toIstParts(now);

  for (let dayOffset = 0; dayOffset < 180 && available.length < count; dayOffset += 1) {
    const baseUtc = Date.UTC(startParts.year, startParts.month - 1, startParts.day + dayOffset, 0, 0, 0) - 330 * 60 * 1000;
    const dayParts = toIstParts(new Date(baseUtc));
    for (const h of TARGET_SLOT_HOURS) {
      const candidate = fromIstParts(dayParts.year, dayParts.month, dayParts.day, h, 0, 0);
      if (candidate.getTime() <= earliestAllowedMs) continue;
      const key = slotHourKeyFromParts(toIstParts(candidate));
      if (!occupied.has(key)) {
        available.push(candidate);
        occupied.add(key);
        if (available.length >= count) break;
      }
    }
  }

  return available.map(formatIstSlotObject);
}

async function getNextYoutubeSlots(paths, { count = 1, exclude = [] } = {}) {
  let tokenInfo = null;
  try {
    tokenInfo = await getValidYoutubeAccessToken(paths);
  } catch {
    tokenInfo = null;
  }

  let occupiedSlots = getLocalOccupiedSlots(paths);
  let isConnected = false;
  let liveSynced = false;
  let warning = null;

  if (tokenInfo && tokenInfo.accessToken) {
    isConnected = true;
    const result = await getOccupiedYoutubeSlots(paths, tokenInfo.accessToken);
    occupiedSlots = result.occupied;
    liveSynced = result.liveSynced;
    if (!liveSynced) {
      warning = 'Could not sync YouTube channel uploads; calculated based on local calendar.';
    }
  } else {
    warning = 'YouTube is not connected. Connect your account to detect existing scheduled videos on your channel.';
  }

  const slots = calculateNextAvailableSlots(occupiedSlots, Math.min(50, Math.max(1, count)), exclude);
  return {
    timezone: 'Asia/Kolkata',
    youtubeConnected: isConnected,
    liveSynced,
    needsReauth: isConnected && !liveSynced,
    warning,
    occupied: Array.from(occupiedSlots).sort(),
    slots,
  };
}

async function uploadToYoutube(renderedPath, request, paths, { onProgress, signal } = {}) {
  if (signal?.aborted) throw createHttpError(409, 'This upload was canceled.');
  if (!renderedPath || !fs.existsSync(renderedPath)) {
    throw createHttpError(404, 'The rendered Short was not found. Render it again.');
  }

  const tokenInfo = await getValidYoutubeAccessToken(paths);
  if (!tokenInfo || !tokenInfo.accessToken) {
    throw createHttpError(401, 'Connect your YouTube account before uploading.');
  }

  let publishAtIso = null;
  if (request.publishAt) {
    const dt = new Date(request.publishAt);
    if (Number.isNaN(dt.getTime())) {
      throw createHttpError(422, 'Scheduled publish time is invalid.');
    }
    if (dt.getTime() <= Date.now()) {
      throw createHttpError(422, 'Scheduled publish time must be in the future.');
    }
    publishAtIso = dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  onProgress?.(50, 'Uploading to YouTube', 'running');

  const rawTags = [...(request.tags || []), YOUTUBE_UPLOAD_DEFAULTS.gameTitleTag];
  const deduped = [...new Set(rawTags.map((t) => String(t || '').trim()).filter(Boolean))];
  const clampedTags = [];
  let totalTagChars = 0;
  for (const tag of deduped) {
    if (clampedTags.length >= 30 || totalTagChars + tag.length > 490) break;
    clampedTags.push(tag);
    totalTagChars += tag.length;
  }

  const metadataBody = {
    snippet: {
      title: request.title,
      description: request.description || '',
      tags: clampedTags,
      categoryId: YOUTUBE_UPLOAD_DEFAULTS.categoryId,
      defaultLanguage: YOUTUBE_UPLOAD_DEFAULTS.metadataLanguage,
    },
    localizations: {
      [YOUTUBE_UPLOAD_DEFAULTS.metadataLanguage]: {
        title: request.title,
        description: request.description || '',
      },
    },
    status: {
      privacyStatus: publishAtIso ? 'private' : 'public',
      selfDeclaredMadeForKids: YOUTUBE_UPLOAD_DEFAULTS.madeForKids,
      ...(publishAtIso ? { publishAt: publishAtIso } : {}),
    },
  };

  const stat = await fsp.stat(renderedPath);
  const fileSize = stat.size;
  const mimeType = renderedPath.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';

  const initRes = await fetch(
    `${YOUTUBE_UPLOAD_URL}?uploadType=resumable&part=snippet,status,localizations`,
    {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${tokenInfo.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(fileSize),
        'X-Upload-Content-Type': mimeType,
      },
      body: JSON.stringify(metadataBody),
    }
  );

  if (!initRes.ok) {
    await throwYoutubeHttpError(initRes, onProgress);
  }

  const uploadLocation = initRes.headers.get('location');
  if (!uploadLocation) {
    onProgress?.(100, 'Upload failed', 'failed');
    throw createHttpError(502, 'YouTube did not return a resumable upload location.');
  }

  const chunkSize = 8 * 1024 * 1024;
  const fh = await fsp.open(renderedPath, 'r');
  let uploadResponseJson = null;

  try {
    let offset = 0;
    while (offset < fileSize) {
      if (signal?.aborted) {
        onProgress?.(100, 'Canceled', 'canceled');
        throw createHttpError(409, 'This upload was canceled. Any chunk already being sent was allowed to finish.');
      }

      const bytesToRead = Math.min(chunkSize, fileSize - offset);
      const buf = Buffer.allocUnsafe(bytesToRead);
      const { bytesRead } = await fh.read(buf, 0, bytesToRead, offset);
      const slice = bytesRead === bytesToRead ? buf : buf.subarray(0, bytesRead);
      const rangeEnd = offset + slice.length - 1;

      const chunkRes = await fetch(uploadLocation, {
        method: 'PUT',
        signal,
        headers: {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${offset}-${rangeEnd}/${fileSize}`,
          'Content-Type': mimeType,
        },
        body: slice,
      });

      offset += slice.length;
      const pct = 50 + Math.round((offset / fileSize) * 50);
      onProgress?.(Math.min(99, pct), 'Uploading to YouTube', 'running');

      if (chunkRes.status === 200 || chunkRes.status === 201) {
        uploadResponseJson = await chunkRes.json().catch(() => null);
        break;
      }
      if (chunkRes.status !== 308) {
        await throwYoutubeHttpError(chunkRes, onProgress);
      }
    }
  } finally {
    await fh.close().catch(() => {});
  }

  const videoId = uploadResponseJson?.id;
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    onProgress?.(100, 'Upload failed', 'failed');
    throw createHttpError(502, 'YouTube returned an unexpected upload response.');
  }

  onProgress?.(100, 'Uploaded', 'completed');
  recordUploadedShort(paths, {
    videoId,
    title: request.title,
    publishAtIso,
  });

  const videoUrl = request.aspectRatio === '16:9'
    ? `https://www.youtube.com/watch?v=${videoId}`
    : `https://www.youtube.com/shorts/${videoId}`;

  return { videoId, url: videoUrl };
}

async function throwYoutubeHttpError(res, onProgress) {
  onProgress?.(100, 'Upload failed', 'failed');
  const raw = await res.text().catch(() => '');
  let reasons = new Set();
  try {
    const body = JSON.parse(raw);
    const errors = body?.error?.errors || [];
    reasons = new Set(errors.map((e) => e?.reason).filter(Boolean));
  } catch {
    // Non-JSON error
  }
  if (res.status === 401) {
    throw createHttpError(401, 'YouTube authorization expired. Reconnect your account and retry.');
  }
  if (res.status === 403) {
    if (
      reasons.has('quotaExceeded')
      || reasons.has('dailyLimitExceeded')
      || reasons.has('rateLimitExceeded')
      || reasons.has('userRateLimitExceeded')
    ) {
      throw createHttpError(429, 'YouTube API quota or rate limit was reached. Wait before retrying or check your Google Cloud quota.');
    }
    throw createHttpError(403, 'YouTube rejected the upload. Check API quota, account permissions, and video policies.');
  }
  if (res.status === 429) {
    throw createHttpError(429, 'YouTube is temporarily rate-limiting uploads. Wait and retry.');
  }
  throw createHttpError(502, 'YouTube upload failed. Try again; if it continues, check YouTube API status.');
}

module.exports = {
  readYoutubeClientConfig,
  getYoutubeStatus,
  disconnectYoutube,
  connectYoutubeInteractive,
  getLocalOccupiedSlots,
  parseIso8601DurationSeconds,
  calculateNextAvailableSlots,
  getNextYoutubeSlots,
  uploadToYoutube,
};
