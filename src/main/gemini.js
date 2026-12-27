'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { getGeminiApiKey } = require('./config');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const MODELS_TO_TRY = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];

function parseAiMetadata(text) {
  let cleaned = String(text || '').trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }
  try {
    const data = JSON.parse(cleaned);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return {
        title: String(data.title || '').trim(),
        description: String(data.description || '').trim(),
        tags: String(data.tags || '').trim(),
        caption: String(data.caption || '').trim(),
      };
    }
  } catch {
    // Fall back to header-delimited text format
  }

  const result = { title: '', description: '', tags: '', caption: '' };
  const pattern = /(?:^|\n)\s*\*?\*?\s*(TITLE|DESCRIPTION|TAGS|CAPTION)\s*\*?\*?\s*:\s*\*?\*?\s*([\s\S]*?)(?=(?:\n\s*\*?\*?\s*(?:TITLE|DESCRIPTION|TAGS|CAPTION)\s*\*?\*?\s*:)|$)/gi;
  let match;
  while ((match = pattern.exec(String(text || ''))) !== null) {
    const key = match[1].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      result[key] = match[2].trim().replace(/^\*+|\*+$/g, '').trim();
    }
  }
  return result;
}

function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.mp3') return 'audio/mpeg';
  return 'application/octet-stream';
}

async function uploadGeminiFile(apiKey, filePath, signal) {
  const stat = await fsp.stat(filePath);
  const mimeType = guessMimeType(filePath);
  const displayName = path.basename(filePath);

  const startRes = await fetch(`${GEMINI_API_BASE}/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    signal,
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(stat.size),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    throw new Error(`Gemini file upload init failed (${startRes.status}): ${errText.slice(0, 300)}`);
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini upload service did not return an upload URL.');
  }

  const fileBytes = await fsp.readFile(filePath);
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    signal,
    headers: {
      'Content-Length': String(stat.size),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: fileBytes,
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`Gemini file upload failed (${uploadRes.status}): ${errText.slice(0, 300)}`);
  }

  const json = await uploadRes.json();
  const fileInfo = json.file || json;
  if (!fileInfo || !fileInfo.uri || !fileInfo.name) {
    throw new Error('Gemini upload response did not include file URI.');
  }

  // Poll until ACTIVE if needed
  let current = fileInfo;
  for (let i = 0; i < 15 && current.state === 'PROCESSING'; i += 1) {
    await new Promise((r) => setTimeout(r, 800));
    const checkRes = await fetch(
      `${GEMINI_API_BASE}/v1beta/${current.name}?key=${encodeURIComponent(apiKey)}`,
      { signal }
    );
    if (checkRes.ok) {
      current = await checkRes.json();
    }
  }
  return current;
}

async function deleteGeminiFile(apiKey, fileName) {
  if (!fileName) return;
  try {
    await fetch(`${GEMINI_API_BASE}/v1beta/${fileName}?key=${encodeURIComponent(apiKey)}`, {
      method: 'DELETE',
    });
  } catch {
    // Best-effort cleanup
  }
}

async function generateWithFile(filePath, prompt, { apiKey = getGeminiApiKey(), signal } = {}) {
  const uploaded = await uploadGeminiFile(apiKey, filePath, signal);
  try {
    let rawText = '';
    let lastError = null;
    for (const model of MODELS_TO_TRY) {
      try {
        const res = await fetch(
          `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { file_data: { mime_type: uploaded.mimeType || guessMimeType(filePath), file_uri: uploaded.uri } },
                    { text: prompt },
                  ],
                },
              ],
            }),
          }
        );
        if (!res.ok) {
          const msg = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${msg.slice(0, 300)}`);
        }
        const payload = await res.json();
        const parts = payload?.candidates?.[0]?.content?.parts || [];
        rawText = parts.map((p) => p.text || '').join('').trim();
        if (rawText) break;
      } catch (err) {
        lastError = err;
        if (signal?.aborted) throw err;
      }
    }
    if (!rawText) {
      throw lastError || new Error('No response from AI models');
    }
    return rawText;
  } finally {
    await deleteGeminiFile(apiKey, uploaded.name);
  }
}

function buildStoryboardPrompt(clipDuration, aspectRatio) {
  const isLandscape = aspectRatio === '16:9';
  const formatLabel = isLandscape
    ? 'widescreen 16:9 YouTube gameplay video'
    : 'short-form vertical gameplay clip';

  return `You are the world's foremost Grand Theft Auto VI (GTA 6 / Grand Theft Auto 6) gameplay expert, master gaming strategist, and viral copywriter. You are analyzing actual GTA 6 GAMEPLAY video footage captured from the game for a ${formatLabel}.

The attached image is a storyboard grid showing consecutive frames from the gameplay clip. The clip is ${clipDuration.toFixed(1)} seconds long.

GAMEPLAY ANALYSIS RULES:
- Carefully inspect the storyboard frames to identify the EXACT gameplay action happening:
  * Driving / Chase: High-speed pursuit, evading VCPD police cruisers, PIT maneuvers, dodging traffic, supercar drifting, motorcycle stunts, off-road swamp escapes.
  * Combat / Shootout: Gunfights, weapon mechanics, cover shooting, SWAT battles, explosions, wanted level survival.
  * Heists / Missions: Store robberies, getaway coordination, objective completions, stealth infiltration.
  * Stunts / Sandbox Chaos: Ramp jumps, near-miss collisions, physics ragdolls, vehicle flips, aircraft/boat maneuvers.
  * Open World / Exploration: Vice City cruising, night neon lighting, weather effects, NPC encounters.
- Your title, description, tags, and caption MUST SPECIFICALLY DESCRIBE the gameplay action, vehicles, weapons, and locations shown in these frames. Do NOT use generic filler—talk about what is actually happening in the clip like a pro gamer!

CRITICAL INSTRUCTIONS & FORMATTING REQUIREMENTS:
1. TITLE:
   - Provide an attention-grabbing, viral YouTube title under 60 characters with an emoji that describes the SPECIFIC gameplay action and ends strictly with #gta6 (e.g. 🔥 5-Star VCPD Chase Escape! #gta6, 😱 Insane Supercar Stunt Jump #gta6, 🎯 Clean Heist Shootout in Vice City #gta6, 🏎️ Drifting Through Vice Beach Traffic #gta6).
   - Do NOT use #Shorts or #short. End the title strictly with #gta6.

2. DESCRIPTION (YouTube Shorts - MANDATORY: 150 TO 180 WORDS):
   - TOTAL WORD COUNT: MUST BE BETWEEN 150 AND 180 WORDS.
   - DO NOT write a single continuous wall of text or essay! Structure it into clearly spaced paragraphs and bullet points breaking down this gameplay sequence:
     * Paragraph 1 (~50 words): High-adrenaline gameplay hook describing the exact situation, stakes, and action in the clip with vivid gamer storytelling and emojis (e.g. 🔥, 🌴, 🚨, ⚡).
     * Paragraph 2 / Bullet Points (~50-60 words): Play-by-play gameplay breakdown formatted as clean bullet points detailing the moves, handling, tactics, or physics seen in the clip (e.g. • 🎯 Tactical evasive maneuver... • 💥 Close-call collision at top speed... • 🏎️ Precision drift around the corner...).
     * Paragraph 3 (~30-40 words): Engaging gameplay discussion question asking viewers how they would handle this situation + Subscribe Call-to-Action with emojis (e.g. 🔔, 👇).
     * Final Line / Paragraph: 8 to 12 top-ranking GTA 6 gameplay and gaming SEO hashtags (e.g. #GTA6 #GTA6Gameplay #GrandTheftAuto6 #GTAVI #ViceCity #GTA6Clips #GamingShorts #RockstarGames #EpicGamingMoments #ViralGaming).

3. TAGS:
   - Up to 25 highly relevant, comma-separated SEO keywords focused on the specific GTA 6 gameplay actions shown (no '#' symbols, e.g. GTA 6 Gameplay, GTA 6, Grand Theft Auto 6, GTA VI, GTA 6 Police Chase, GTA 6 Driving, GTA 6 Stunts, Vice City, Leonida, GTA 6 Shootout, PS5 Gameplay, Next Gen Gaming, GTA 6 Clips, Open World Gaming).

4. CAPTION (Instagram Reels - MANDATORY: 150 TO 180 WORDS):
   - TOTAL WORD COUNT: MUST BE BETWEEN 150 AND 180 WORDS (strictly under 2,000 characters).
   - DO NOT write a dense block of text or essay! Structure it into readable paragraphs and points:
     * Paragraph 1 (~50 words): Scroll-stopping gameplay hook highlighting the wildest part of this clip with emojis (e.g. 😱, 🏎️, 🔥, 👀).
     * Paragraph 2 / Bullet Points (~50-60 words): Action takeaways and gameplay highlights in bullet points with emojis (e.g. • ⚡ ... • 🎮 ... • 💥 ...).
     * Paragraph 3 (~30-40 words): Interactive community question about this gameplay moment + Follow Call-to-Action (e.g. 💬, 👇).
     * Final Line / Paragraph: 8 to 12 trending, high-traffic GTA 6 and Reels SEO hashtags (e.g. #gta6 #gta6gameplay #gtavi #grandtheftauto6 #vicecity #gamingreels #reelsinstagram #viralreels #rockstargames #explorepage).

OUTPUT FORMAT (Keep this exact format with headers):
TITLE: <viral gameplay title under 60 characters with emoji and ending with #gta6>
DESCRIPTION: <well-structured 150-180 word description in multiple paragraphs/points describing the gameplay with emojis and final GTA 6 SEO hashtags>
TAGS: <comma-separated GTA 6 gameplay tags without '#'>
CAPTION: <well-structured 150-180 word caption in multiple paragraphs/points describing the gameplay with emojis and final GTA 6 SEO hashtags>`;
}

function finalizeAiMetadata(rawText, { segments, clipType = 'short', aspectRatio = '9:16' }) {
  const parsed = parseAiMetadata(rawText);
  const startDisp = segments[0].start;
  const endDisp = segments[segments.length - 1].end;
  const cutsSuffix = segments.length > 1 ? ` (${segments.length} cuts)` : '';
  const fallbackPrefix = aspectRatio === '16:9' ? 'GTA 6 Video' : 'GTA 6 Short';

  let title = parsed.title || `${fallbackPrefix} ${Math.round(startDisp)}s-${Math.round(endDisp)}s${cutsSuffix}`;
  if (/#shorts?\b/i.test(title)) {
    title = title.replace(/#shorts?\b/gi, '#gta6');
  } else if (!title.toLowerCase().includes('#gta6') && clipType === 'short') {
    title = `${title} #gta6`.trim();
  }
  title = title.replace(/\s+/g, ' ').trim();

  const desc = parsed.description || '';
  let rawTagList = (parsed.tags || '')
    .split(',')
    .map((t) => t.trim().replace(/^#+/, ''))
    .filter(Boolean);
  if (!rawTagList.length) {
    rawTagList = [
      'GTA 6', 'Grand Theft Auto 6', 'GTA VI', 'GTA 6 Gameplay', 'Vice City',
      'Leonida', 'Lucia', 'Jason', 'Rockstar Games', 'GTA 6 Shorts',
      'Next Gen Gaming', 'Open World', 'Gaming',
    ];
  }
  const dedupedTags = [...new Set(rawTagList)];
  const filteredTags = [];
  let currentLen = 0;
  for (const t of dedupedTags.slice(0, 20)) {
    if (currentLen + t.length + 2 > 400) break;
    filteredTags.push(t);
    currentLen += t.length + 2;
  }
  const tags = filteredTags.join(', ');

  let caption = parsed.caption || '';
  if (clipType === 'reel' && !caption) {
    caption = title;
  }

  return {
    title: title.slice(0, 100),
    description: desc.slice(0, 5000),
    tags,
    caption: caption.slice(0, 2200),
  };
}

module.exports = {
  parseAiMetadata,
  generateWithFile,
  buildStoryboardPrompt,
  finalizeAiMetadata,
};
