from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import threading
import wave
from pathlib import Path
from typing import Any, Callable, Sequence

import numpy as np
from PIL import Image, ImageDraw, ImageFont

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

logger = logging.getLogger("clipflow.subtitles")

_whisper_lock = threading.Lock()
_whisper_model: Any = None

LANGUAGE_NAMES: dict[str, str] = {
    "en": "English",
    "ta": "Tamil",
    "hi": "Hindi",
    "te": "Telugu",
    "ml": "Malayalam",
    "kn": "Kannada",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "it": "Italian",
    "pt": "Portuguese",
    "ru": "Russian",
    "ja": "Japanese",
    "ko": "Korean",
    "zh": "Chinese",
    "ar": "Arabic",
    "tr": "Turkish",
    "id": "Indonesian",
    "vi": "Vietnamese",
    "th": "Thai",
    "nl": "Dutch",
    "pl": "Polish",
    "uk": "Ukrainian",
    "bn": "Bengali",
    "mr": "Marathi",
    "gu": "Gujarati",
    "pa": "Punjabi",
    "ur": "Urdu",
}


def language_display_name(code: str | None) -> str:
    clean = (code or "").strip().lower()
    if not clean:
        return "Unknown"
    if clean in LANGUAGE_NAMES:
        return LANGUAGE_NAMES[clean]
    return clean.upper()


def _get_whisper_model() -> Any:
    global _whisper_model
    with _whisper_lock:
        if _whisper_model is None:
            from faster_whisper import WhisperModel

            model_name = os.getenv("CLIPFLOW_WHISPER_MODEL", "base").strip() or "base"
            logger.info("Loading local faster-whisper model '%s'...", model_name)
            _whisper_model = WhisperModel(model_name, device="cpu", compute_type="int8")
        return _whisper_model


def extract_clip_audio_wav(
    source_path: Path,
    segments: Sequence[Any],
    wav_output_path: Path,
    ffmpeg_bin: str,
    timeout: int = 120,
) -> None:
    """Fast-seek and extract concatenated 16kHz mono WAV audio across selected cuts."""
    cmd = [ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-y"]
    if len(segments) == 1:
        seg = segments[0]
        dur = max(0.05, float(seg.end) - float(seg.start))
        cmd.extend([
            "-ss", f"{float(seg.start):.3f}",
            "-t", f"{dur:.3f}",
            "-i", str(source_path),
            "-vn",
            "-ar", "16000",
            "-ac", "1",
            "-c:a", "pcm_s16le",
            str(wav_output_path),
        ])
    else:
        filter_parts: list[str] = []
        concat_ins: list[str] = []
        for idx, seg in enumerate(segments):
            dur = max(0.05, float(seg.end) - float(seg.start))
            cmd.extend(["-ss", f"{float(seg.start):.3f}", "-t", f"{dur:.3f}", "-i", str(source_path)])
            filter_parts.append(f"[{idx}:a]asetpts=PTS-STARTPTS[a{idx}]")
            concat_ins.append(f"[a{idx}]")
        filter_parts.append(f"{''.join(concat_ins)}concat=n={len(segments)}:v=0:a=1[aout]")
        cmd.extend([
            "-filter_complex", ";".join(filter_parts),
            "-map", "[aout]",
            "-vn",
            "-ar", "16000",
            "-ac", "1",
            "-c:a", "pcm_s16le",
            str(wav_output_path),
        ])
    subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=timeout)


def _group_words_into_cues(words: list[dict[str, Any]], total_duration: float) -> list[dict[str, Any]]:
    """Group word-level timestamps into snappy 2-4 word bursts for frame-accurate captions."""
    if not words:
        return []
    cues: list[dict[str, Any]] = []
    bucket: list[dict[str, Any]] = []

    def flush_bucket() -> None:
        nonlocal bucket
        if not bucket:
            return
        start = max(0.0, float(bucket[0]["start"]))
        end = min(total_duration, max(start + 0.12, float(bucket[-1]["end"])))
        text = " ".join(w["word"] for w in bucket).strip()
        if text:
            cues.append({
                "start": round(start, 3),
                "end": round(end, 3),
                "text": text,
                "words": [
                    {
                        "word": w["word"],
                        "start": round(max(start, float(w["start"])), 3),
                        "end": round(min(end, max(float(w["start"]) + 0.05, float(w["end"]))), 3),
                    }
                    for w in bucket
                ],
            })
        bucket = []

    for item in words:
        word_text = str(item.get("word", "")).strip()
        if not word_text:
            continue
        w_start = float(item.get("start", 0.0))
        w_end = max(w_start + 0.05, float(item.get("end", w_start + 0.2)))

        if bucket:
            prev_end = float(bucket[-1]["end"])
            current_chars = sum(len(w["word"]) + 1 for w in bucket) + len(word_text)
            if (w_start - prev_end > 0.45) or len(bucket) >= 4 or current_chars > 24:
                flush_bucket()

        bucket.append({"word": word_text, "start": w_start, "end": w_end})
        if word_text.endswith((".", "!", "?", "।", "؟")):
            flush_bucket()

    flush_bucket()
    return cues


def _load_wav_float32(wav_path: Path) -> np.ndarray:
    """Load 16kHz mono 16-bit PCM WAV directly into a normalized float32 numpy array."""
    with wave.open(str(wav_path), "rb") as wf:
        raw_frames = wf.readframes(wf.getnframes())
        if not raw_frames:
            return np.zeros(0, dtype=np.float32)
        samples = np.frombuffer(raw_frames, dtype=np.int16).astype(np.float32) / 32768.0
        channels = wf.getnchannels()
        if channels > 1:
            samples = samples.reshape(-1, channels).mean(axis=1)
        return samples


def transcribe_with_whisper(wav_path: Path, total_duration: float) -> dict[str, Any]:
    """Transcribe WAV audio locally using faster-whisper with automatic language detection."""
    audio_array = _load_wav_float32(wav_path)
    if audio_array.size == 0:
        return {
            "engine": "whisper",
            "languageCode": "unknown",
            "languageName": "Unknown",
            "confidence": 0.0,
            "cues": [],
        }
    model = _get_whisper_model()
    segments_iter, info = model.transcribe(
        audio_array,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 250},
    )
    detected_code = getattr(info, "language", "") or ""
    confidence = float(getattr(info, "language_probability", 0.0) or 0.0)

    all_words: list[dict[str, Any]] = []
    fallback_cues: list[dict[str, Any]] = []
    for seg in segments_iter:
        seg_text = (getattr(seg, "text", "") or "").strip()
        seg_start = max(0.0, float(getattr(seg, "start", 0.0)))
        seg_end = min(total_duration, max(seg_start + 0.1, float(getattr(seg, "end", seg_start + 1.0))))
        seg_words = getattr(seg, "words", None) or []
        if seg_words:
            for w in seg_words:
                token = (getattr(w, "word", "") or "").strip()
                if token:
                    all_words.append({
                        "word": token,
                        "start": max(0.0, float(getattr(w, "start", seg_start))),
                        "end": min(total_duration, float(getattr(w, "end", seg_end))),
                    })
        elif seg_text:
            fallback_cues.append({
                "start": round(seg_start, 3),
                "end": round(seg_end, 3),
                "text": seg_text,
                "words": [],
            })

    cues = _group_words_into_cues(all_words, total_duration) if all_words else fallback_cues
    return {
        "engine": "whisper",
        "languageCode": detected_code or "unknown",
        "languageName": language_display_name(detected_code),
        "confidence": round(confidence, 3),
        "cues": cues,
    }


def transcribe_with_gemini_audio(
    wav_path: Path,
    total_duration: float,
    genai_client_factory: Callable[[], Any],
) -> dict[str, Any]:
    """Fallback speech transcription + language detection using Gemini audio understanding."""
    client = genai_client_factory()
    uploaded = client.files.upload(file=str(wav_path))
    try:
        prompt = (
            f"Analyze the speech in this {total_duration:.1f}-second audio clip.\n"
            "1. Detect the primary spoken language (ISO 639-1 code and English name).\n"
            "2. Transcribe all spoken dialogue accurately into short subtitle cues (2-5 words per cue) "
            "with exact start and end timestamps in seconds between 0.0 and "
            f"{total_duration:.2f}.\n"
            "Return ONLY valid JSON matching:\n"
            '{"languageCode": "en", "languageName": "English", '
            '"cues": [{"start": 0.2, "end": 1.4, "text": "Watch this move"}]}\n'
            "If there is no speech, return an empty cues array."
        )
        raw = ""
        for model_name in ("gemini-3.5-flash-lite", "gemini-3.5-flash"):
            try:
                resp = client.models.generate_content(model=model_name, contents=[uploaded, prompt])
                raw = (resp.text or "").strip()
                if raw:
                    break
            except Exception as err:
                logger.warning("Gemini subtitle model %s failed: %s", model_name, err)
                continue
        if not raw:
            raise RuntimeError("No subtitle response received from Gemini.")
    finally:
        try:
            client.files.delete(name=uploaded.name)
        except Exception:
            pass

    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw.strip(), flags=re.MULTILINE)
    data = json.loads(cleaned)
    lang_code = str(data.get("languageCode", "")).strip() or "unknown"
    lang_name = str(data.get("languageName", "")).strip() or language_display_name(lang_code)
    parsed_cues: list[dict[str, Any]] = []
    for item in data.get("cues", []):
        if not isinstance(item, dict):
            continue
        text = str(item.get("text", "")).strip()
        if not text:
            continue
        start = max(0.0, min(total_duration, float(item.get("start", 0.0))))
        end = max(start + 0.15, min(total_duration, float(item.get("end", start + 1.0))))
        tokens = text.split()
        step = (end - start) / max(1, len(tokens))
        words = [
            {"word": tok, "start": round(start + i * step, 3), "end": round(start + (i + 1) * step, 3)}
            for i, tok in enumerate(tokens)
        ]
        parsed_cues.append({
            "start": round(start, 3),
            "end": round(end, 3),
            "text": text,
            "words": words,
        })
    return {
        "engine": "gemini",
        "languageCode": lang_code,
        "languageName": lang_name,
        "confidence": 0.9,
        "cues": parsed_cues,
    }


def transcribe_clip_audio(
    wav_path: Path,
    total_duration: float,
    genai_client_factory: Callable[[], Any] | None = None,
) -> dict[str, Any]:
    """Transcribe audio locally via faster-whisper, falling back to Gemini if Whisper is unavailable."""
    try:
        return transcribe_with_whisper(wav_path, total_duration)
    except Exception as whisper_err:
        logger.warning("Local faster-whisper transcription failed (%s); checking Gemini fallback.", whisper_err)
        if genai_client_factory is not None:
            return transcribe_with_gemini_audio(wav_path, total_duration, genai_client_factory)
        raise whisper_err


def _pick_font(text: str, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Pick a bold legible font supporting the script of `text`."""
    has_non_latin = any(ord(ch) > 0x024F for ch in text)
    candidates = (
        [
            "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
            "/System/Library/Fonts/Kohinoor.ttc",
            "/System/Library/Fonts/Supplemental/Tamil MN.ttc",
            "/System/Library/Fonts/PingFang.ttc",
            "/System/Library/Fonts/HelveticaNeue.ttc",
        ]
        if has_non_latin
        else [
            "/System/Library/Fonts/Supplemental/Arial Black.ttf",
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        ]
    )
    for font_path in candidates:
        if Path(font_path).is_file():
            try:
                return ImageFont.truetype(font_path, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def _wrap_tokens_into_lines(
    tokens: list[dict[str, Any]],
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    draw: ImageDraw.ImageDraw,
    max_width: int,
) -> list[list[dict[str, Any]]]:
    lines: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    space_w = draw.textlength(" ", font=font) if hasattr(draw, "textlength") else 14

    current_w = 0.0
    for tok in tokens:
        w_width = draw.textlength(tok["word"], font=font) if hasattr(draw, "textlength") else len(tok["word"]) * 24
        needed = w_width if not current else current_w + space_w + w_width
        if current and needed > max_width:
            lines.append(current)
            current = [tok]
            current_w = w_width
        else:
            current.append(tok)
            current_w = needed
    if current:
        lines.append(current)
    return lines[:3]


def _render_caption_banner_png(
    tokens: list[dict[str, Any]],
    active_index: int | None,
    width: int,
    height: int,
    font_size: int,
    output_path: Path,
    scale_factor: float = 1.0,
) -> None:
    """Render a crisp transparent RGBA PNG subtitle banner with active-word highlighting."""
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    full_text = " ".join(t["word"] for t in tokens)
    font = _pick_font(full_text, font_size)
    stroke_w = max(3, round(4 * scale_factor))

    indexed_tokens = [{"word": t["word"], "idx": idx} for idx, t in enumerate(tokens)]
    lines = _wrap_tokens_into_lines(indexed_tokens, font, draw, max_width=int(width * 0.86))
    if not lines:
        img.save(output_path)
        return

    line_heights: list[int] = []
    line_widths: list[float] = []
    space_w = draw.textlength(" ", font=font) if hasattr(draw, "textlength") else font_size * 0.35

    for line in lines:
        total_w = 0.0
        max_h = font_size
        for pos, item in enumerate(line):
            if pos > 0:
                total_w += space_w
            total_w += draw.textlength(item["word"], font=font) if hasattr(draw, "textlength") else len(item["word"]) * (font_size * 0.55)
            bbox = draw.textbbox((0, 0), item["word"], font=font, stroke_width=stroke_w)
            max_h = max(max_h, bbox[3] - bbox[1])
        line_widths.append(total_w)
        line_heights.append(max_h)

    line_gap = max(10, int(font_size * 0.28))
    block_h = sum(line_heights) + line_gap * max(0, len(lines) - 1)
    max_line_w = max(line_widths) if line_widths else 0

    pad_x = round(28 * scale_factor)
    pad_y = round(18 * scale_factor)
    box_w = min(width - round(40 * scale_factor), int(max_line_w + pad_x * 2))
    box_h = min(height - round(20 * scale_factor), int(block_h + pad_y * 2))
    box_x = (width - box_w) // 2
    box_y = (height - box_h) // 2

    draw.rounded_rectangle(
        [box_x, box_y, box_x + box_w, box_y + box_h],
        radius=max(14, round(20 * scale_factor)),
        fill=(14, 18, 12, 185),
        outline=(201, 239, 116, 110),
        width=max(2, round(2 * scale_factor)),
    )

    cur_y = box_y + pad_y
    for line, line_w, line_h in zip(lines, line_widths, line_heights):
        cur_x = (width - line_w) / 2.0
        for pos, item in enumerate(line):
            if pos > 0:
                cur_x += space_w
            word_str = item["word"]
            is_active = active_index is not None and item["idx"] == active_index
            fill_color = (201, 239, 116, 255) if is_active else (255, 255, 255, 255)
            draw.text(
                (cur_x, cur_y),
                word_str,
                font=font,
                fill=fill_color,
                stroke_width=stroke_w,
                stroke_fill=(0, 0, 0, 245),
            )
            cur_x += draw.textlength(word_str, font=font) if hasattr(draw, "textlength") else len(word_str) * (font_size * 0.55)
        cur_y += line_h + line_gap

    img.save(output_path)


def _expand_cues_to_frames(cues: Sequence[Any], total_duration: float) -> list[dict[str, Any]]:
    """Expand subtitle cues (and word timings when aligned) into non-overlapping timed PNG slices."""
    slices: list[dict[str, Any]] = []
    for cue in cues:
        c_start = max(0.0, float(cue.start if hasattr(cue, "start") else cue["start"]))
        c_end = min(total_duration, float(cue.end if hasattr(cue, "end") else cue["end"]))
        c_text = str(cue.text if hasattr(cue, "text") else cue["text"]).strip()
        if not c_text or c_end <= c_start:
            continue

        raw_words = cue.words if hasattr(cue, "words") else cue.get("words", [])
        aligned_words = [
            {
                "word": str(w.word if hasattr(w, "word") else w["word"]).strip(),
                "start": float(w.start if hasattr(w, "start") else w["start"]),
                "end": float(w.end if hasattr(w, "end") else w["end"]),
            }
            for w in (raw_words or [])
            if str(w.word if hasattr(w, "word") else w.get("word", "")).strip()
        ]
        # Verify whether aligned_words still match edited c_text
        if aligned_words and " ".join(w["word"] for w in aligned_words) == c_text:
            for idx, w in enumerate(aligned_words):
                w_start = max(c_start, w["start"])
                next_start = aligned_words[idx + 1]["start"] if idx + 1 < len(aligned_words) else c_end
                w_end = min(c_end, max(w_start + 0.04, next_start))
                if w_end > w_start:
                    slices.append({
                        "start": w_start,
                        "end": w_end,
                        "tokens": aligned_words,
                        "active_idx": idx,
                    })
        else:
            tokens = [{"word": tok} for tok in c_text.split()]
            slices.append({
                "start": c_start,
                "end": c_end,
                "tokens": tokens,
                "active_idx": None,
            })

    slices.sort(key=lambda item: item["start"])
    # Resolve any tiny overlaps cleanly
    cleaned: list[dict[str, Any]] = []
    for item in slices:
        if cleaned and item["start"] < cleaned[-1]["end"]:
            item["start"] = cleaned[-1]["end"]
        if item["end"] - item["start"] >= 0.03:
            cleaned.append(item)
    return cleaned


def build_subtitle_ffconcat_overlay(
    cues: Sequence[Any],
    total_duration: float,
    target_width: int,
    target_height: int,
    work_dir: Path,
) -> tuple[Path, int] | None:
    """Render PNG subtitle slices + ffconcat timeline script for FFmpeg overlay."""
    slices = _expand_cues_to_frames(cues, total_duration)
    if not slices:
        return None

    work_dir.mkdir(parents=True, exist_ok=True)
    is_landscape = target_width > target_height
    res_scale = max(1.0, min(target_width, target_height) / 1080.0)
    banner_width = target_width
    banner_height = round((220 if is_landscape else 340) * res_scale)
    font_size = round((44 if is_landscape else 56) * res_scale)
    overlay_y = (target_height - banner_height - round(50 * res_scale)) if is_landscape else (target_height - banner_height - round(260 * res_scale))

    blank_path = (work_dir / "blank.png").resolve()
    Image.new("RGBA", (banner_width, banner_height), (0, 0, 0, 0)).save(blank_path)

    ffconcat_lines = ["ffconcat version 1.0"]
    cursor = 0.0
    for idx, sl in enumerate(slices):
        gap = sl["start"] - cursor
        if gap >= 0.02:
            ffconcat_lines.append(f"file '{blank_path.as_posix()}'")
            ffconcat_lines.append(f"duration {gap:.3f}")
            cursor += gap
        dur = max(0.03, sl["end"] - cursor)
        png_path = (work_dir / f"cue_{idx:04d}.png").resolve()
        _render_caption_banner_png(
            tokens=sl["tokens"],
            active_index=sl["active_idx"],
            width=banner_width,
            height=banner_height,
            font_size=font_size,
            output_path=png_path,
            scale_factor=res_scale,
        )
        ffconcat_lines.append(f"file '{png_path.as_posix()}'")
        ffconcat_lines.append(f"duration {dur:.3f}")
        cursor += dur

    tail = max(0.05, total_duration - cursor)
    ffconcat_lines.append(f"file '{blank_path.as_posix()}'")
    ffconcat_lines.append(f"duration {tail:.3f}")
    ffconcat_lines.append(f"file '{blank_path.as_posix()}'")

    ffconcat_path = (work_dir / "subtitles.ffconcat").resolve()
    ffconcat_path.write_text("\n".join(ffconcat_lines) + "\n", encoding="utf-8")
    return ffconcat_path, overlay_y


def _format_srt_timestamp(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


def format_cues_as_srt(cues: Sequence[Any]) -> str:
    """Format subtitle cues into standard SRT text for local saving."""
    blocks: list[str] = []
    idx = 1
    for cue in cues:
        start = float(cue.start if hasattr(cue, "start") else cue["start"])
        end = float(cue.end if hasattr(cue, "end") else cue["end"])
        text = str(cue.text if hasattr(cue, "text") else cue["text"]).strip()
        if not text or end <= start:
            continue
        blocks.append(f"{idx}\n{_format_srt_timestamp(start)} --> {_format_srt_timestamp(end)}\n{text}")
        idx += 1
    return "\n\n".join(blocks) + ("\n" if blocks else "")
