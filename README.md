# Clipflow Studio

An Angular + FastAPI desktop-local workflow for turning authorized video sources into vertical videos. It follows the six supplied wireframes: choose a source, set the Short count and time ranges, enter per-Short metadata, then render and upload.

## What it does

- Accepts a local video file or a YouTube URL. YouTube downloads require an explicit rights confirmation and use yt-dlp without browser cookies.
- Uses FFprobe to inspect the source and FFmpeg to render individual 1080 × 1920 VP9/WebM YouTube Shorts and H.264/MP4 Instagram Reels.
- Choose the source video and Short count on the timing step. Set start/end times and preview each Short on the details step. Add or delete Shorts (up to 20) and independent Reel ranges (up to 20). Adding a Short evenly repartitions the source across Shorts; newly added Reel ranges default to the first 30 seconds and can be edited. Reels are optional.
- Lets you configure timing, title, description, tags, and optional scheduled publish time per clip. Shorts without a scheduled time upload with public visibility; scheduled Shorts upload as private until their publish time. Uploads use the gaming category and are not made for kids; English (India) metadata and the game title are applied automatically.
- Uploads through YouTube Data API v3 after Google OAuth consent.

YouTube Data API does not provide video file downloads. Only download or upload material you own or are authorized to use. The API has quota limits; uploads consume quota, so the number of daily uploads depends on the quota granted to your Google Cloud project.

## Requirements

- Node.js 22.12+ (or a supported Angular 21 Node release) and npm
- Python 3.10+
- FFmpeg and FFprobe on `PATH`
- A Google Cloud project with YouTube Data API v3 enabled and an OAuth client

## Configure YouTube OAuth

1. In Google Cloud Console, enable **YouTube Data API v3**.
2. Configure the OAuth consent screen and create an OAuth **Desktop app** client.
3. Keep the downloaded OAuth JSON in the project’s `key/` folder (or another private location).
4. Use `http://127.0.0.1:8000/api/youtube/oauth/callback` as the local OAuth callback URI.
5. In `backend/.env`, set `YOUTUBE_CLIENT_SECRETS_FILE` to the JSON file path, relative to `backend/` or absolute. The default without this setting is `backend/client_secrets.json`.

The app stores the granted token in `backend/data/youtube-token.json`, which is ignored by Git. Never publish either OAuth file.

## Prepare an Instagram Reel for manual upload

The app does not connect to Instagram or use Instagram credentials. Add one or more Reel time ranges in the details step; during the final step, the app renders each as a separate vertical MP4 into `backend/data/instagram-reels/` while it uploads the YouTube Shorts. Download each file from the final page or open that folder and upload the videos manually in Instagram.

## Run locally

### One-click launch on macOS

Double-click `Start Clipflow.command` in Finder. It starts the FastAPI backend and Angular frontend, then opens <http://localhost:4200> in your browser. On first run in a project folder, it creates `.venv` and installs the Python dependencies; it also runs `npm ci` if the frontend dependencies are missing. Internet access is needed for these first-run installs. Keep the Terminal window open while using the app; press Control-C in that window to stop the servers started by the launcher.

The launcher uses the project-local `.venv` and `frontend/node_modules`, so it works when the complete project folder is moved to another path. It checks for existing Clipflow servers and reuses them instead of starting duplicates.

### Manual setup

In one terminal:

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
uvicorn backend.app:app --reload --host 127.0.0.1 --port 8000
```

In another terminal:

```sh
cd frontend
npm install
npm start
```

Open <http://localhost:4200>. The Angular dev server proxies `/api` requests to `http://127.0.0.1:8000`.

## Notes

- Source and rendered media are stored under `backend/data/`; remove individual projects there when you no longer need them.
- Google OAuth must be configured before YouTube upload is enabled.
- Shorts without a scheduled publish time are uploaded as public. Scheduled Shorts are submitted as private with the selected publish time.
- Upload metadata automatically uses the Gaming category, English (India) title/description metadata language, not-made-for-kids audience, and Grand Theft Auto VI as an additional tag.
- YouTube Data API uploads cannot set the Studio spoken-video-language field (`defaultAudioLanguage`), recording location, or a dedicated game-title field. The API-supported `defaultLanguage` setting applies to title/description metadata; add Chennai as the recording location manually in YouTube Studio. Grand Theft Auto VI is included as a tag, not as the dedicated game-title field.
- If `logo.png` is present beside this README, it is overlaid at the same size and offset as in the original Python workflow.
- The app marks uploads as not made for kids, as requested.
- YouTube may process a newly uploaded vertical video before it appears as a Short.
- If an unexpected API error occurs, the app shows a reference ID. Check the backend terminal logs for the matching `request_id`; submitted media credentials are not included in the user-facing error response.
