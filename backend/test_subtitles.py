from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import app as clipflow_app
from backend.subtitles import (
    _group_words_into_cues,
    build_subtitle_ffconcat_overlay,
    format_cues_as_srt,
)


class SubtitleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.source_path = self.root / "source.mp4"
        self.source_path.write_bytes(b"mock source")
        self.shorts_dir = self.root / "shorts"
        self.shorts_dir.mkdir()
        self.reels_dir = self.root / "reels"
        self.reels_dir.mkdir()
        self.ig_dir = self.root / "instagram-reels"
        self.ig_dir.mkdir()
        self.sub_tmp = self.root / "sub_tmp"
        self.sub_tmp.mkdir()
        self.source = clipflow_app.VideoSource(
            id="src-sub-1",
            path=self.source_path,
            name="source.mp4",
            duration=120.0,
            width=1920,
            height=1080,
            color_options=(),
        )
        self.client = TestClient(clipflow_app.app)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_group_words_into_cues_chunks_snappy_bursts(self) -> None:
        words = [
            {"word": "Watch", "start": 0.2, "end": 0.5},
            {"word": "this", "start": 0.5, "end": 0.7},
            {"word": "insane", "start": 0.7, "end": 1.1},
            {"word": "drift.", "start": 1.1, "end": 1.5},
            {"word": "Clean!", "start": 2.2, "end": 2.6},
        ]
        cues = _group_words_into_cues(words, total_duration=10.0)
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[0]["text"], "Watch this insane drift.")
        self.assertEqual(len(cues[0]["words"]), 4)
        self.assertEqual(cues[1]["text"], "Clean!")

    def test_build_subtitle_ffconcat_overlay_both_aspect_ratios(self) -> None:
        cues = [
            {
                "start": 0.5,
                "end": 1.5,
                "text": "Watch this",
                "words": [
                    {"word": "Watch", "start": 0.5, "end": 1.0},
                    {"word": "this", "start": 1.0, "end": 1.5},
                ],
            },
            {
                "start": 2.0,
                "end": 3.0,
                "text": "Edited line",
                "words": [{"word": "Old", "start": 2.0, "end": 3.0}],
            },
        ]
        res_9_16 = build_subtitle_ffconcat_overlay(cues, 4.0, 1080, 1920, self.sub_tmp / "v916")
        self.assertIsNotNone(res_9_16)
        ff_path_v, y_v = res_9_16
        self.assertTrue(ff_path_v.is_file())
        self.assertGreater(y_v, 1000)
        self.assertIn("cue_0000.png", ff_path_v.read_text(encoding="utf-8"))
        self.assertIn("cue_0002.png", ff_path_v.read_text(encoding="utf-8"))

        res_16_9 = build_subtitle_ffconcat_overlay(cues, 4.0, 1920, 1080, self.sub_tmp / "v169")
        self.assertIsNotNone(res_16_9)
        ff_path_h, y_h = res_16_9
        self.assertTrue(ff_path_h.is_file())
        self.assertGreater(y_h, 700)

    def test_format_cues_as_srt(self) -> None:
        srt = format_cues_as_srt([{"start": 1.25, "end": 2.5, "text": "Hello Vice City"}])
        self.assertIn("00:00:01,250 --> 00:00:02,500", srt)
        self.assertIn("Hello Vice City", srt)

    def test_ai_subtitles_silent_video_returns_has_audio_false(self) -> None:
        with (
            patch.dict(clipflow_app._sources, {"src-sub-1": self.source}, clear=True),
            patch.object(clipflow_app, "_has_audio_stream", return_value=False),
        ):
            resp = self.client.post(
                "/api/ai/subtitles",
                json={"sourceId": "src-sub-1", "segments": [{"start": 0, "end": 10}]},
            )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertFalse(body["hasAudio"])
        self.assertEqual(body["cues"], [])

    def test_ai_subtitles_detects_language_and_returns_cues(self) -> None:
        def fake_extract(_src, _segs, wav_out: Path, _ffmpeg: str, timeout: int = 120):
            wav_out.write_bytes(b"RIFFmockwav")

        mock_result = {
            "engine": "whisper",
            "languageCode": "ta",
            "languageName": "Tamil",
            "confidence": 0.96,
            "cues": [
                {
                    "start": 0.3,
                    "end": 1.6,
                    "text": "Vanakkam nanba",
                    "words": [
                        {"word": "Vanakkam", "start": 0.3, "end": 0.9},
                        {"word": "nanba", "start": 0.9, "end": 1.6},
                    ],
                }
            ],
        }

        with (
            patch.dict(clipflow_app._sources, {"src-sub-1": self.source}, clear=True),
            patch.object(clipflow_app, "SUBTITLES_TMP_DIR", self.sub_tmp),
            patch.object(clipflow_app, "_has_audio_stream", return_value=True),
            patch.object(clipflow_app, "extract_clip_audio_wav", side_effect=fake_extract),
            patch.object(clipflow_app, "transcribe_clip_audio", return_value=mock_result),
        ):
            resp = self.client.post(
                "/api/ai/subtitles",
                json={"sourceId": "src-sub-1", "segments": [{"start": 5, "end": 20}]},
            )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["hasAudio"])
        self.assertEqual(body["languageCode"], "ta")
        self.assertEqual(body["languageName"], "Tamil")
        self.assertEqual(len(body["cues"]), 1)
        self.assertEqual(body["cues"][0]["words"][0]["word"], "Vanakkam")

    def test_render_short_attaches_subtitle_overlay_and_cleans_temp(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered with subs")

        req = clipflow_app.RenderRequest(
            sourceId="src-sub-1",
            segments=[
                clipflow_app.VideoSegment(start=10, end=20),
                clipflow_app.VideoSegment(start=30, end=45),
            ],
            aspectRatio="16:9",
            subtitlesEnabled=True,
            subtitleLanguage="English",
            subtitleCues=[
                clipflow_app.SubtitleCueItem(
                    start=0.5,
                    end=2.0,
                    text="Test frame caption",
                    words=[
                        clipflow_app.SubtitleWordItem(word="Test", start=0.5, end=1.0),
                        clipflow_app.SubtitleWordItem(word="frame", start=1.0, end=1.5),
                        clipflow_app.SubtitleWordItem(word="caption", start=1.5, end=2.0),
                    ],
                )
            ],
        )

        with (
            patch.dict(clipflow_app._sources, {"src-sub-1": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.root),
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "SUBTITLES_TMP_DIR", self.sub_tmp),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_has_audio_stream", return_value=True),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            result = clipflow_app.render_short(req)
            self.assertIn("id", result)

        cmd_str = " ".join(captured["command"])
        self.assertIn("subtitles.ffconcat", cmd_str)
        self.assertIn("overlay=0:", cmd_str)
        # Verify temporary PNG directory was cleaned up
        self.assertEqual(list(self.sub_tmp.glob("*/*")), [])

    def test_local_export_writes_srt_when_subtitles_enabled(self) -> None:
        vid_path = self.shorts_dir / "mock_sub.webm"
        vid_path.write_bytes(b"video bytes")

        with (
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "REEL_DIR", self.reels_dir),
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.ig_dir),
            patch.dict(clipflow_app._rendered, {"mock_sub_id": vid_path}, clear=True),
        ):
            resp = self.client.post(
                "/api/export/save-local",
                json={
                    "shorts": [
                        {
                            "id": 1,
                            "renderedId": "mock_sub_id",
                            "title": "Subtitled Highlight",
                            "subtitlesEnabled": True,
                            "subtitleLanguage": "English",
                            "subtitleCues": [{"start": 0.5, "end": 2.0, "text": "Awesome jump"}],
                            "segments": [{"start": 0.0, "end": 10.0}],
                        }
                    ],
                    "reels": [],
                },
            )
        self.assertEqual(resp.status_code, 200)
        srt_file = self.shorts_dir / "Subtitled Highlight.srt"
        txt_file = self.shorts_dir / "Subtitled Highlight.txt"
        self.assertTrue(srt_file.is_file())
        self.assertIn("Awesome jump", srt_file.read_text(encoding="utf-8"))
        self.assertIn("Burned into video (English)", txt_file.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
