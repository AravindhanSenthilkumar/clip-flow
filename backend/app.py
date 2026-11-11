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
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qs, urlparse

import yt_dlp
from dotenv import load_dotenv
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.exceptions import RequestValidationError
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import Flow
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
secrets_setting = os.getenv("YOUTUBE_CLIENT_SECRETS_FILE")
SECRETS_FILE = Path(secrets_setting).expanduser() if secrets_setting else ROOT / "client_secrets.json"
if not SECRETS_FILE.is_absolute():
    SECRETS_FILE = (ROOT / SECRETS_FILE).resolve()
TOKEN_FILE = DATA_DIR / "youtube-token.json"
OAUTH_REDIRECT_URI = os.getenv(
    "YOUTUBE_OAUTH_REDIRECT_URI", "http://127.0.0.1:8000/api/youtube/oauth/callback"
)
FRONTEND_URL = os.getenv("FRONTEND_URL", "http://127.0.0.1:4200")
try:
    MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(4 * 1024 * 1024 * 1024)))
except ValueError as error:
    raise RuntimeError("MAX_UPLOAD_BYTES must be a positive integer.") from error
if MAX_UPLOAD_BYTES <= 0:
    raise RuntimeError("MAX_UPLOAD_BYTES must be a positive integer.")
MAX_SHORT_SECONDS = 180
MIN_INSTAGRAM_REEL_SECONDS = 3
MAX_INSTAGRAM_REEL_SECONDS = 900
SCOPES = ["https://www.googleapis.com/auth/youtube.upload"]
YOUTUBE_UPLOAD_DEFAULTS = {
    "category_id": "20",
    "made_for_kids": False,
    "privacy_status": "private",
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
    tags: list[str] = Field(default_factory=list, max_length=30)
    publishAt: datetime | None = None


class CancelTasksRequest(BaseModel):
    progressIds: list[str] = Field(min_length=1, max_length=40)


def _ffmpeg_path(name: str) -> str:
    path = shutil.which(name)
    if not path:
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
        credentials = Credentials.from_authorized_user_file(str(TOKEN_FILE), SCOPES)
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
                if total > MAX_UPLOAD_BYTES:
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
        "-t", str(request.end - request.start),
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


@app.get("/api/youtube/status")
def youtube_status() -> dict[str, bool]:
    configured = SECRETS_FILE.is_file()
    return {"configured": configured, "connected": _google_credentials() is not None}


@app.get("/api/youtube/auth-url")
def youtube_auth_url() -> dict[str, str]:
    if not SECRETS_FILE.is_file():
        raise HTTPException(
            status_code=503,
            detail=f"Google OAuth is not configured. Add a desktop OAuth client JSON at {SECRETS_FILE}.",
        )
    state = secrets.token_urlsafe(32)
    try:
        flow = Flow.from_client_secrets_file(str(SECRETS_FILE), scopes=SCOPES, state=state)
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
    if len(tags) > 30 or sum(len(tag) for tag in tags) > 500:
        raise HTTPException(
            status_code=422,
            detail="Combined upload tags, including the default game title, must be within YouTube's tag limits.",
        )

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
            "privacyStatus": YOUTUBE_UPLOAD_DEFAULTS["privacy_status"],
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
    return {"videoId": video_id, "url": f"https://www.youtube.com/shorts/{video_id}"}
