# Clipflow (macOS Desktop App)

Clipflow is a standalone macOS Electron desktop app that turns long-form videos into ready-to-publish **4K / HDR10 YouTube Shorts & 16:9 Videos**, **Instagram Reels**, and **Quick 9:16 4K WebM Clips**—with zero Python runtime and zero separate web server.

## Architecture

- `src/main/` — Native Electron main process modules (FFmpeg/FFprobe media engine, HDR10/Canvas image & subtitle renderer, Gemini AI metadata & audio transcription client, YouTube OAuth loopback & resumable uploader, Instagram + Cloudinary publisher, duplicate-free local export)
- `src/preload/preload.js` — Context-isolated IPC bridge (`window.clipflow`)
- `src/renderer/` — Native desktop HTML/CSS/JS Studio workspace (`index.html`, `styles.css`, `app.js`)
- `build/` — macOS app icon assets (`icon.icns`, `icon.png`)
- `logo/` — Project logo folder (`logo.png`, `logo-2.png` HDR10 PQ, plus any custom logos)
- `key/key.json` — Local credentials (`youtube_config`, `instagram_config`, `cloudinary_config`, `gemini_config`)
- `tests/` — Native Node test runner suite (`node --test`)

## Features

- **Direct Local Video & YouTube Link Support**: Reads local MP4, MOV, MKV, WebM, and AVI files directly without slow multi-GB disk duplication, or downloads YouTube videos via `yt-dlp` with ID caching.
- **Quick WebM Clips Mode**: Multi-cut (`N` cuts per clip) extraction directly to `~/Desktop/data/clips/` as **9:16 4K (2160×3840) VP9 + Opus** WebM files with top-left logo and per-clip progress bars.
- **YouTube Shorts (9:16 & 16:9) & Instagram Reels**: Up to 20 Shorts/Videos (preserving 4K HDR10 PQ when present) and 20 Reels, with optional AI Metadata generation (title, structured description, tags, caption) and automatic speech-to-text burned subtitles (`Auto CC`) + live preview.
- **Top-Left Logo Overlay**: Reads `logo/` folder (with HDR10 BT.2020 ST 2084 PNG support and custom upload/delete).
- **Save Locally (No Upload)**: Stores rendered videos and matching `.txt` / `.srt` files under `~/Desktop/data/{shorts,reels}` without duplicating already-rendered files.
- **Native OAuth & Publishing**: Loopback desktop Google OAuth, automatic IST schedule slot calculation (`6 AM / 1 PM / 7 PM IST`), YouTube Resumable Upload, and Cloudinary + Instagram Graph API Reel publishing.

## Prerequisites

- **FFmpeg & FFprobe** (required):
  ```bash
  brew install ffmpeg
  ```
- **yt-dlp** (optional, required for downloading YouTube URLs):
  ```bash
  brew install yt-dlp
  ```
- **Node.js** 18+ (only needed to run from source or build `.app`/`.dmg`)

## Run from Source

```bash
npm install
npm start
```

## Verify & Test

```bash
npm run verify
```

## Build macOS App (`.app`, `.dmg`, `.zip`)

```bash
npm run pack:mac   # Builds dist/mac-arm64/Clipflow.app
npm run dist:mac   # Builds DMG installer in dist/ (and removes unpacked dist/mac-arm64/)
```
