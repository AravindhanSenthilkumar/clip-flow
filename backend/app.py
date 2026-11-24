from __future__ import annotations

import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qs, urlparse

import cloudinary
import cloudinary.uploader
import requests
import yt_dlp
from dotenv import load_dotenv
from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import Flow
from google import genai
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload
from pydantic import BaseModel, Field
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import JSONResponse


ROOT = Path(__file__).resolve().parent
logger = logging.getLogger("clipflow.api")
load_dotenv(ROOT / ".env")
DATA_DIR = ROOT / "data"
SOURCE_DIR = DATA_DIR / "sources"
OUTPUT_DIR = DATA_DIR / "shorts"
INSTAGRAM_REEL_DIR = DATA_DIR / "instagram-reels"
AI_GRID_DIR = DATA_DIR / "ai_grids"
GEMINI_DEFAULT_API_KEY = "AQ.Ab8RN6K6WSOQcNxBaEogZvo5hUc7tDM7pHEKlep8ybdfjfV57g"


def _get_gemini_api_key() -> str:
    try:
        config_path = ROOT.parent / "key" / "key.json"
        if config_path.is_file():
            data = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                gemini_cfg = data.get("gemini_config") or data.get("gemini")
                if isinstance(gemini_cfg, dict) and gemini_cfg.get("api_key"):
                    return str(gemini_cfg["api_key"]).strip()
    except Exception as error:
        logger.warning("Could not read gemini_config from key/key.json: %s", error)

    env_key = os.getenv("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key

    return GEMINI_DEFAULT_API_KEY

instagram_config_setting = os.getenv("INSTAGRAM_CONFIG_FILE")
INSTAGRAM_CONFIG_FILE = (
    Path(instagram_config_setting).expanduser()
    if instagram_config_setting
    else ROOT.parent / "key" / "key.json"
)
if not INSTAGRAM_CONFIG_FILE.is_absolute():
    INSTAGRAM_CONFIG_FILE = (ROOT / INSTAGRAM_CONFIG_FILE).resolve()
LEGACY_INSTAGRAM_CONFIG_FILE = ROOT.parent / "key" / "instagram_api_token.json"
instagram_credentials_setting = os.getenv("INSTAGRAM_CREDENTIAL_FILE")
INSTAGRAM_CREDENTIAL_FILE = (
    Path(instagram_credentials_setting).expanduser()
    if instagram_credentials_setting
    else ROOT.parent / "key" / "instagram_api_token.txt"
)
if not INSTAGRAM_CREDENTIAL_FILE.is_absolute():
    INSTAGRAM_CREDENTIAL_FILE = (ROOT / INSTAGRAM_CREDENTIAL_FILE).resolve()
def _read_instagram_config_file() -> dict[str, dict[str, object]]:
    config_path = INSTAGRAM_CONFIG_FILE
    if not config_path.is_file() and not os.getenv("INSTAGRAM_CONFIG_FILE", "").strip():
        config_path = LEGACY_INSTAGRAM_CONFIG_FILE
    if not config_path.is_file():
        return {}
    try:
        if os.name == "posix":
            config_path.chmod(0o600)
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError("Could not read key/instagram_api_token.json.") from error
    if not isinstance(config, dict):
        raise RuntimeError("key/instagram_api_token.json must contain a JSON object.")
    sections = {}
    for section_name in ("instagram_config", "cloudinary_config"):
        section = config.get(section_name, {})
        if not isinstance(section, dict):
            raise RuntimeError(f"{section_name} in key/instagram_api_token.json must be an object.")
        sections[section_name] = section
    return sections


_INSTAGRAM_CONFIG = _read_instagram_config_file()
_INSTAGRAM_JSON_SETTINGS = _INSTAGRAM_CONFIG.get("instagram_config", {})
_CLOUDINARY_JSON_SETTINGS = _INSTAGRAM_CONFIG.get("cloudinary_config", {})
INSTAGRAM_GRAPH_API_VERSION = os.getenv(
    "INSTAGRAM_GRAPH_API_VERSION", ""
).strip() or str(_INSTAGRAM_JSON_SETTINGS.get("api_version") or "v27.0").strip()
if not re.fullmatch(r"v[0-9]+\.[0-9]+", INSTAGRAM_GRAPH_API_VERSION):
    raise RuntimeError("INSTAGRAM_GRAPH_API_VERSION must have the format vNN.N.")
INSTAGRAM_CLOUDINARY_NAME = os.getenv("CLOUDINARY_CLOUD_NAME", "").strip() or str(
    _CLOUDINARY_JSON_SETTINGS.get("cloud_name") or ""
).strip()
INSTAGRAM_CLOUDINARY_API_KEY = os.getenv("CLOUDINARY_API_KEY", "").strip() or str(
    _CLOUDINARY_JSON_SETTINGS.get("api_key") or ""
).strip()
INSTAGRAM_CLOUDINARY_API_SECRET = os.getenv("CLOUDINARY_API_SECRET", "").strip() or str(
    _CLOUDINARY_JSON_SETTINGS.get("api_secret") or ""
).strip()
secrets_setting = os.getenv("YOUTUBE_CLIENT_SECRETS_FILE")
SECRETS_FILE = Path(secrets_setting).expanduser() if secrets_setting else ROOT / "client_secrets.json"
if not SECRETS_FILE.is_absolute():
    SECRETS_FILE = (ROOT / SECRETS_FILE).resolve()
youtube_config_setting = os.getenv("YOUTUBE_CONFIG_FILE")
YOUTUBE_CONFIG_FILE = (
    Path(youtube_config_setting).expanduser()
    if youtube_config_setting
    else ROOT.parent / "key" / "key.json"
)
if not YOUTUBE_CONFIG_FILE.is_absolute():
    YOUTUBE_CONFIG_FILE = (ROOT / YOUTUBE_CONFIG_FILE).resolve()
TOKEN_FILE = DATA_DIR / "youtube-token.json"
OAUTH_REDIRECT_URI = os.getenv(
    "YOUTUBE_OAUTH_REDIRECT_URI", "http://127.0.0.1:8000/api/youtube/oauth/callback"
)
FRONTEND_URL = os.getenv("FRONTEND_URL", "http://127.0.0.1:4200")
try:
    MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", "0"))
except ValueError as error:
    raise RuntimeError("MAX_UPLOAD_BYTES must be a non-negative integer (0 for unlimited).") from error
if MAX_UPLOAD_BYTES < 0:
    raise RuntimeError("MAX_UPLOAD_BYTES must be a non-negative integer (0 for unlimited).")
MAX_SHORT_SECONDS = 180
MIN_INSTAGRAM_REEL_SECONDS = 3
MAX_INSTAGRAM_REEL_SECONDS = 900
MAX_INSTAGRAM_REEL_BYTES = 300 * 1024 * 1024
SCOPES = [
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
]
IST = ZoneInfo("Asia/Kolkata")
TARGET_SLOT_HOURS = [6, 13, 19]  # 6:00 AM, 1:00 PM, 7:00 PM IST
MIN_SCHEDULE_BUFFER_MINUTES = 15
YOUTUBE_UPLOAD_DEFAULTS = {
    "category_id": "20",
    "made_for_kids": False,
    "metadata_language": "en-IN",
    "game_title_tag": "Grand Theft Auto VI",
}
ALLOWED_VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"}
ALLOWED_YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
}

DATA_DIR.mkdir(parents=True, exist_ok=True)
SOURCE_DIR.mkdir(parents=True, exist_ok=True)
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
INSTAGRAM_REEL_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Clipflow Studio API", version="1.0.0")


@app.middleware("http")
async def add_request_id(request: Request, call_next):
    request_id = uuid.uuid4().hex
    request.state.request_id = request_id
    response = await call_next(request)
    response.headers["X-Request-ID"] = request_id
    if request.url.path == "/" or request.url.path.endswith(".html"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


@app.exception_handler(StarletteHTTPException)
async def handle_http_error(request: Request, error: StarletteHTTPException) -> JSONResponse:
    return JSONResponse(
        status_code=error.status_code,
        content={"detail": error.detail, "requestId": getattr(request.state, "request_id", None)},
        headers=error.headers,
    )


@app.exception_handler(RequestValidationError)
async def handle_validation_error(request: Request, error: RequestValidationError) -> JSONResponse:
    issues = [
        {
            "field": ".".join(str(part) for part in item["loc"] if part != "body") or "request",
            "message": item["msg"],
        }
        for item in error.errors()
    ]
    logger.info(
        "Rejected invalid API request (request_id=%s, issues=%s)",
        getattr(request.state, "request_id", "unavailable"),
        len(issues),
    )
    return JSONResponse(
        status_code=422,
        content={
            "detail": "Some submitted values are invalid.",
            "errors": issues,
            "requestId": getattr(request.state, "request_id", None),
        },
    )


@app.exception_handler(Exception)
async def handle_unexpected_error(request: Request, error: Exception) -> JSONResponse:
    request_id = getattr(request.state, "request_id", "unavailable")
    logger.exception("Unhandled API error (request_id=%s)", request_id)
    return JSONResponse(
        status_code=500,
        content={
            "detail": "An unexpected server error occurred. Try again, and contact support if it continues.",
            "requestId": request_id,
        },
        headers={"X-Request-ID": request_id},
    )


@dataclass(frozen=True)
class VideoSource:
    id: str
    path: Path
    name: str
    duration: float
    width: int
    height: int
    color_options: tuple[str, ...]


_sources: dict[str, VideoSource] = {}
_rendered: dict[str, Path] = {}
_oauth_flows: dict[str, Flow] = {}
_youtube_sources: dict[str, VideoSource] = {}
_progress: dict[str, dict[str, str | int]] = {}
_progress_lock = threading.Lock()
_task_cancellations: dict[str, threading.Event] = {}
_active_processes: dict[str, subprocess.Popen[str]] = {}


class TaskCancelled(Exception):
    pass


def _cancellation_event(progress_id: str) -> threading.Event:
    with _progress_lock:
        if progress_id not in _task_cancellations and len(_task_cancellations) >= 500:
            oldest_id = next(iter(_task_cancellations))
            if oldest_id not in _active_processes:
                _task_cancellations.pop(oldest_id)
        return _task_cancellations.setdefault(progress_id, threading.Event())


def _is_cancelled(progress_id: str) -> bool:
    return _cancellation_event(progress_id).is_set()


def _set_progress(progress_id: str, percent: int, stage: str, status: str = "running") -> None:
    with _progress_lock:
        if progress_id not in _progress and len(_progress) >= 500:
            _progress.pop(next(iter(_progress)))
        if _task_cancellations.setdefault(progress_id, threading.Event()).is_set():
            _progress[progress_id] = {"percent": 100, "stage": "Canceled", "status": "canceled"}
            return
        _progress[progress_id] = {
            "percent": max(0, min(100, percent)),
            "stage": stage,
            "status": status,
        }


def _cancel_task(progress_id: str) -> bool:
    with _progress_lock:
        event = _task_cancellations.setdefault(progress_id, threading.Event())
        event.set()
        process = _active_processes.get(progress_id)
        _progress[progress_id] = {"percent": 100, "stage": "Canceled", "status": "canceled"}
    if process and process.poll() is None:
        process.terminate()
    return True


def _run_ffmpeg(command: list[str], duration: float, progress_id: str, progress_span: int) -> None:
    if _is_cancelled(progress_id):
        raise TaskCancelled()
    command[-1:-1] = ["-progress", "pipe:1", "-stats_period", "0.5", "-nostats"]
    error_lines: deque[str] = deque(maxlen=40)
    timed_out = threading.Event()
    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    with _progress_lock:
        _active_processes[progress_id] = process
        cancelled_before_start = _task_cancellations.setdefault(progress_id, threading.Event()).is_set()
    if cancelled_before_start and process.poll() is None:
        process.terminate()

    def read_output() -> None:
        if process.stdout is None:
            return
        for line in process.stdout:
            line = line.strip()
            if line.startswith("out_time_us="):
                try:
                    seconds = int(line.partition("=")[2]) / 1_000_000
                except ValueError:
                    continue
                percent = min(round(min(seconds / duration, 1) * progress_span), progress_span - 1)
                _set_progress(progress_id, percent, "Rendering")
            elif line.startswith("progress=") and line.partition("=")[2] == "end":
                _set_progress(progress_id, progress_span - 1, "Rendering")
            elif line and not line.startswith(("frame=", "fps=", "stream_", "bitrate=", "total_size=", "out_time=", "dup_frames=", "drop_frames=")):
                error_lines.append(line)

    reader = threading.Thread(target=read_output, daemon=True)
    reader.start()
    deadline = time.monotonic() + 3600
    try:
        while process.poll() is None:
            if _is_cancelled(progress_id):
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                break
            if time.monotonic() >= deadline:
                timed_out.set()
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                break
            time.sleep(0.1)
    finally:
        reader.join(timeout=5)
        with _progress_lock:
            _active_processes.pop(progress_id, None)

    if _is_cancelled(progress_id):
        raise TaskCancelled()

    if timed_out.is_set():
        raise subprocess.TimeoutExpired(command, 3600)
    if process.returncode:
        raise subprocess.CalledProcessError(
            process.returncode,
            command,
            output="\n".join(error_lines),
        )


class YoutubeSourceRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2048)
    rights_confirmed: bool


class RenderRequest(BaseModel):
    sourceId: str
    progressId: str = Field(default_factory=lambda: uuid.uuid4().hex, pattern=r"^[a-f0-9]{32}$")
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    resizeMode: Literal["crop", "fit"] = "crop"
    outputType: Literal["youtube_short", "instagram_reel"] = "youtube_short"


class YoutubeUploadRequest(BaseModel):
    renderedId: str
    progressId: str = Field(default_factory=lambda: uuid.uuid4().hex, pattern=r"^[a-f0-9]{32}$")
    title: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=5000)
    tags: list[str] = Field(default_factory=list, max_length=100)
    publishAt: datetime | None = None


class InstagramUploadRequest(BaseModel):
    renderedId: str = Field(pattern=r"^[a-f0-9]{32}$")
    progressId: str = Field(default_factory=lambda: uuid.uuid4().hex, pattern=r"^[a-f0-9]{32}$")
    caption: str = Field(default="", max_length=2200)
    shareToFeed: bool = True


class CancelTasksRequest(BaseModel):
    progressIds: list[str] = Field(min_length=1, max_length=40)


class AiMetadataRequest(BaseModel):
    sourceId: str = Field(min_length=1)
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    clipType: Literal["short", "reel"] = "short"


class AiMetadataResponse(BaseModel):
    title: str = ""
    description: str = ""
    tags: str = ""
    caption: str = ""


def _parse_ai_metadata(text: str) -> dict[str, str]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        data = json.loads(cleaned)
        if isinstance(data, dict):
            return {
                "title": str(data.get("title", "")).strip(),
                "description": str(data.get("description", "")).strip(),
                "tags": str(data.get("tags", "")).strip(),
                "caption": str(data.get("caption", "")).strip(),
            }
    except Exception:
        pass

    result = {"title": "", "description": "", "tags": "", "caption": ""}
    pattern = r"(?:^|\n)\s*\*?\*?\s*(TITLE|DESCRIPTION|TAGS|CAPTION)\s*\*?\*?\s*:\s*\*?\*?\s*(.*?)(?=(?:\n\s*\*?\*?\s*(?:TITLE|DESCRIPTION|TAGS|CAPTION)\s*\*?\*?\s*:)|$)"
    matches = re.findall(pattern, text, flags=re.DOTALL | re.IGNORECASE)
    for key, val in matches:
        k = key.lower()
        if k in result:
            result[k] = val.strip().strip("*").strip()

    return result


def _ffmpeg_path(name: str) -> str:
    path = shutil.which(name)
    if not path:
        # Check standard macOS/Linux Homebrew, MacPorts, and system locations
        candidates = [
            Path("/opt/homebrew/bin") / name,
            Path("/usr/local/bin") / name,
            Path("/usr/bin") / name,
            ROOT.parent / "bin" / name,
        ]
        for candidate in candidates:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        raise HTTPException(status_code=503, detail=f"{name} is required. Install FFmpeg and try again.")
    return path


def _delete_partial_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        logger.exception("Could not remove incomplete media file: %s", path)


def _probe_video(path: Path) -> tuple[float, int, int, tuple[str, ...]]:
    command = [
        _ffmpeg_path("ffprobe"),
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height,color_range,color_space,color_transfer,color_primaries:format=duration",
        "-of", "json",
        str(path),
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=True, timeout=60)
        details = json.loads(result.stdout)
        streams = details.get("streams", [])
        duration_value = details.get("format", {}).get("duration")
        if not streams or duration_value is None:
            raise ValueError("No video stream or duration was found.")
        duration = float(duration_value)
        width = int(streams[0]["width"])
        height = int(streams[0]["height"])
        color_mapping = {
            "color_primaries": "-color_primaries",
            "color_transfer": "-color_trc",
            "color_space": "-colorspace",
            "color_range": "-color_range",
        }
        color_options = tuple(
            argument
            for key, option in color_mapping.items()
            if (value := streams[0].get(key)) and value != "unknown"
            for argument in (option, value)
        )
        if duration <= 0 or width <= 0 or height <= 0:
            raise ValueError("The video has invalid dimensions or duration.")
        return duration, width, height, color_options
    except subprocess.TimeoutExpired as error:
        logger.warning("Video probe timed out: %s", path)
        raise HTTPException(status_code=422, detail="Could not inspect the video before the probe timed out.") from error
    except subprocess.CalledProcessError as error:
        logger.warning("Video probe failed for %s: %s", path, (error.stderr or "").strip()[-1000:])
        raise HTTPException(status_code=422, detail="Could not read this video. Check that it is a valid, supported video file.") from error
    except (OSError, ValueError, TypeError, KeyError, IndexError, json.JSONDecodeError) as error:
        logger.exception("Could not inspect video: %s", path)
        raise HTTPException(status_code=422, detail="Could not read this video. Check that it is a valid, supported video file.") from error


def _source_response(source: VideoSource) -> dict[str, object]:
    return {
        "id": source.id,
        "name": source.name,
        "duration": source.duration,
        "width": source.width,
        "height": source.height,
        "previewUrl": f"/api/sources/{source.id}/file",
    }


def _register_source(path: Path, name: str) -> VideoSource:
    duration, width, height, color_options = _probe_video(path)
    source = VideoSource(
        id=uuid.uuid4().hex,
        path=path,
        name=name,
        duration=duration,
        width=width,
        height=height,
        color_options=color_options,
    )
    _sources[source.id] = source
    return source


def _youtube_video_id(url: str) -> str | None:
    parsed = urlparse(url)
    if parsed.hostname in {"youtu.be", "www.youtu.be"}:
        candidate = parsed.path.strip("/").split("/", 1)[0]
    else:
        query_id = parse_qs(parsed.query).get("v", [None])[0]
        path_parts = [part for part in parsed.path.split("/") if part]
        if query_id:
            candidate = query_id
        elif len(path_parts) >= 2 and path_parts[0] in {"shorts", "embed", "live", "v"}:
            candidate = path_parts[1]
        else:
            return None
    return candidate if re.fullmatch(r"[A-Za-z0-9_-]{11}", candidate or "") else None


def _youtube_cache_metadata_path(video_id: str) -> Path:
    return SOURCE_DIR / f"youtube-{video_id}.json"


def _cached_youtube_source(video_id: str) -> VideoSource | None:
    cached = _youtube_sources.get(video_id)
    if cached and cached.path.is_file():
        return cached
    metadata_path = _youtube_cache_metadata_path(video_id)
    if not metadata_path.is_file():
        return None
    try:
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        if not isinstance(metadata, dict):
            raise ValueError("Invalid cached YouTube source metadata.")
        filename = metadata.get("filename")
        name = metadata.get("name")
        if (
            metadata.get("videoId") != video_id
            or not isinstance(filename, str)
            or Path(filename).name != filename
            or Path(filename).suffix.lower() not in ALLOWED_VIDEO_EXTENSIONS
            or not isinstance(name, str)
            or not name
        ):
            raise ValueError("Invalid cached YouTube source metadata.")
        source_path = SOURCE_DIR / filename
        if not source_path.is_file() or source_path.resolve().parent != SOURCE_DIR.resolve():
            return None
        source = _register_source(source_path, name)
        _youtube_sources[video_id] = source
        return source
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        logger.warning("Cached YouTube source metadata is invalid for video %s.", video_id)
        return None


def _save_youtube_source(video_id: str, source: VideoSource) -> None:
    metadata_path = _youtube_cache_metadata_path(video_id)
    temporary_path = metadata_path.with_name(f"{metadata_path.stem}-{uuid.uuid4().hex}.tmp")
    try:
        temporary_path.write_text(
            json.dumps({
                "videoId": video_id,
                "filename": source.path.name,
                "name": source.name,
            }),
            encoding="utf-8",
        )
        temporary_path.replace(metadata_path)
    finally:
        _delete_partial_file(temporary_path)
    _youtube_sources[video_id] = source


def _google_credentials() -> Credentials | None:
    if not TOKEN_FILE.is_file():
        return None
    try:
        credentials = Credentials.from_authorized_user_file(str(TOKEN_FILE))
    except (ValueError, OSError) as error:
        logger.exception("Saved YouTube authorization could not be loaded.")
        raise HTTPException(status_code=401, detail="Saved YouTube authorization is invalid. Reconnect your YouTube account.") from error
    if credentials.expired and credentials.refresh_token:
        try:
            credentials.refresh(GoogleAuthRequest())
        except Exception as error:
            logger.exception("Saved YouTube authorization could not be refreshed.")
            raise HTTPException(
                status_code=401,
                detail="YouTube authorization expired or could not be refreshed. Reconnect your account.",
            ) from error
        try:
            TOKEN_FILE.write_text(credentials.to_json(), encoding="utf-8")
        except OSError as error:
            logger.exception("Refreshed YouTube authorization could not be saved.")
            raise HTTPException(
                status_code=500,
                detail="YouTube authorization was refreshed but could not be saved. Check disk permissions.",
            ) from error
    return credentials if credentials.valid else None


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/sources/local")
async def upload_local_source(file: UploadFile = File(...)) -> dict[str, object]:
    filename = Path(file.filename or "video").name
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_VIDEO_EXTENSIONS:
        raise HTTPException(status_code=415, detail="Choose a supported video file (MP4, MOV, MKV, WebM or AVI).")

    source_path = SOURCE_DIR / f"{uuid.uuid4().hex}{suffix}"
    total = 0
    try:
        with source_path.open("wb") as target:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if MAX_UPLOAD_BYTES > 0 and total > MAX_UPLOAD_BYTES:
                    limit_gb = MAX_UPLOAD_BYTES / (1024 ** 3)
                    raise HTTPException(
                        status_code=413,
                        detail=f"The video exceeds the {limit_gb:g} GB upload limit.",
                    )
                target.write(chunk)
    except HTTPException:
        _delete_partial_file(source_path)
        raise
    except OSError as error:
        _delete_partial_file(source_path)
        logger.exception("Could not save uploaded video.")
        raise HTTPException(status_code=500, detail="Could not save the selected video. Check available disk space and try again.") from error
    finally:
        await file.close()

    if total == 0:
        _delete_partial_file(source_path)
        raise HTTPException(status_code=400, detail="The selected video file is empty.")
    try:
        source = _register_source(source_path, filename)
    except HTTPException:
        _delete_partial_file(source_path)
        raise
    except OSError as error:
        _delete_partial_file(source_path)
        logger.exception("Could not inspect uploaded video.")
        raise HTTPException(status_code=500, detail="Could not process the selected video. Try another file.") from error
    return _source_response(source)


def _validate_youtube_url(url: str) -> None:
    try:
        parsed = urlparse(url)
        port = parsed.port
    except ValueError as error:
        raise HTTPException(status_code=400, detail="Enter a valid HTTPS URL from youtube.com or youtu.be.") from error
    if (
        parsed.scheme != "https"
        or parsed.hostname not in ALLOWED_YOUTUBE_HOSTS
        or parsed.username
        or parsed.password
        or port not in (None, 443)
    ):
        raise HTTPException(status_code=400, detail="Enter a valid HTTPS URL from youtube.com or youtu.be.")


@app.post("/api/sources/youtube")
def download_youtube_source(request: YoutubeSourceRequest) -> dict[str, object]:
    if not request.rights_confirmed:
        raise HTTPException(status_code=400, detail="Confirm that you own or are authorized to reuse this video.")
    _validate_youtube_url(request.url)
    video_id = _youtube_video_id(request.url)
    if video_id:
        cached_source = _cached_youtube_source(video_id)
        if cached_source:
            logger.info("Reusing cached YouTube source for video %s.", video_id)
            return _source_response(cached_source)

    download_id = uuid.uuid4().hex
    download_dir = SOURCE_DIR / download_id

    options = {
        "format": "bestvideo*+bestaudio/best",
        "outtmpl": str(download_dir / "source.%(ext)s"),
        "merge_output_format": "mkv",
        "noplaylist": True,
        "retries": 3,
        "fragment_retries": 3,
        "quiet": True,
        "no_warnings": True,
    }
    try:
        download_dir.mkdir()
        with yt_dlp.YoutubeDL(options) as downloader:
            downloader.download([request.url])
        candidates = [
            item for item in download_dir.glob("source.*")
            if item.is_file() and item.suffix.lower() in ALLOWED_VIDEO_EXTENSIONS
        ]
        if not candidates:
            raise HTTPException(status_code=422, detail="The video download did not produce a supported media file.")
        downloaded = max(candidates, key=lambda item: item.stat().st_size)
        final_path = SOURCE_DIR / f"{download_id}{downloaded.suffix.lower()}"
        downloaded.replace(final_path)
        shutil.rmtree(download_dir, ignore_errors=True)
        try:
            source = _register_source(final_path, f"YouTube video {download_id[:8]}")
        except Exception:
            _delete_partial_file(final_path)
            raise
        if video_id:
            try:
                _save_youtube_source(video_id, source)
            except OSError as error:
                _sources.pop(source.id, None)
                _delete_partial_file(final_path)
                logger.exception("Could not save YouTube source cache metadata for video %s.", video_id)
                raise HTTPException(
                    status_code=500,
                    detail="The video was downloaded but could not be cached for reuse. Check disk permissions and try again.",
                ) from error
        return _source_response(source)
    except yt_dlp.utils.DownloadError as error:
        shutil.rmtree(download_dir, ignore_errors=True)
        logger.warning("YouTube source download failed: %s", str(error)[:1000])
        raise HTTPException(
            status_code=422,
            detail="Could not download that video. Check that the link is public and valid, then try again.",
        ) from error
    except HTTPException:
        shutil.rmtree(download_dir, ignore_errors=True)
        raise
    except OSError as error:
        shutil.rmtree(download_dir, ignore_errors=True)
        logger.exception("Could not store downloaded YouTube source.")
        raise HTTPException(status_code=500, detail="Could not save the downloaded video. Check available disk space and try again.") from error
    except Exception as error:
        shutil.rmtree(download_dir, ignore_errors=True)
        logger.exception("Unexpected YouTube source download failure.")
        raise HTTPException(status_code=502, detail="The video download failed unexpectedly. Please try again.") from error


@app.get("/api/sources/{source_id}/file")
def get_source_file(source_id: str) -> FileResponse:
    source = _sources.get(source_id)
    if not source or not source.path.is_file():
        raise HTTPException(status_code=404, detail="This source is no longer available. Load the video again.")
    media_type = mimetypes.guess_type(source.path.name)[0] or "application/octet-stream"
    return FileResponse(source.path, filename=source.name, media_type=media_type)


@app.post("/api/ai/metadata", response_model=AiMetadataResponse)
def generate_ai_metadata(request: AiMetadataRequest) -> AiMetadataResponse:
    source = _sources.get(request.sourceId)
    if not source or not source.path.is_file():
        raise HTTPException(status_code=404, detail="This source is no longer available. Load the video again.")

    start = max(0.0, float(request.start))
    end = min(source.duration, float(request.end))
    clip_duration = end - start
    if clip_duration <= 0:
        raise HTTPException(status_code=422, detail="Invalid clip range: end time must be greater than start time.")

    AI_GRID_DIR.mkdir(parents=True, exist_ok=True)
    temp_grid_name = f"grid_{uuid.uuid4().hex}.jpg"
    grid_path = AI_GRID_DIR / temp_grid_name

    max_grid_frames = 12 * 10
    frame_rate = min(2.0, max(0.01, (max_grid_frames - 1) / max(0.5, clip_duration)))
    ffmpeg_cmd = [
        _ffmpeg_path("ffmpeg"),
        "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{start:.3f}",
        "-to", f"{end:.3f}",
        "-i", str(source.path),
        "-vf", f"fps={frame_rate:.8f},scale=512:288,tile=12x10",
        "-frames:v", "1",
        "-q:v", "2",
        str(grid_path),
    ]

    try:
        subprocess.run(ffmpeg_cmd, check=True, capture_output=True, text=True, timeout=60)
    except subprocess.CalledProcessError as err:
        logger.error("FFmpeg storyboard grid error: %s", err.stderr)
        raise HTTPException(status_code=500, detail="Could not extract video storyboard frame.")
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Timed out while generating video storyboard.")

    if not grid_path.is_file() or grid_path.stat().st_size == 0:
        raise HTTPException(status_code=500, detail="Generated storyboard frame was empty.")

    api_key = _get_gemini_api_key()
    try:
        client = genai.Client(api_key=api_key)
    except Exception as err:
        _delete_partial_file(grid_path)
        logger.error("Failed to initialize Gemini client: %s", err)
        raise HTTPException(status_code=500, detail=f"Could not initialize AI client: {err}")

    prompt = f"""You are the world's foremost Grand Theft Auto VI (GTA 6 / Grand Theft Auto 6) gameplay expert, master gaming strategist, and viral short-form copywriter. You are analyzing actual GTA 6 GAMEPLAY video footage captured from the game.

The attached image is a storyboard grid showing consecutive frames from the gameplay clip. The clip is {clip_duration:.1f} seconds long.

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
CAPTION: <well-structured 150-180 word caption in multiple paragraphs/points describing the gameplay with emojis and final GTA 6 SEO hashtags>
"""

    uploaded_file = None
    try:
        uploaded_file = client.files.upload(file=str(grid_path))
        response = client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=[uploaded_file, prompt],
        )
        raw_text = (response.text or "").strip()
    except Exception as err:
        logger.error("Gemini API call failed: %s", err)
        raise HTTPException(status_code=502, detail=f"AI metadata generation failed: {err}")
    finally:
        if uploaded_file is not None:
            try:
                client.files.delete(name=uploaded_file.name)
            except Exception as cleanup_err:
                logger.warning("Failed to delete Gemini temporary file: %s", cleanup_err)
        _delete_partial_file(grid_path)

    parsed = _parse_ai_metadata(raw_text)
    title = parsed["title"] or f"GTA 6 Short {start:.0f}s-{end:.0f}s"
    if re.search(r"#shorts?\b", title, flags=re.IGNORECASE):
        title = re.sub(r"#shorts?\b", "#gta6", title, flags=re.IGNORECASE)
    elif "#gta6" not in title.lower() and request.clipType == "short":
        title = f"{title} #gta6".strip()
    title = re.sub(r"\s+", " ", title).strip()
    desc = parsed["description"]
    raw_tag_list = [t.strip().lstrip("#") for t in (parsed["tags"] or "").split(",") if t.strip()]
    if not raw_tag_list:
        raw_tag_list = [
            "GTA 6", "Grand Theft Auto 6", "GTA VI", "GTA 6 Gameplay", "Vice City",
            "Leonida", "Lucia", "Jason", "Rockstar Games", "GTA 6 Shorts",
            "Next Gen Gaming", "Open World", "Gaming"
        ]
    deduped_tags = list(dict.fromkeys(raw_tag_list))
    filtered_tags: list[str] = []
    current_len = 0
    for t in deduped_tags[:20]:
        if current_len + len(t) + 2 > 400:
            break
        filtered_tags.append(t)
        current_len += len(t) + 2
    tags = ", ".join(filtered_tags)

    caption = parsed["caption"]
    if request.clipType == "reel" and not caption:
        caption = title

    return AiMetadataResponse(
        title=title[:100],
        description=desc[:5000],
        tags=tags,
        caption=caption[:2200],
    )


@app.post("/api/shorts/render")
def render_short(request: RenderRequest) -> dict[str, str]:
    source = _sources.get(request.sourceId)
    if not source or not source.path.is_file():
        raise HTTPException(status_code=404, detail="This source is no longer available. Load the video again.")
    if request.end > source.duration:
        raise HTTPException(status_code=422, detail="The end time is past the end of the source video.")
    clip_duration = request.end - request.start
    is_instagram_reel = request.outputType == "instagram_reel"
    max_duration = MAX_INSTAGRAM_REEL_SECONDS if is_instagram_reel else MAX_SHORT_SECONDS
    min_duration = MIN_INSTAGRAM_REEL_SECONDS if is_instagram_reel else 0
    if clip_duration < min_duration or clip_duration <= 0 or clip_duration > max_duration:
        detail = (
            "Choose a Reel range from 3 seconds to 15 minutes."
            if is_instagram_reel
            else "Choose a valid clip range of up to 3 minutes."
        )
        raise HTTPException(status_code=422, detail=detail)

    _set_progress(request.progressId, 0, "Rendering")
    rendered_id = uuid.uuid4().hex
    output_dir = INSTAGRAM_REEL_DIR if is_instagram_reel else OUTPUT_DIR
    output_path = output_dir / f"{rendered_id}{'.mp4' if is_instagram_reel else '.webm'}"
    scale_filter = (
        "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,"
        "crop=1080:1920,setsar=1"
        if request.resizeMode == "crop"
        else "scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos,"
        "pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"
    )
    command = [
        _ffmpeg_path("ffmpeg"),
        "-hide_banner", "-loglevel", "error", "-y",
        "-ss", str(request.start),
        "-i", str(source.path),
    ]
    logo_path = ROOT.parent / "logo.png"
    if logo_path.is_file():
        command.extend([
            "-i", str(logo_path),
            "-filter_complex",
            f"[0:v]{scale_filter}[bg];"
            "[1:v]format=rgba,scale=150:-1[logo];"
            "[bg][logo]overlay=40:40:format=auto[outv]",
            "-map", "[outv]",
        ])
    else:
        command.extend(["-vf", scale_filter, "-map", "0:v:0"])
    if is_instagram_reel:
        command.extend([
            "-map", "0:a:0?",
            "-c:v", "libx264",
            "-preset", "medium",
            "-crf", "21",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", "128k",
            *source.color_options,
            "-r", "30", "-g", "60", "-sc_threshold", "0", "-flags", "+cgop",
            "-maxrate", "24M", "-bufsize", "48M", "-ar", "48000", "-ac", "2",
            "-movflags", "+faststart",
        ])
    else:
        command.extend([
            "-map", "0:a:0?",
            "-c:v", "libvpx-vp9",
            "-crf", "15",
            "-b:v", "0",
            "-deadline", "good",
            "-cpu-used", "2",
            "-row-mt", "1",
            "-pix_fmt", "yuv420p",
            "-c:a", "libopus",
            "-b:a", "192k",
            *source.color_options,
        ])
    command.extend(["-t", str(clip_duration)])
    command.append(str(output_path))
    try:
        _run_ffmpeg(
            command,
            clip_duration,
            request.progressId,
            100 if is_instagram_reel else 50,
        )
    except TaskCancelled as error:
        _delete_partial_file(output_path)
        _set_progress(request.progressId, 100, "Canceled", "canceled")
        raise HTTPException(status_code=409, detail="This render was canceled.") from error
    except subprocess.CalledProcessError as error:
        _delete_partial_file(output_path)
        _set_progress(request.progressId, 100, "Rendering failed", "failed")
        logger.warning("FFmpeg could not render Short %s: %s", rendered_id, (error.output or "").strip()[-1000:])
        raise HTTPException(
            status_code=422,
            detail="Could not render this clip. Check that the source video is valid and try a different time range.",
        ) from error
    except subprocess.TimeoutExpired as error:
        _delete_partial_file(output_path)
        _set_progress(request.progressId, 100, "Rendering timed out", "failed")
        raise HTTPException(status_code=504, detail="Rendering took too long and was stopped.") from error
    except OSError as error:
        _delete_partial_file(output_path)
        _set_progress(request.progressId, 100, "Rendering failed", "failed")
        logger.exception("Could not start FFmpeg for Short %s.", rendered_id)
        raise HTTPException(status_code=503, detail="Could not start the video renderer. Check that FFmpeg is installed and try again.") from error

    if is_instagram_reel:
        try:
            output_is_empty = not output_path.is_file() or output_path.stat().st_size == 0
        except OSError as error:
            _delete_partial_file(output_path)
            logger.exception("Could not verify the rendered Instagram Reel %s.", rendered_id)
            raise HTTPException(status_code=500, detail="Could not verify the rendered Reel file.") from error
        if output_is_empty:
            _delete_partial_file(output_path)
            raise HTTPException(status_code=422, detail="The rendered Reel is empty. Choose another source range.")

    _rendered[rendered_id] = output_path
    if is_instagram_reel:
        _set_progress(request.progressId, 100, "Ready", "completed")
        return {
            "id": rendered_id,
            "fileName": f"instagram_reel_{rendered_id}.mp4",
            "folder": str(INSTAGRAM_REEL_DIR),
            "downloadUrl": f"/api/exports/instagram-reels/{rendered_id}",
        }
    _set_progress(request.progressId, 50, "Rendered")
    return {"id": rendered_id}


@app.get("/api/progress/{progress_id}")
def get_progress(progress_id: str) -> dict[str, str | int]:
    if not re.fullmatch(r"[a-f0-9]{32}", progress_id):
        raise HTTPException(status_code=404, detail="Progress information was not found.")
    with _progress_lock:
        progress = _progress.get(progress_id)
    if progress is None:
        raise HTTPException(status_code=404, detail="Progress information was not found.")
    return progress


@app.post("/api/tasks/cancel")
def cancel_tasks(request: CancelTasksRequest) -> dict[str, int]:
    if any(not re.fullmatch(r"[a-f0-9]{32}", progress_id) for progress_id in request.progressIds):
        raise HTTPException(status_code=422, detail="One or more task IDs are invalid.")
    cancelled = sum(_cancel_task(progress_id) for progress_id in set(request.progressIds))
    return {"cancelled": cancelled}


@app.get("/api/exports/instagram-reels/{rendered_id}")
def download_instagram_reel(rendered_id: str) -> FileResponse:
    if not re.fullmatch(r"[a-f0-9]{32}", rendered_id):
        raise HTTPException(status_code=404, detail="The prepared Reel was not found.")
    reel_path = INSTAGRAM_REEL_DIR / f"{rendered_id}.mp4"
    if not reel_path.is_file():
        raise HTTPException(status_code=404, detail="The prepared Reel was not found. Render it again.")
    return FileResponse(
        reel_path,
        media_type="video/mp4",
        filename=f"instagram_reel_{rendered_id}.mp4",
    )


def _read_instagram_credentials() -> tuple[str, str] | None:
    env_account_id = os.getenv("IG_ACCOUNT_ID", "").strip()
    env_access_token = os.getenv("IG_ACCESS_TOKEN", "").strip()
    if env_account_id or env_access_token:
        if not env_account_id or not env_access_token:
            raise HTTPException(
                status_code=503,
                detail="Set both IG_ACCOUNT_ID and IG_ACCESS_TOKEN, or configure the Instagram credential file.",
            )
        account_id = env_account_id
        access_token = env_access_token
    elif _INSTAGRAM_JSON_SETTINGS.get("account_id") or _INSTAGRAM_JSON_SETTINGS.get("access_token"):
        account_id = str(_INSTAGRAM_JSON_SETTINGS.get("account_id") or "").strip()
        access_token = str(_INSTAGRAM_JSON_SETTINGS.get("access_token") or "").strip()
        if not account_id or not access_token:
            raise HTTPException(
                status_code=503,
                detail="Provide both account_id and access_token in key/instagram_api_token.json.",
            )
    else:
        if not INSTAGRAM_CREDENTIAL_FILE.is_file():
            return None
        try:
            if os.name == "posix":
                INSTAGRAM_CREDENTIAL_FILE.chmod(0o600)
            content = INSTAGRAM_CREDENTIAL_FILE.read_text(encoding="utf-8")
        except OSError as error:
            logger.exception("Could not read the Instagram credential file.")
            raise HTTPException(status_code=500, detail="Could not read Instagram credentials.") from error
        values: dict[str, str] = {}
        for line in content.splitlines():
            label, separator, value = line.partition(":")
            if separator:
                normalized_label = label.strip().lower()
                if normalized_label in {"instagram account id", "account id"}:
                    values["account_id"] = value.strip()
                elif normalized_label in {"generated token", "access token"}:
                    values["access_token"] = value.strip()
        account_id = values.get("account_id", "")
        access_token = values.get("access_token", "")
    if not re.fullmatch(r"[0-9]{1,32}", account_id) or len(access_token) < 20:
        raise HTTPException(
            status_code=503,
            detail="Instagram credentials are invalid. Provide a numeric account ID and a valid access token.",
        )
    return account_id, access_token


def _instagram_api_error(status_code: int, payload: dict[str, object], access_token: str) -> HTTPException:
    raw_error = payload.get("error")
    error = raw_error if isinstance(raw_error, dict) else {}
    code = error.get("code")
    message = error.get("message")
    safe_message = message.strip() if isinstance(message, str) else "Meta returned an error without a message."
    safe_message = safe_message.replace(access_token, "[redacted]")[:500]
    logger.warning(
        "Instagram Graph API request failed (http_status=%s, code=%s, message=%s).",
        status_code,
        code,
        safe_message,
    )
    if status_code == 429 or (isinstance(code, int) and code in {4, 17, 32, 613}):
        return HTTPException(status_code=429, detail="Instagram is rate-limiting requests. Wait and retry.")
    if status_code in {401, 403}:
        return HTTPException(
            status_code=status_code,
            detail="Instagram rejected the access token or permissions. Reconnect with the required publishing permissions.",
        )
    if status_code == 400:
        return HTTPException(
            status_code=422,
            detail=f"Instagram rejected this Reel request. Check the Reel format and account settings. {safe_message}",
        )
    return HTTPException(status_code=502, detail="Instagram Graph API request failed. Check the backend logs and retry.")


def _instagram_graph_request(
    method: Literal["GET", "POST"],
    path: str,
    access_token: str,
    params: dict[str, str] | None = None,
) -> dict[str, object]:
    url = f"https://graph.facebook.com/{INSTAGRAM_GRAPH_API_VERSION}/{path}"
    request_params = dict(params or {})
    request_data: dict[str, str] = {}
    if method == "GET":
        request_params["access_token"] = access_token
    else:
        request_data = {**request_params, "access_token": access_token}
        request_params = {}
    try:
        response = requests.request(
            method,
            url,
            params=request_params or None,
            data=request_data or None,
            timeout=(10, 30),
        )
    except requests.RequestException as error:
        logger.warning("Instagram Graph API request could not reach Meta (%s %s).", method, path)
        raise HTTPException(
            status_code=502,
            detail="Could not reach Instagram. Check the connection and retry.",
        ) from error
    try:
        payload = response.json()
    except ValueError as error:
        logger.error("Instagram returned a non-JSON response (http_status=%s).", response.status_code)
        raise HTTPException(status_code=502, detail="Instagram returned an invalid response.") from error
    if not isinstance(payload, dict):
        raise HTTPException(status_code=502, detail="Instagram returned an invalid response.")
    if response.status_code >= 400 or "error" in payload:
        raise _instagram_api_error(response.status_code, payload, access_token)
    return payload


def _instagram_profile(account_id: str, access_token: str) -> dict[str, object]:
    profile = _instagram_graph_request(
        "GET",
        account_id,
        access_token,
        {"fields": "id,username"},
    )
    if profile.get("id") != account_id:
        raise HTTPException(status_code=502, detail="Instagram returned a different account than configured.")
    return profile


def _cloudinary_is_configured() -> bool:
    return bool(
        INSTAGRAM_CLOUDINARY_NAME
        and INSTAGRAM_CLOUDINARY_API_KEY
        and INSTAGRAM_CLOUDINARY_API_SECRET
    )


def _configure_cloudinary() -> None:
    if not _cloudinary_is_configured():
        raise HTTPException(
            status_code=503,
            detail="Cloudinary is not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in backend/.env.",
        )
    cloudinary.config(
        cloud_name=INSTAGRAM_CLOUDINARY_NAME,
        api_key=INSTAGRAM_CLOUDINARY_API_KEY,
        api_secret=INSTAGRAM_CLOUDINARY_API_SECRET,
        secure=True,
    )


def _upload_reel_to_cloudinary(video_path: Path, rendered_id: str, progress_id: str) -> tuple[str, str]:
    _configure_cloudinary()
    public_id = f"clipflow/instagram/{rendered_id}-{uuid.uuid4().hex}"
    _set_progress(progress_id, 10, "Uploading Reel to temporary hosting")
    try:
        result = cloudinary.uploader.upload_large(
            str(video_path),
            resource_type="video",
            public_id=public_id,
            overwrite=False,
            unique_filename=False,
            use_filename=False,
            chunk_size=6 * 1024 * 1024,
        )
    except Exception as error:
        logger.error("Cloudinary Reel upload failed (%s).", type(error).__name__)
        _delete_cloudinary_reel(public_id)
        raise HTTPException(
            status_code=502,
            detail="Could not upload the Reel to temporary hosting. Check Cloudinary settings and retry.",
        ) from error
    secure_url = result.get("secure_url") if isinstance(result, dict) else None
    parsed_url = urlparse(secure_url) if isinstance(secure_url, str) else None
    expected_prefix = f"/{INSTAGRAM_CLOUDINARY_NAME}/video/upload/"
    if (
        not isinstance(result, dict)
        or result.get("public_id") != public_id
        or not parsed_url
        or parsed_url.scheme != "https"
        or parsed_url.hostname != "res.cloudinary.com"
        or not parsed_url.path.startswith(expected_prefix)
        or not parsed_url.path.endswith(".mp4")
        or parsed_url.username is not None
        or parsed_url.password is not None
    ):
        logger.error("Cloudinary returned an invalid temporary Reel asset.")
        _delete_cloudinary_reel(public_id)
        raise HTTPException(status_code=502, detail="Cloudinary returned an invalid video URL.")
    return public_id, secure_url


def _delete_cloudinary_reel(public_id: str) -> bool:
    try:
        _configure_cloudinary()
        result = cloudinary.uploader.destroy(public_id, resource_type="video", invalidate=True)
    except Exception as error:
        logger.error("Cloudinary Reel cleanup failed (%s).", type(error).__name__)
        return False
    if not isinstance(result, dict) or result.get("result") not in {"ok", "not found"}:
        logger.error("Cloudinary did not confirm deletion of a temporary Instagram Reel.")
        return False
    return True


@app.get("/api/instagram/status")
def instagram_status() -> dict[str, bool | str]:
    account_connected = False
    try:
        credentials = _read_instagram_credentials()
        if credentials is None:
            return {
                "configured": False,
                "accountConnected": False,
                "connected": False,
                "hostingConfigured": _cloudinary_is_configured(),
                "error": "Add instagram_config.account_id and instagram_config.access_token to key/key.json, or configure IG_ACCOUNT_ID and IG_ACCESS_TOKEN in backend/.env.",
            }
        account_id, access_token = credentials
        profile = _instagram_profile(account_id, access_token)
        account_connected = True
        hosting_configured = _cloudinary_is_configured()
        status: dict[str, bool | str] = {
            "configured": True,
            "accountConnected": True,
            "connected": hosting_configured,
            "hostingConfigured": hosting_configured,
        }
        if not hosting_configured:
            status["error"] = "Configure Cloudinary in backend/.env to temporarily host Instagram Reels."
        username = profile.get("username")
        if isinstance(username, str) and username:
            status["username"] = username
        return status
    except HTTPException as error:
        return {
            "configured": INSTAGRAM_CREDENTIAL_FILE.is_file()
            or bool(
                _INSTAGRAM_JSON_SETTINGS.get("account_id")
                or _INSTAGRAM_JSON_SETTINGS.get("access_token")
            )
            or bool(os.getenv("IG_ACCOUNT_ID", "").strip() or os.getenv("IG_ACCESS_TOKEN", "").strip()),
            "accountConnected": account_connected,
            "connected": False,
            "hostingConfigured": _cloudinary_is_configured(),
            "error": str(error.detail),
        }


@app.post("/api/instagram/upload")
def upload_instagram_reel(request: InstagramUploadRequest) -> dict[str, str | bool | None]:
    if _is_cancelled(request.progressId):
        raise HTTPException(status_code=409, detail="This Instagram upload was canceled.")
    cloudinary_public_id: str | None = None
    try:
        _configure_cloudinary()
        rendered_path = _rendered.get(request.renderedId)
        if (
            rendered_path is None
            or rendered_path.name != f"{request.renderedId}.mp4"
            or not rendered_path.is_file()
        ):
            raise HTTPException(status_code=404, detail="The rendered Reel was not found. Render it again.")
        try:
            resolved_path = rendered_path.resolve(strict=True)
            reel_dir = INSTAGRAM_REEL_DIR.resolve(strict=True)
            file_size = resolved_path.stat().st_size
        except OSError as error:
            logger.exception("Could not inspect the rendered Instagram Reel.")
            raise HTTPException(status_code=500, detail="Could not read the rendered Reel.") from error
        if resolved_path.parent != reel_dir:
            raise HTTPException(status_code=404, detail="The rendered Reel was not found. Render it again.")
        if file_size <= 0:
            raise HTTPException(status_code=422, detail="The rendered Reel is empty. Render it again.")
        if file_size > MAX_INSTAGRAM_REEL_BYTES:
            raise HTTPException(status_code=422, detail="Instagram Reels must be 300 MB or smaller.")
        credentials = _read_instagram_credentials()
        if credentials is None:
            raise HTTPException(
                status_code=503,
                detail="Instagram credentials are not configured. Add the account ID and token before publishing.",
            )
        account_id, access_token = credentials
        if _is_cancelled(request.progressId):
            raise TaskCancelled()
        _set_progress(request.progressId, 5, "Checking Instagram account")
        _instagram_profile(account_id, access_token)
        cloudinary_public_id, video_url = _upload_reel_to_cloudinary(
            resolved_path,
            request.renderedId,
            request.progressId,
        )
        if _is_cancelled(request.progressId):
            raise TaskCancelled()
        _set_progress(request.progressId, 35, "Creating Instagram Reel")
        container = _instagram_graph_request(
            "POST",
            f"{account_id}/media",
            access_token,
            {
                "media_type": "REELS",
                "video_url": video_url,
                "caption": request.caption.strip(),
                "share_to_feed": "true" if request.shareToFeed else "false",
            },
        )
        container_id = container.get("id")
        if not isinstance(container_id, str) or not re.fullmatch(r"[0-9]{1,32}", container_id):
            raise HTTPException(status_code=502, detail="Instagram returned an invalid Reel processing ID.")

        deadline = time.monotonic() + 15 * 60
        while True:
            if _is_cancelled(request.progressId):
                raise TaskCancelled()
            status = _instagram_graph_request(
                "GET",
                container_id,
                access_token,
                {"fields": "status_code,status"},
            )
            status_code = status.get("status_code")
            if status_code == "FINISHED":
                break
            if status_code == "ERROR":
                logger.warning("Instagram could not process a Reel container.")
                raise HTTPException(
                    status_code=422,
                    detail="Instagram could not process this Reel. Check the MP4 format and try again.",
                )
            if status_code == "EXPIRED":
                raise HTTPException(status_code=410, detail="Instagram's Reel container expired. Try again.")
            if status_code == "PUBLISHED":
                raise HTTPException(status_code=409, detail="Instagram reports this Reel as already published.")
            if status_code != "IN_PROGRESS":
                logger.error("Instagram returned an invalid Reel processing status.")
                raise HTTPException(status_code=502, detail="Instagram returned an invalid processing status.")
            if time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail="Instagram took too long to process the Reel. Retry later.")
            elapsed = 15 * 60 - (deadline - time.monotonic())
            _set_progress(
                request.progressId,
                min(85, 40 + int(elapsed / (15 * 60) * 45)),
                "Instagram is processing the Reel",
            )
            time.sleep(3)

        if _is_cancelled(request.progressId):
            raise TaskCancelled()
        _set_progress(request.progressId, 90, "Publishing Reel to Instagram")
        published = _instagram_graph_request(
            "POST",
            f"{account_id}/media_publish",
            access_token,
            {"creation_id": container_id},
        )
        media_id = published.get("id")
        if not isinstance(media_id, str) or not re.fullmatch(r"[0-9]{1,32}", media_id):
            logger.error("Instagram returned an invalid published media ID.")
            raise HTTPException(
                status_code=502,
                detail="Instagram returned an invalid publish response. Check your account before retrying.",
            )
        time.sleep(2)
        permalink: str | None = None
        permalink_warning = False
        try:
            media_info = _instagram_graph_request(
                "GET",
                media_id,
                access_token,
                {"fields": "id,permalink,caption"},
            )
            raw_permalink = media_info.get("permalink")
            try:
                parsed_permalink = urlparse(raw_permalink) if isinstance(raw_permalink, str) else None
            except ValueError:
                parsed_permalink = None
            if (
                media_info.get("id") == media_id
                and parsed_permalink
                and parsed_permalink.scheme == "https"
                and parsed_permalink.hostname in {"instagram.com", "www.instagram.com"}
                and parsed_permalink.username is None
                and parsed_permalink.password is None
                and parsed_permalink.port is None
            ):
                permalink = raw_permalink
            else:
                permalink_warning = True
                logger.warning("Instagram Reel was published, but returned an invalid permalink.")
        except HTTPException as error:
            permalink_warning = True
            logger.warning(
                "Instagram Reel %s was published, but its permalink could not be retrieved (status=%s).",
                media_id,
                error.status_code,
            )
    except TaskCancelled as error:
        _set_progress(request.progressId, 100, "Canceled", "canceled")
        raise HTTPException(status_code=409, detail="This Instagram upload was canceled.") from error
    except HTTPException:
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        raise
    except Exception as error:
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        logger.exception("Unexpected Instagram upload failure.")
        raise HTTPException(status_code=502, detail="Instagram upload failed unexpectedly. Please try again.") from error
    finally:
        cleanup_failed = (
            not _delete_cloudinary_reel(cloudinary_public_id)
            if cloudinary_public_id
            else False
        )
    _set_progress(
        request.progressId,
        100,
        "Published; temporary hosting cleanup needs attention" if cleanup_failed else "Published to Instagram",
        "completed",
    )
    return {
        "mediaId": media_id,
        "cleanupWarning": cleanup_failed,
        "permalink": permalink,
        "permalinkWarning": permalink_warning,
    }


@app.get("/api/youtube/status")
def youtube_status() -> dict:
    configured = YOUTUBE_CONFIG_FILE.is_file() or SECRETS_FILE.is_file()
    connected = False
    has_read_scope = False
    if configured:
        try:
            creds = _google_credentials()
            if creds is not None:
                connected = True
                scopes = getattr(creds, "scopes", []) or []
                has_read_scope = any(
                    "youtube.readonly" in s or s == "https://www.googleapis.com/auth/youtube"
                    for s in scopes
                )
        except Exception:
            connected = False
    return {
        "configured": configured,
        "connected": connected,
        "hasReadScope": has_read_scope,
    }


@app.post("/api/youtube/disconnect")
def youtube_disconnect() -> dict[str, bool]:
    if TOKEN_FILE.is_file():
        try:
            TOKEN_FILE.unlink()
        except Exception as err:
            logger.warning("Could not delete YouTube token: %s", err)
    return {"disconnected": True}


def _youtube_client_config() -> dict[str, object] | None:
    if YOUTUBE_CONFIG_FILE.is_file():
        config_path = YOUTUBE_CONFIG_FILE
        section_name = "youtube_config"
    elif SECRETS_FILE.is_file():
        config_path = SECRETS_FILE
        section_name = ""
    else:
        return None

    try:
        if os.name == "posix":
            config_path.chmod(0o600)
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        logger.exception("YouTube OAuth client configuration could not be read.")
        raise HTTPException(
            status_code=503,
            detail="Google OAuth configuration could not be read. Check the YouTube client JSON file.",
        ) from error
    if not isinstance(config, dict):
        raise HTTPException(status_code=503, detail="Google OAuth configuration must be a JSON object.")
    client_config = config.get(section_name) if section_name else config
    if (
        not isinstance(client_config, dict)
        or not any(isinstance(client_config.get(client_type), dict) for client_type in ("installed", "web"))
    ):
        raise HTTPException(
            status_code=503,
            detail="Google OAuth configuration must contain an installed or web client.",
        )
    return client_config


@app.get("/api/youtube/auth-url")
def youtube_auth_url() -> dict[str, str]:
    client_config = _youtube_client_config()
    if client_config is None:
        raise HTTPException(
            status_code=503,
            detail=f"Google OAuth is not configured. Add youtube_config to {YOUTUBE_CONFIG_FILE}.",
        )
    state = secrets.token_urlsafe(32)
    try:
        flow = Flow.from_client_config(client_config, scopes=SCOPES, state=state)
        flow.redirect_uri = OAUTH_REDIRECT_URI
        authorization_url, _ = flow.authorization_url(
            access_type="offline",
            include_granted_scopes="true",
            prompt="consent",
        )
    except (ValueError, OSError) as error:
        logger.exception("Google OAuth client configuration could not be loaded.")
        raise HTTPException(status_code=503, detail="Google OAuth configuration is invalid. Check the client secrets file.") from error
    _oauth_flows[state] = flow
    while len(_oauth_flows) > 20:
        _oauth_flows.pop(next(iter(_oauth_flows)))
    return {"authorizationUrl": authorization_url}


@app.get("/api/youtube/oauth/callback")
def youtube_oauth_callback(state: str | None = None, code: str | None = None, error: str | None = None) -> RedirectResponse:
    flow = _oauth_flows.pop(state, None) if state else None
    if error or not flow or not code:
        logger.info("YouTube OAuth was cancelled or received an invalid state.")
        return RedirectResponse(url=f"{FRONTEND_URL}/?youtube=cancelled", status_code=303)
    try:
        flow.fetch_token(code=code)
        credentials = flow.credentials
        TOKEN_FILE.write_text(credentials.to_json(), encoding="utf-8")
    except Exception as oauth_error:
        logger.exception("Could not complete YouTube OAuth callback.")
        return RedirectResponse(url=f"{FRONTEND_URL}/?youtube=error", status_code=303)
    return RedirectResponse(url=f"{FRONTEND_URL}/?youtube=connected", status_code=303)


UPLOADED_SHORTS_FILE = DATA_DIR / "uploaded-shorts.json"


def _record_uploaded_short(video_id: str, title: str, publish_at_iso: str | None) -> None:
    try:
        records: list[dict] = []
        if UPLOADED_SHORTS_FILE.is_file():
            try:
                records = json.loads(UPLOADED_SHORTS_FILE.read_text(encoding="utf-8"))
                if not isinstance(records, list):
                    records = []
            except Exception:
                records = []
        records.append({
            "videoId": video_id,
            "title": title,
            "publishAt": publish_at_iso,
            "uploadedAt": datetime.now(timezone.utc).isoformat(),
        })
        UPLOADED_SHORTS_FILE.write_text(json.dumps(records, indent=2), encoding="utf-8")
    except Exception as err:
        logger.warning("Could not record uploaded Short to history: %s", err)


def _get_local_occupied_slots() -> set[str]:
    occupied: set[str] = set()
    if not UPLOADED_SHORTS_FILE.is_file():
        return occupied
    try:
        records = json.loads(UPLOADED_SHORTS_FILE.read_text(encoding="utf-8"))
        if not isinstance(records, list):
            return occupied
        for r in records:
            time_str = r.get("publishAt") or r.get("uploadedAt")
            if not time_str:
                continue
            try:
                dt_utc = datetime.fromisoformat(str(time_str).replace("Z", "+00:00"))
                dt_ist = dt_utc.astimezone(IST)
                occupied.add(dt_ist.strftime("%Y-%m-%d %H"))
                for h in TARGET_SLOT_HOURS:
                    standard_slot = dt_ist.replace(hour=h, minute=0, second=0, microsecond=0)
                    if abs((dt_ist - standard_slot).total_seconds()) <= 5400:
                        occupied.add(standard_slot.strftime("%Y-%m-%d %H"))
            except Exception:
                continue
    except Exception as err:
        logger.warning("Failed reading uploaded-shorts.json: %s", err)
    return occupied


def _parse_iso8601_duration_seconds(duration_str: str) -> int:
    """Parses an ISO 8601 duration string into seconds (e.g. PT15S, PT1M, PT1H2M3S)."""
    match = re.fullmatch(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", duration_str or "")
    if not match:
        return 0
    hours = int(match.group(1) or 0)
    minutes = int(match.group(2) or 0)
    seconds = int(match.group(3) or 0)
    return hours * 3600 + minutes * 60 + seconds


def _prune_local_uploaded_shorts(live_video_ids: set[str]) -> None:
    """Prunes records from uploaded-shorts.json that no longer exist on YouTube (e.g. deleted by user)."""
    if not UPLOADED_SHORTS_FILE.is_file():
        return
    try:
        records = json.loads(UPLOADED_SHORTS_FILE.read_text(encoding="utf-8"))
        if not isinstance(records, list):
            return
        pruned = [r for r in records if r.get("videoId") in live_video_ids]
        if len(pruned) != len(records):
            UPLOADED_SHORTS_FILE.write_text(json.dumps(pruned, indent=2), encoding="utf-8")
    except Exception as err:
        logger.warning("Could not prune uploaded-shorts.json: %s", err)


def _get_occupied_youtube_slots(credentials: Credentials) -> tuple[set[str], bool]:
    """
    Queries YouTube Data API v3 for recent and scheduled Shorts on the channel.
    When live sync succeeds, the live channel state is the source of truth,
    and any deleted videos are automatically pruned from local upload history.
    If live sync fails (e.g. offline, rate limit), it falls back to local upload history.
    """
    occupied_slots: set[str] = set()
    live_synced = False
    try:
        youtube = build("youtube", "v3", credentials=credentials, cache_discovery=False)
        channel_res = youtube.channels().list(mine=True, part="contentDetails").execute()
        items = channel_res.get("items", [])
        if not items:
            return _get_local_occupied_slots(), True
        uploads_playlist_id = items[0].get("contentDetails", {}).get("relatedPlaylists", {}).get("uploads")
        if not uploads_playlist_id:
            return _get_local_occupied_slots(), True

        video_ids: list[str] = []
        next_page_token = None
        for _ in range(3):  # Inspect up to 150 most recent uploads / scheduled items
            playlist_res = youtube.playlistItems().list(
                playlistId=uploads_playlist_id,
                part="contentDetails",
                maxResults=50,
                pageToken=next_page_token,
            ).execute()
            for item in playlist_res.get("items", []):
                vid = item.get("contentDetails", {}).get("videoId")
                if vid and vid not in video_ids:
                    video_ids.append(vid)
            next_page_token = playlist_res.get("nextPageToken")
            if not next_page_token:
                break

        if not video_ids:
            return set(), True

        for i in range(0, len(video_ids), 50):
            chunk = video_ids[i : i + 50]
            videos_res = youtube.videos().list(
                id=",".join(chunk),
                part="snippet,contentDetails,status",
            ).execute()

            for video in videos_res.get("items", []):
                content_details = video.get("contentDetails", {})
                duration = content_details.get("duration", "")
                dur_seconds = _parse_iso8601_duration_seconds(duration)
                if dur_seconds > MAX_SHORT_SECONDS and dur_seconds > 0:
                    continue

                status = video.get("status", {})
                snippet = video.get("snippet", {})

                # Check scheduled time first (status.publishAt), otherwise live published time
                publish_time_str = status.get("publishAt") or snippet.get("publishedAt")

                if not publish_time_str:
                    continue

                try:
                    dt_utc = datetime.fromisoformat(publish_time_str.replace("Z", "+00:00"))
                    dt_ist = dt_utc.astimezone(IST)
                    # Exact hour key e.g. "2026-11-14 13"
                    occupied_slots.add(dt_ist.strftime("%Y-%m-%d %H"))

                    # Also mark the nearest standard slot (6, 13, 19) if within 90 minutes
                    for h in TARGET_SLOT_HOURS:
                        standard_slot = dt_ist.replace(hour=h, minute=0, second=0, microsecond=0)
                        if abs((dt_ist - standard_slot).total_seconds()) <= 5400:
                            occupied_slots.add(standard_slot.strftime("%Y-%m-%d %H"))
                except (ValueError, TypeError):
                    continue

        live_synced = True
        _prune_local_uploaded_shorts(set(video_ids))
    except HttpError as err:
        logger.warning(
            "Could not fetch YouTube uploads for slot calculation (status=%s, reason=%s). Using local upload history.",
            getattr(err, "status_code", None),
            err,
        )
        occupied_slots = _get_local_occupied_slots()
    except Exception as err:
        logger.warning("Unexpected error querying YouTube slots: %s. Using local upload history.", err)
        occupied_slots = _get_local_occupied_slots()

    return occupied_slots, live_synced


def calculate_next_available_slots(
    occupied_slots: set[str],
    count: int = 1,
    excluded_slots: list[str] | None = None,
    now: datetime | None = None,
) -> list[dict[str, str]]:
    """
    Chronologically scans forward from now (IST), checking 6 AM, 1 PM, 7 PM.
    Fills any gaps first before advancing to future days.
    """
    if now is None:
        now = datetime.now(IST)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=IST)
    else:
        now = now.astimezone(IST)

    occupied = set(occupied_slots)

    if excluded_slots and isinstance(excluded_slots, (list, tuple, set)):
        for ex in excluded_slots:
            if not ex:
                continue
            try:
                clean_ex = str(ex).replace(" ", "T")
                if len(clean_ex) == 16:  # YYYY-MM-DDTHH:mm
                    dt = datetime.strptime(clean_ex, "%Y-%m-%dT%H:%M").replace(tzinfo=IST)
                else:
                    dt = datetime.fromisoformat(clean_ex.replace("Z", "+00:00")).astimezone(IST)
                occupied.add(dt.strftime("%Y-%m-%d %H"))
            except Exception:
                pass

    earliest_allowed = now + timedelta(minutes=MIN_SCHEDULE_BUFFER_MINUTES)
    available_slots: list[datetime] = []
    current_day = now.replace(hour=0, minute=0, second=0, microsecond=0)

    for _ in range(180):
        if len(available_slots) >= count:
            break
        for h in TARGET_SLOT_HOURS:
            slot_candidate = current_day.replace(hour=h, minute=0, second=0, microsecond=0)
            if slot_candidate <= earliest_allowed:
                continue
            slot_key = slot_candidate.strftime("%Y-%m-%d %H")
            if slot_key not in occupied:
                available_slots.append(slot_candidate)
                occupied.add(slot_key)
                if len(available_slots) >= count:
                    break
        current_day += timedelta(days=1)

    return [
        {
            "localInput": s.strftime("%Y-%m-%dT%H:%M"),
            "formatted": s.strftime("%d %b %Y, %I:%M %p IST"),
            "iso": s.isoformat(),
            "utcIso": s.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        for s in available_slots
    ]


@app.get("/api/youtube/next-slots")
def youtube_next_slots(
    count: int = Query(default=1, ge=1, le=50),
    exclude: list[str] = Query(default=[]),
) -> dict:
    credentials = _google_credentials()
    occupied_slots = _get_local_occupied_slots()
    is_connected = False
    live_synced = False
    warning = None

    if credentials:
        is_connected = True
        try:
            occupied_slots, live_synced = _get_occupied_youtube_slots(credentials)
        except Exception as err:
            logger.warning("Could not sync with YouTube channel: %s", err)
            warning = "Could not sync YouTube channel uploads; calculated based on local calendar."
    else:
        warning = "YouTube is not connected. Connect your account to detect existing scheduled videos on your channel."

    exclude_list = list(exclude) if isinstance(exclude, (list, tuple, set)) else []
    slots = calculate_next_available_slots(
        occupied_slots=occupied_slots,
        count=count,
        excluded_slots=exclude_list,
    )

    return {
        "timezone": "Asia/Kolkata",
        "youtubeConnected": is_connected,
        "liveSynced": live_synced,
        "needsReauth": is_connected and not live_synced,
        "warning": warning,
        "occupied": sorted(list(occupied_slots)),
        "slots": slots,
    }


@app.post("/api/youtube/upload")
def upload_short(request: YoutubeUploadRequest) -> dict[str, str]:
    if _is_cancelled(request.progressId):
        raise HTTPException(status_code=409, detail="This upload was canceled.")
    rendered_path = _rendered.get(request.renderedId)
    if not rendered_path or not rendered_path.is_file():
        raise HTTPException(status_code=404, detail="The rendered Short was not found. Render it again.")
    credentials = _google_credentials()
    if not credentials:
        raise HTTPException(status_code=401, detail="Connect your YouTube account before uploading.")
    if request.publishAt is not None:
        publish_at = request.publishAt
        if publish_at.tzinfo is None:
            raise HTTPException(status_code=422, detail="Scheduled publish time must include a timezone.")
        if publish_at <= datetime.now(timezone.utc):
            raise HTTPException(status_code=422, detail="Scheduled publish time must be in the future.")

    _set_progress(request.progressId, 50, "Uploading to YouTube")
    tags = list(dict.fromkeys([
        *request.tags,
        YOUTUBE_UPLOAD_DEFAULTS["game_title_tag"],
    ]))
    clamped_tags: list[str] = []
    total_tag_chars = 0
    for tag in tags:
        clean_tag = tag.strip()
        if not clean_tag:
            continue
        if len(clamped_tags) >= 30:
            break
        if total_tag_chars + len(clean_tag) > 490:
            break
        clamped_tags.append(clean_tag)
        total_tag_chars += len(clean_tag)
    tags = clamped_tags

    body: dict[str, object] = {
        "snippet": {
            "title": request.title,
            "description": request.description,
            "tags": tags,
            "categoryId": YOUTUBE_UPLOAD_DEFAULTS["category_id"],
            "defaultLanguage": YOUTUBE_UPLOAD_DEFAULTS["metadata_language"],
        },
        "localizations": {
            YOUTUBE_UPLOAD_DEFAULTS["metadata_language"]: {
                "title": request.title,
                "description": request.description,
            },
        },
        "status": {
            "privacyStatus": "private" if request.publishAt is not None else "public",
            "selfDeclaredMadeForKids": YOUTUBE_UPLOAD_DEFAULTS["made_for_kids"],
        },
    }
    if request.publishAt is not None:
        body["status"]["publishAt"] = request.publishAt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")

    try:
        youtube = build("youtube", "v3", credentials=credentials, cache_discovery=False)
        insert_request = youtube.videos().insert(
            part="snippet,status,localizations",
            body=body,
            media_body=MediaFileUpload(
                str(rendered_path),
                mimetype="video/webm" if rendered_path.suffix.lower() == ".webm" else "video/mp4",
                chunksize=8 * 1024 * 1024,
                resumable=True,
            ),
        )
        response = None
        while response is None:
            if _is_cancelled(request.progressId):
                raise TaskCancelled()
            upload_status, response = insert_request.next_chunk()
            if upload_status is not None:
                percent = 50 + round(upload_status.progress() * 50)
                _set_progress(request.progressId, percent, "Uploading to YouTube")
    except TaskCancelled as error:
        _set_progress(request.progressId, 100, "Canceled", "canceled")
        raise HTTPException(status_code=409, detail="This upload was canceled. Any chunk already being sent was allowed to finish.") from error
    except HttpError as error:
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        logger.exception("YouTube API upload failed.")
        http_status = getattr(error.resp, "status", None)
        if http_status == 401:
            raise HTTPException(status_code=401, detail="YouTube authorization expired. Reconnect your account and retry.") from error
        if http_status == 403:
            try:
                body = json.loads(error.content)
                reasons = {
                    item.get("reason")
                    for item in body.get("error", {}).get("errors", [])
                    if isinstance(item, dict)
                }
            except (json.JSONDecodeError, AttributeError, TypeError):
                reasons = set()
            if reasons & {"quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded", "userRateLimitExceeded"}:
                raise HTTPException(
                    status_code=429,
                    detail="YouTube API quota or rate limit was reached. Wait before retrying or check your Google Cloud quota.",
                ) from error
            raise HTTPException(
                status_code=403,
                detail="YouTube rejected the upload. Check API quota, account permissions, and video policies.",
            ) from error
        if http_status == 429:
            raise HTTPException(status_code=429, detail="YouTube is temporarily rate-limiting uploads. Wait and retry.") from error
        raise HTTPException(status_code=502, detail="YouTube upload failed. Try again; if it continues, check YouTube API status.") from error
    except (OSError, ValueError) as error:
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        logger.exception("Could not prepare YouTube upload.")
        raise HTTPException(status_code=500, detail="Could not read the rendered video for upload. Render the Short again.") from error
    except Exception as error:
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        logger.exception("Unexpected YouTube upload failure.")
        raise HTTPException(status_code=502, detail="YouTube upload failed unexpectedly. Please try again.") from error

    if not isinstance(response, dict):
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        logger.error("YouTube API returned a non-object upload response.")
        raise HTTPException(status_code=502, detail="YouTube returned an unexpected upload response.")
    video_id = response.get("id")
    if not isinstance(video_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        _set_progress(request.progressId, 100, "Upload failed", "failed")
        raise HTTPException(status_code=502, detail="YouTube returned an unexpected upload response.")
    _set_progress(request.progressId, 100, "Uploaded", "completed")
    _record_uploaded_short(
        video_id=video_id,
        title=request.title,
        publish_at_iso=request.publishAt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if request.publishAt else None,
    )
    return {"videoId": video_id, "url": f"https://www.youtube.com/shorts/{video_id}"}


FRONTEND_DIST = ROOT.parent / "frontend" / "dist" / "frontend" / "browser"
if FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")

