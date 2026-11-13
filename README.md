# Clipflow Studio

An Angular + FastAPI desktop-local workflow for turning authorized video sources into vertical videos. It follows a streamlined workflow: choose a source, set and generate individual Shorts and Reels with per-card timing and metadata, then render and publish.

## What it does

- Accepts a local video file or a YouTube URL. YouTube downloads require an explicit rights confirmation and use yt-dlp without browser cookies.
- Uses FFprobe to inspect the source and FFmpeg to render individual 1080 × 1920 VP9/WebM YouTube Shorts and H.264/MP4 Instagram Reels.
- On the clips page, configure YouTube Shorts (top container) and Instagram Reels (bottom container). Each card features synchronized start/end sliders and seconds inputs, live preview, and a Generate button. Clicking Generate transitions the card to its details view (title, description, tags, publish time for Shorts; caption and share-to-feed for Reels) with an inline video preview. Add or delete Shorts (up to 20) and independent Reels (up to 20). Reels are optional.
- Lets you configure timing, title, description, tags, and optional scheduled publish time per clip. Shorts without a scheduled time upload with public visibility; scheduled Shorts upload as private until their publish time. Uploads use the gaming category and are not made for kids; English (India) metadata and the game title are applied automatically.
- Uploads YouTube Shorts through YouTube Data API v3 after Google OAuth consent and publishes Instagram Reels through the Instagram Graph API.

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
5. Put the Google OAuth client JSON under the `youtube_config` key in the private `key/key.json` file. Clipflow reads `youtube_config.installed` or `youtube_config.web`. The default path is `key/key.json`; set `YOUTUBE_CONFIG_FILE` in `backend/.env` to use another path. The earlier standalone OAuth JSON format remains supported through `YOUTUBE_CLIENT_SECRETS_FILE` when `key/key.json` is not present.

The app stores the granted token in `backend/data/youtube-token.json`, which is ignored by Git. Never publish either OAuth file.

## Configure Instagram Reel publishing

Reels use the official Instagram Graph API flow from `media/upload_reels.py`: Clipflow uploads each rendered MP4 to Cloudinary temporarily, creates a Reel container with its caption and `share_to_feed` setting, polls Instagram processing, and publishes the container. The local rendered MP4 remains in `backend/data/instagram-reels/`.

1. Configure a professional Instagram Business or Creator account linked to a Facebook Page, and create a Facebook user access token with `instagram_basic`, `instagram_content_publish`, `pages_show_list`, and `pages_read_engagement`.
2. The private `key/key.json` file can hold Instagram, Cloudinary, and YouTube settings together. Clipflow reads `instagram_config.account_id`, `instagram_config.access_token`, and `instagram_config.api_version`, along with `cloudinary_config.cloud_name`, `cloudinary_config.api_key`, and `cloudinary_config.api_secret`. Keep this file private; it is git-ignored. The older `key/instagram_api_token.json` path is still supported as a fallback if `key/key.json` is absent.

   Alternatively, configure Instagram credentials in `key/instagram_api_token.txt`:

   ```text
   Instagram account id: YOUR_INSTAGRAM_ACCOUNT_ID
   Generated token: YOUR_FACEBOOK_USER_ACCESS_TOKEN
   ```

   Or set `IG_ACCOUNT_ID` and `IG_ACCESS_TOKEN` in `backend/.env`. Instagram and Cloudinary values explicitly set in `backend/.env` take precedence over values in the JSON file.
3. If you use `key/instagram_api_token.txt`, configure `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in `backend/.env` (see `backend/.env.example`). These credentials are backend-only. The Cloudinary asset is public temporarily so Instagram can fetch the video; Clipflow attempts to delete it after publishing and reports if cleanup needs attention.
4. Restart Clipflow. The details page checks the account, permissions, and Cloudinary setup before enabling Reel publishing. Each Reel has its own caption and Yes/No “Share to feed” option. After publishing, Clipflow attempts to retrieve and display a safe Instagram permalink; if that lookup fails, the publish still succeeds and the UI tells you to check your profile.

Never put access tokens or Cloudinary secrets in frontend code or commit them. The reference uploader contains credential-like configuration; move the values into private configuration and rotate them if they were real credentials exposed in source control or shared copies. API publishing is subject to Meta account permissions, media requirements, and rate limits.

## Run locally

### Desktop App (Electron)

All desktop app code, build utilities, and icons are organized inside the `desktop/` folder. Clipflow runs as a native desktop application where the FastAPI backend runs silently in the background as a managed sidecar process:

1. **One-click native macOS app**:
   Double-click `Clipflow.app` in Finder, in the `desktop/` folder, or from your Desktop.
2. **One-click launch script**:
   Double-click `Start Clipflow Desktop.command` in Finder or inside `desktop/`.
3. **Terminal launch**:
   ```sh
   npm start --prefix desktop
   # or: cd desktop && npm start
   ```
4. **Development mode** (with Angular dev server hot-reload on port 4200):
   ```sh
   npm run --prefix desktop dev
   ```
5. **Rebuild the macOS App Bundle**:
   ```sh
   npm run --prefix desktop build:mac-app
   ```

**Desktop Folder Contents (`desktop/`)**:
- `main.js`: Electron main process with single-instance lock and native menus.
- `backend-manager.js`: Silent sidecar manager with auto-port discovery and health checks.
- `preload.js` & `splash-preload.js`: Secure context bridge scripts.
- `splash.html`: Branded startup splash loading screen.
- `Clipflow.icns`: High-resolution Apple icon bundle for Finder and Dock.
- `build-mac-app.py`: Script to build, sign, and register `Clipflow.app`.
- `Clipflow.app`: The double-clickable native macOS app.
- `Start Clipflow Desktop.command`: Shell launcher.

**Desktop Features & Architecture**:
- **Silent sidecar process**: The Python backend engine starts automatically in the background without opening separate terminal windows for the user.
- **Dynamic port conflict avoidance**: Checks port 8000; if occupied by another application, automatically finds and binds to the next available port (e.g. 8001).
- **Single-instance locking**: Prevents multiple overlapping instances; refocuses the existing window if launched again.
- **External OAuth delegation**: Opens Google YouTube OAuth in the system's default browser (Safari, Chrome, etc.) and seamlessly detects connection when returning to the app.
- **Zero orphan processes**: Gracefully handles `SIGTERM` and `SIGKILL` on window close or system shutdown to guarantee no lingering background processes.

### Web Version (Browser)

#### One-click launch on macOS

Double-click `Start Clipflow.command` in Finder. It starts the FastAPI backend and Angular frontend, then opens <http://localhost:4200> in your browser. On first run in a project folder, it creates `.venv` and installs the Python dependencies; it also runs `npm ci` if the frontend dependencies are missing. Keep the Terminal window open while using the app; press Control-C in that window to stop the servers started by the launcher.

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
