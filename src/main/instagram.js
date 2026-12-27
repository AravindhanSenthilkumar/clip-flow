'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { MAX_INSTAGRAM_REEL_BYTES, getSetting, readKeyBundle, readJsonKeyFile } = require('./config');
const { createHttpError } = require('./media');

function readInstagramSettings(paths) {
  const { data } = readKeyBundle(paths);
  let igSection = data.instagram_config && typeof data.instagram_config === 'object' ? data.instagram_config : {};
  let cloudSection = data.cloudinary_config && typeof data.cloudinary_config === 'object' ? data.cloudinary_config : {};

  if (!Object.keys(igSection).length && !Object.keys(cloudSection).length) {
    const legacy = readJsonKeyFile(paths.legacyInstagramConfigFile);
    if (legacy) {
      igSection = legacy.instagram_config || {};
      cloudSection = legacy.cloudinary_config || {};
    }
  }

  const graphVersion = getSetting('INSTAGRAM_GRAPH_API_VERSION') || String(igSection.api_version || 'v27.0').trim();
  const cloudName = getSetting('CLOUDINARY_CLOUD_NAME') || String(cloudSection.cloud_name || '').trim();
  const cloudApiKey = getSetting('CLOUDINARY_API_KEY') || String(cloudSection.api_key || '').trim();
  const cloudApiSecret = getSetting('CLOUDINARY_API_SECRET') || String(cloudSection.api_secret || '').trim();

  return {
    igSection,
    graphVersion: /^v\d+\.\d+$/.test(graphVersion) ? graphVersion : 'v27.0',
    cloudinary: {
      cloudName,
      apiKey: cloudApiKey,
      apiSecret: cloudApiSecret,
    },
  };
}

function readInstagramCredentials(paths) {
  const settings = readInstagramSettings(paths);
  const envAccountId = getSetting('IG_ACCOUNT_ID');
  const envAccessToken = getSetting('IG_ACCESS_TOKEN');

  let accountId = '';
  let accessToken = '';

  if (envAccountId || envAccessToken) {
    if (!envAccountId || !envAccessToken) {
      throw createHttpError(503, 'Set both IG_ACCOUNT_ID and IG_ACCESS_TOKEN, or configure the Instagram credential file.');
    }
    accountId = envAccountId;
    accessToken = envAccessToken;
  } else if (settings.igSection.account_id || settings.igSection.access_token) {
    accountId = String(settings.igSection.account_id || '').trim();
    accessToken = String(settings.igSection.access_token || '').trim();
    if (!accountId || !accessToken) {
      throw createHttpError(503, 'Provide both account_id and access_token in key/key.json.');
    }
  } else if (fs.existsSync(paths.legacyInstagramCredFile)) {
    const content = fs.readFileSync(paths.legacyInstagramCredFile, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const label = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (label === 'instagram account id' || label === 'account id') accountId = val;
      if (label === 'generated token' || label === 'access token') accessToken = val;
    }
  } else {
    return null;
  }

  if (!/^[0-9]{1,32}$/.test(accountId) || accessToken.length < 20) {
    throw createHttpError(503, 'Instagram credentials are invalid. Provide a numeric account ID and a valid access token.');
  }
  return { accountId, accessToken, settings };
}

function cloudinaryIsConfigured(settings) {
  return Boolean(settings.cloudinary.cloudName && settings.cloudinary.apiKey && settings.cloudinary.apiSecret);
}

function signCloudinaryParams(params, apiSecret) {
  const keys = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== '')
    .sort();
  const base = keys.map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(`${base}${apiSecret}`).digest('hex');
}

async function instagramGraphRequest(method, graphVersion, graphPath, accessToken, params = {}) {
  const url = new URL(`https://graph.facebook.com/${graphVersion}/${graphPath}`);
  const fetchOptions = { method };

  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
    url.searchParams.set('access_token', accessToken);
  } else {
    const formBody = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      formBody.set(k, String(v));
    }
    formBody.set('access_token', accessToken);
    fetchOptions.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    fetchOptions.body = formBody.toString();
  }

  let res;
  try {
    res = await fetch(url, fetchOptions);
  } catch {
    throw createHttpError(502, 'Could not reach Instagram. Check the connection and retry.');
  }

  const payload = await res.json().catch(() => null);
  if (!payload || typeof payload !== 'object') {
    throw createHttpError(502, 'Instagram returned an invalid response.');
  }

  if (res.status >= 400 || payload.error) {
    const errObj = payload.error && typeof payload.error === 'object' ? payload.error : {};
    const code = errObj.code;
    const rawMsg = typeof errObj.message === 'string' ? errObj.message.trim() : 'Meta returned an error without a message.';
    const safeMsg = rawMsg.split(accessToken).join('[redacted]').slice(0, 500);

    if (res.status === 429 || [4, 17, 32, 613].includes(code)) {
      throw createHttpError(429, 'Instagram is rate-limiting requests. Wait and retry.');
    }
    if (res.status === 401 || res.status === 403) {
      throw createHttpError(res.status, 'Instagram rejected the access token or permissions. Reconnect with the required publishing permissions.');
    }
    if (res.status === 400) {
      throw createHttpError(422, `Instagram rejected this Reel request. Check the Reel format and account settings. ${safeMsg}`);
    }
    throw createHttpError(502, 'Instagram Graph API request failed. Check credentials and retry.');
  }

  return payload;
}

async function fetchInstagramProfile(accountId, accessToken, graphVersion) {
  const profile = await instagramGraphRequest('GET', graphVersion, accountId, accessToken, { fields: 'id,username' });
  if (profile.id !== accountId) {
    throw createHttpError(502, 'Instagram returned a different account than configured.');
  }
  return profile;
}

async function getInstagramStatus(paths) {
  const settings = readInstagramSettings(paths);
  const hostingConfigured = cloudinaryIsConfigured(settings);
  let accountConnected = false;

  try {
    const creds = readInstagramCredentials(paths);
    if (!creds) {
      return {
        configured: false,
        accountConnected: false,
        connected: false,
        hostingConfigured,
        error: 'Add instagram_config.account_id and instagram_config.access_token to key/key.json.',
      };
    }
    const profile = await fetchInstagramProfile(creds.accountId, creds.accessToken, settings.graphVersion);
    accountConnected = true;
    const status = {
      configured: true,
      accountConnected: true,
      connected: hostingConfigured,
      hostingConfigured,
    };
    if (!hostingConfigured) {
      status.error = 'Configure Cloudinary in key/key.json to temporarily host Instagram Reels.';
    }
    if (typeof profile.username === 'string' && profile.username) {
      status.username = profile.username;
    }
    return status;
  } catch (err) {
    return {
      configured: fs.existsSync(paths.legacyInstagramCredFile)
        || Boolean(settings.igSection.account_id || settings.igSection.access_token)
        || Boolean(getSetting('IG_ACCOUNT_ID') || getSetting('IG_ACCESS_TOKEN')),
      accountConnected,
      connected: false,
      hostingConfigured,
      error: err.detail || err.message,
    };
  }
}

async function uploadReelToCloudinary(videoPath, renderedId, settings, onProgress, signal) {
  if (!cloudinaryIsConfigured(settings)) {
    throw createHttpError(503, 'Cloudinary is not configured. Set cloud_name, api_key, and api_secret in key/key.json.');
  }
  const { cloudName, apiKey, apiSecret } = settings.cloudinary;
  const publicId = `clipflow/instagram/${renderedId}-${crypto.randomUUID().replace(/-/g, '')}`;
  onProgress?.(10, 'Uploading Reel to temporary hosting', 'running');

  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signCloudinaryParams({ overwrite: 'false', public_id: publicId, timestamp }, apiSecret);

  const fileBuf = await fsp.readFile(videoPath);
  const blob = new Blob([fileBuf], { type: 'video/mp4' });
  const form = new FormData();
  form.append('file', blob, path.basename(videoPath));
  form.append('public_id', publicId);
  form.append('overwrite', 'false');
  form.append('timestamp', timestamp);
  form.append('api_key', apiKey);
  form.append('signature', signature);

  let res;
  try {
    res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/video/upload`, {
      method: 'POST',
      signal,
      body: form,
    });
  } catch (err) {
    await deleteCloudinaryReel(publicId, settings);
    throw createHttpError(502, `Could not upload the Reel to temporary hosting: ${err.message}`);
  }

  const result = await res.json().catch(() => null);
  const secureUrl = result?.secure_url;
  let parsedUrl = null;
  try {
    if (typeof secureUrl === 'string') parsedUrl = new URL(secureUrl);
  } catch {
    parsedUrl = null;
  }
  const expectedPrefix = `/${cloudName}/video/upload/`;
  if (
    !res.ok
    || !result
    || result.public_id !== publicId
    || !parsedUrl
    || parsedUrl.protocol !== 'https:'
    || parsedUrl.hostname !== 'res.cloudinary.com'
    || !parsedUrl.pathname.startsWith(expectedPrefix)
    || !parsedUrl.pathname.endsWith('.mp4')
  ) {
    await deleteCloudinaryReel(publicId, settings);
    throw createHttpError(502, 'Cloudinary returned an invalid video URL.');
  }

  return { publicId, videoUrl: secureUrl };
}

async function deleteCloudinaryReel(publicId, settings) {
  if (!publicId || !cloudinaryIsConfigured(settings)) return false;
  try {
    const { cloudName, apiKey, apiSecret } = settings.cloudinary;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signCloudinaryParams({ invalidate: 'true', public_id: publicId, timestamp }, apiSecret);
    const body = new URLSearchParams({
      public_id: publicId,
      invalidate: 'true',
      timestamp,
      api_key: apiKey,
      signature,
    });
    const res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/video/destroy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json().catch(() => null);
    return res.ok && data && (data.result === 'ok' || data.result === 'not found');
  } catch {
    return false;
  }
}

async function uploadInstagramReel(renderedPath, request, paths, { onProgress, signal } = {}) {
  if (signal?.aborted) throw createHttpError(409, 'This Instagram upload was canceled.');
  const settings = readInstagramSettings(paths);
  if (!cloudinaryIsConfigured(settings)) {
    throw createHttpError(503, 'Cloudinary is not configured. Set cloud_name, api_key, and api_secret in key/key.json.');
  }
  if (!renderedPath || path.extname(renderedPath).toLowerCase() !== '.mp4' || !fs.existsSync(renderedPath)) {
    throw createHttpError(404, 'The rendered Reel was not found. Render it again.');
  }
  const stat = await fsp.stat(renderedPath);
  if (stat.size <= 0) throw createHttpError(422, 'The rendered Reel is empty. Render it again.');
  if (stat.size > MAX_INSTAGRAM_REEL_BYTES) throw createHttpError(422, 'Instagram Reels must be 300 MB or smaller.');

  const creds = readInstagramCredentials(paths);
  if (!creds) {
    throw createHttpError(503, 'Instagram credentials are not configured. Add the account ID and token before publishing.');
  }

  let cloudinaryPublicId = null;
  let mediaId = null;
  let permalink = null;
  let permalinkWarning = false;
  let cleanupFailed = false;

  try {
    onProgress?.(5, 'Checking Instagram account', 'running');
    await fetchInstagramProfile(creds.accountId, creds.accessToken, settings.graphVersion);

    const uploadedAsset = await uploadReelToCloudinary(renderedPath, request.renderedId, settings, onProgress, signal);
    cloudinaryPublicId = uploadedAsset.publicId;

    if (signal?.aborted) throw createHttpError(409, 'This Instagram upload was canceled.');
    onProgress?.(35, 'Creating Instagram Reel', 'running');
    const container = await instagramGraphRequest(
      'POST',
      settings.graphVersion,
      `${creds.accountId}/media`,
      creds.accessToken,
      {
        media_type: 'REELS',
        video_url: uploadedAsset.videoUrl,
        caption: String(request.caption || '').trim(),
        share_to_feed: request.shareToFeed ? 'true' : 'false',
      }
    );
    const containerId = container.id;
    if (typeof containerId !== 'string' || !/^[0-9]{1,32}$/.test(containerId)) {
      throw createHttpError(502, 'Instagram returned an invalid Reel processing ID.');
    }

    const startTime = Date.now();
    const maxWaitMs = 15 * 60 * 1000;
    while (true) {
      if (signal?.aborted) throw createHttpError(409, 'This Instagram upload was canceled.');
      const status = await instagramGraphRequest('GET', settings.graphVersion, containerId, creds.accessToken, {
        fields: 'status_code,status',
      });
      const code = status.status_code;
      if (code === 'FINISHED') break;
      if (code === 'ERROR') {
        throw createHttpError(422, 'Instagram could not process this Reel. Check the MP4 format and try again.');
      }
      if (code === 'EXPIRED') {
        throw createHttpError(410, "Instagram's Reel container expired. Try again.");
      }
      if (code === 'PUBLISHED') {
        throw createHttpError(409, 'Instagram reports this Reel as already published.');
      }
      if (code !== 'IN_PROGRESS') {
        throw createHttpError(502, 'Instagram returned an invalid processing status.');
      }
      const elapsed = Date.now() - startTime;
      if (elapsed >= maxWaitMs) {
        throw createHttpError(504, 'Instagram took too long to process the Reel. Retry later.');
      }
      onProgress?.(Math.min(85, 40 + Math.floor((elapsed / maxWaitMs) * 45)), 'Instagram is processing the Reel', 'running');
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (signal?.aborted) throw createHttpError(409, 'This Instagram upload was canceled.');
    onProgress?.(90, 'Publishing Reel to Instagram', 'running');
    const published = await instagramGraphRequest(
      'POST',
      settings.graphVersion,
      `${creds.accountId}/media_publish`,
      creds.accessToken,
      { creation_id: containerId }
    );
    mediaId = published.id;
    if (typeof mediaId !== 'string' || !/^[0-9]{1,32}$/.test(mediaId)) {
      throw createHttpError(502, 'Instagram returned an invalid publish response. Check your account before retrying.');
    }

    await new Promise((r) => setTimeout(r, 2000));
    try {
      const mediaInfo = await instagramGraphRequest('GET', settings.graphVersion, mediaId, creds.accessToken, {
        fields: 'id,permalink,caption',
      });
      const rawPermalink = mediaInfo.permalink;
      const parsed = typeof rawPermalink === 'string' ? new URL(rawPermalink) : null;
      if (
        mediaInfo.id === mediaId
        && parsed
        && parsed.protocol === 'https:'
        && (parsed.hostname === 'instagram.com' || parsed.hostname === 'www.instagram.com')
      ) {
        permalink = rawPermalink;
      } else {
        permalinkWarning = true;
      }
    } catch {
      permalinkWarning = true;
    }
  } catch (err) {
    if (err.code === 'CANCELLED' || err.statusCode === 409) {
      onProgress?.(100, 'Canceled', 'canceled');
    } else {
      onProgress?.(100, 'Upload failed', 'failed');
    }
    throw err;
  } finally {
    if (cloudinaryPublicId) {
      const ok = await deleteCloudinaryReel(cloudinaryPublicId, settings);
      cleanupFailed = !ok;
    }
  }

  onProgress?.(
    100,
    cleanupFailed ? 'Published; temporary hosting cleanup needs attention' : 'Published to Instagram',
    'completed'
  );

  return {
    mediaId,
    cleanupWarning: cleanupFailed,
    permalink,
    permalinkWarning,
  };
}

module.exports = {
  getInstagramStatus,
  uploadInstagramReel,
};
