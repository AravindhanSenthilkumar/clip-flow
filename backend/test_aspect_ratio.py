from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import app as clipflow_app


class AspectRatioTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.source_path = self.root / "source.mp4"
        self.source_path.write_bytes(b"mock video data")
        self.shorts_dir = self.root / "shorts"
        self.shorts_dir.mkdir()
        self.reel_dir = self.root / "instagram-reels"
        self.reel_dir.mkdir()
        self.export_reel_dir = self.root / "reels"
        self.export_reel_dir.mkdir()
        self.source = clipflow_app.VideoSource(
            id="test-aspect-source",
            path=self.source_path,
            name="source.mp4",
            duration=600.0,
            width=1920,
            height=1080,
            color_options=(),
        )
        self.client = TestClient(clipflow_app.app)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_render_16_9_single_segment_uses_1920x1080(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered landscape video")

        request = clipflow_app.RenderRequest(
            sourceId="test-aspect-source",
            segments=[clipflow_app.VideoSegment(start=10, end=250)],  # 240s (> 180s Short limit, allowed for 16:9)
            resizeMode="crop",
            aspectRatio="16:9",
            outputType="youtube_short",
        )

        with (
            patch.dict(clipflow_app._sources, {"test-aspect-source": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.root),
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            result = clipflow_app.render_short(request)
            self.assertIn("id", result)

        cmd_str = " ".join(captured["command"])
        self.assertIn("scale=1920:1080:force_original_aspect_ratio=increase:flags=lanczos,crop=1920:1080,setsar=1", cmd_str)

    def test_render_16_9_multi_segment_fit_uses_1920x1080_pad(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered multi landscape reel")

        request = clipflow_app.RenderRequest(
            sourceId="test-aspect-source",
            segments=[
                clipflow_app.VideoSegment(start=10, end=25),
                clipflow_app.VideoSegment(start=50, end=80),
            ],
            resizeMode="fit",
            aspectRatio="16:9",
            outputType="instagram_reel",
        )

        with (
            patch.dict(clipflow_app._sources, {"test-aspect-source": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.root),
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.reel_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_has_audio_stream", return_value=True),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            result = clipflow_app.render_short(request)
            self.assertIn("id", result)

        cmd_str = " ".join(captured["command"])
        self.assertIn("scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1", cmd_str)
        self.assertIn("concat=n=2:v=1:a=1", cmd_str)

    def test_render_9_16_still_rejects_over_180_seconds(self) -> None:
        request = clipflow_app.RenderRequest(
            sourceId="test-aspect-source",
            segments=[clipflow_app.VideoSegment(start=0, end=200)],
            aspectRatio="9:16",
            outputType="youtube_short",
        )
        with patch.dict(clipflow_app._sources, {"test-aspect-source": self.source}, clear=True):
            with self.assertRaises(clipflow_app.HTTPException) as ctx:
                clipflow_app.render_short(request)
            self.assertEqual(ctx.exception.status_code, 422)
            self.assertIn("up to 3 minutes", ctx.exception.detail)

    def test_render_rejects_invalid_aspect_ratio(self) -> None:
        response = self.client.post(
            "/api/shorts/render",
            json={
                "sourceId": "test-aspect-source",
                "start": 0,
                "end": 10,
                "aspectRatio": "4:3",
            },
        )
        self.assertEqual(response.status_code, 422)

    def test_youtube_upload_returns_watch_url_for_16_9(self) -> None:
        class UploadRequest:
            def next_chunk(self) -> tuple[None, dict[str, str]]:
                return None, {"id": "vid12345678"}

        class Videos:
            def insert(self, **_kwargs: object) -> UploadRequest:
                return UploadRequest()

        class Youtube:
            def videos(self) -> Videos:
                return Videos()

        rendered_path = self.root / "video.webm"
        rendered_path.write_bytes(b"rendered 16:9")

        with (
            patch.dict(clipflow_app._rendered, {"rendered-16-9": rendered_path}, clear=True),
            patch.object(clipflow_app, "_google_credentials", return_value=object()),
            patch.object(clipflow_app, "build", return_value=Youtube()),
            patch.object(clipflow_app, "MediaFileUpload", return_value=object()),
            patch.object(clipflow_app, "_record_uploaded_short"),
        ):
            response = clipflow_app.upload_short(
                clipflow_app.YoutubeUploadRequest(
                    renderedId="rendered-16-9",
                    title="Landscape Video Test",
                    aspectRatio="16:9",
                )
            )
        self.assertEqual(response["videoId"], "vid12345678")
        self.assertEqual(response["url"], "https://www.youtube.com/watch?v=vid12345678")

    def test_local_export_includes_16_9_aspect_in_txt(self) -> None:
        vid_path = self.shorts_dir / "mock_vid.webm"
        vid_path.write_bytes(b"video bytes")

        with (
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "REEL_DIR", self.export_reel_dir),
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.reel_dir),
            patch.dict(clipflow_app._rendered, {"mock_vid_id": vid_path}, clear=True),
        ):
            response = self.client.post(
                "/api/export/save-local",
                json={
                    "shorts": [
                        {
                            "id": 1,
                            "renderedId": "mock_vid_id",
                            "title": "Landscape Highlight",
                            "description": "Full 16:9 highlight",
                            "tags": "gta6, landscape",
                            "aspectRatio": "16:9",
                            "segments": [{"start": 10.0, "end": 40.0}],
                        }
                    ],
                    "reels": [],
                },
            )
        self.assertEqual(response.status_code, 200)
        txt_file = self.shorts_dir / "Landscape Highlight.txt"
        self.assertTrue(txt_file.is_file())
        content = txt_file.read_text(encoding="utf-8")
        self.assertIn("YOUTUBE VIDEO (16:9) METADATA", content)
        self.assertIn("16:9 (Landscape — Video)", content)

    def test_render_4k_source_preserves_3840x2160_and_2160x3840_with_scaled_logo(self) -> None:
        source_4k = clipflow_app.VideoSource(
            id="test-4k-source",
            path=self.source_path,
            name="source_4k.webm",
            duration=600.0,
            width=3840,
            height=2160,
            color_options=(),
        )
        logo_dir = self.root / "logo"
        logo_dir.mkdir(exist_ok=True)
        logo_path = logo_dir / "logo.png"
        logo_path.write_bytes(b"fake-logo")

        captured_cmds: list[list[str]] = []

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured_cmds.append(command)
            Path(command[-1]).write_bytes(b"rendered 4k video")

        for aspect, expected_scale, expected_logo in (
            ("16:9", "scale=3840:2160:", "scale=96:-1"),
            ("9:16", "scale=2160:3840:", "scale=240:-1"),
        ):
            captured_cmds.clear()
            request = clipflow_app.RenderRequest(
                sourceId="test-4k-source",
                segments=[clipflow_app.VideoSegment(start=0, end=20)],
                resizeMode="crop",
                aspectRatio=aspect,
                outputType="youtube_short",
            )
            with (
                patch.dict(clipflow_app._sources, {"test-4k-source": source_4k}, clear=True),
                patch.dict(clipflow_app._rendered, {}, clear=True),
                patch.object(clipflow_app, "ROOT", self.root),
                patch.object(clipflow_app, "_project_logo_dir", return_value=logo_dir),
                patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
                patch.object(clipflow_app, "SUBTITLES_TMP_DIR", self.root / "sub_tmp"),
                patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
                patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
            ):
                clipflow_app.render_short(request)

            cmd = captured_cmds[0]
            cmd_joined = " ".join(cmd)
            self.assertIn(expected_scale, cmd_joined)
            self.assertIn("flags=lanczos", cmd_joined)
            self.assertIn(expected_logo, cmd_joined)
            self.assertIn("overlay=80:80", cmd_joined)
            self.assertIn("-tile-columns 2", cmd_joined)

    def test_render_1440p_source_preserves_2k_dimensions(self) -> None:
        source_2k = clipflow_app.VideoSource(
            id="test-2k-source",
            path=self.source_path,
            name="source_2k.mp4",
            duration=600.0,
            width=2560,
            height=1440,
            color_options=(),
        )
        captured: dict[str, list[str]] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered 2k video")

        for aspect, expected_scale in (("16:9", "scale=2560:1440:"), ("9:16", "scale=1440:2560:")):
            request = clipflow_app.RenderRequest(
                sourceId="test-2k-source",
                segments=[clipflow_app.VideoSegment(start=5, end=25)],
                resizeMode="crop",
                aspectRatio=aspect,
                outputType="youtube_short",
            )
            with (
                patch.dict(clipflow_app._sources, {"test-2k-source": source_2k}, clear=True),
                patch.dict(clipflow_app._rendered, {}, clear=True),
                patch.object(clipflow_app, "ROOT", self.root),
                patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
                patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
                patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
            ):
                clipflow_app.render_short(request)

            cmd_joined = " ".join(captured["command"])
            self.assertIn(expected_scale, cmd_joined)
            self.assertIn("-tile-columns 2", cmd_joined)

    def test_render_instagram_reel_uses_high_quality_1080p_without_30fps_cap(self) -> None:
        source_4k = clipflow_app.VideoSource(
            id="test-4k-ig-source",
            path=self.source_path,
            name="source_4k.mp4",
            duration=600.0,
            width=3840,
            height=2160,
            color_options=(),
        )
        captured: dict[str, list[str]] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered ig reel")

        request = clipflow_app.RenderRequest(
            sourceId="test-4k-ig-source",
            segments=[clipflow_app.VideoSegment(start=0, end=20)],
            resizeMode="crop",
            aspectRatio="9:16",
            outputType="instagram_reel",
        )
        with (
            patch.dict(clipflow_app._sources, {"test-4k-ig-source": source_4k}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.root),
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.reel_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            clipflow_app.render_short(request)

        cmd = captured["command"]
        cmd_joined = " ".join(cmd)
        self.assertIn("scale=1080:1920:", cmd_joined)
        self.assertIn("-crf 17", cmd_joined)
        self.assertIn("-b:a 192k", cmd_joined)
        self.assertNotIn("-r 30", cmd_joined)

    def test_render_quick_clip_9_16_4k_2160x3840_extracts_to_clips_dir_with_logo_and_progress(self) -> None:
        source_1080p = clipflow_app.VideoSource(
            id="test-1080p-quick-source",
            path=self.source_path,
            name="gameplay_master.webm",
            duration=1200.0,
            width=1920,
            height=1088,
            color_options=(),
        )
        clips_dir = self.root / "clips"
        clips_dir.mkdir()
        from PIL import Image

        logo_dir = self.root / "logo"
        logo_dir.mkdir(exist_ok=True)
        Image.new("RGBA", (64, 64), (201, 239, 116, 255)).save(logo_dir / "logo.png", format="PNG")
        sub_tmp = self.root / "sub_tmp"
        sub_tmp.mkdir(exist_ok=True)
        captured: dict[str, list[str]] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered 9:16 4k quick clip")

        request = clipflow_app.RenderRequest(
            sourceId="test-1080p-quick-source",
            segments=[
                clipflow_app.VideoSegment(start=10, end=160),
                clipflow_app.VideoSegment(start=200, end=320),  # 270s total (>180s Short cap, allowed for quick_clip)
            ],
            resizeMode="crop",
            aspectRatio="9:16",
            outputType="quick_clip",
            clipNumber=1,
            logoMode="custom",
            logoId="default-logo",
        )
        with (
            patch.dict(clipflow_app._sources, {"test-1080p-quick-source": source_1080p}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.root),
            patch.object(clipflow_app, "_project_logo_dir", return_value=logo_dir),
            patch.object(clipflow_app, "SUBTITLES_TMP_DIR", sub_tmp),
            patch.object(clipflow_app, "CLIPS_DIR", clips_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_has_audio_stream", return_value=True),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg) as mock_run,
        ):
            result = clipflow_app.render_short(request)
            progress = clipflow_app.get_progress(request.progressId)

            # Second extraction with same clipNumber avoids overwriting existing file
            req_second = clipflow_app.RenderRequest(
                sourceId="test-1080p-quick-source",
                segments=[clipflow_app.VideoSegment(start=0, end=15)],
                resizeMode="crop",
                aspectRatio="9:16",
                outputType="quick_clip",
                clipNumber=1,
                logoMode="custom",
                logoId="default-logo",
            )
            result_second = clipflow_app.render_short(req_second)

            with patch("backend.app.subprocess.Popen") as mock_popen:
                open_resp = self.client.post("/api/export/open-folder", json={"folderType": "clips"})
                self.assertEqual(open_resp.status_code, 200)
                self.assertTrue(open_resp.json()["opened"])
                mock_popen.assert_called_once()

        self.assertEqual(mock_run.call_args_list[0].args[3], 100)  # 100% progress span
        cmd_joined = " ".join(captured["command"])
        self.assertIn("-c:v libvpx-vp9", cmd_joined)
        self.assertIn("-c:a libopus", cmd_joined)
        self.assertIn("scale=2160:3840:", cmd_joined)
        self.assertIn("scale=240:-1", cmd_joined)
        self.assertIn("overlay=80:80", cmd_joined)
        self.assertIn("-tile-columns 2", cmd_joined)
        self.assertIn("-f webm", cmd_joined)
        self.assertEqual(result["fileName"], "gameplay_master_Clip_01.webm")
        self.assertEqual(result_second["fileName"], "gameplay_master_Clip_01 (2).webm")
        self.assertTrue((clips_dir / "gameplay_master_Clip_01.webm").is_file())
        self.assertTrue((clips_dir / "gameplay_master_Clip_01 (2).webm").is_file())
        self.assertEqual(list(clips_dir.glob(".tmp_*.webm")), [])
        self.assertEqual(progress["percent"], 100)
        self.assertEqual(progress["status"], "completed")


if __name__ == "__main__":
    unittest.main()
