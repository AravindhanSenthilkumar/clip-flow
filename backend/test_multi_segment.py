import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import app as clipflow_app


class MultiSegmentRenderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.source_path = self.root / "source.mp4"
        self.source_path.write_bytes(b"mock video data")
        self.shorts_dir = self.root / "shorts"
        self.shorts_dir.mkdir()
        self.reel_dir = self.root / "instagram-reels"
        self.reel_dir.mkdir()
        self.source = clipflow_app.VideoSource(
            id="test-source",
            path=self.source_path,
            name="source.mp4",
            duration=120.0,
            width=1920,
            height=1080,
            color_options=(),
        )

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_multi_segment_render_youtube_short(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], duration: float, progress_id: str, progress_span: int) -> None:
            captured["command"] = command
            captured["duration"] = duration
            Path(command[-1]).write_bytes(b"rendered webm")

        request = clipflow_app.RenderRequest(
            sourceId="test-source",
            segments=[
                clipflow_app.VideoSegment(start=10, end=20),
                clipflow_app.VideoSegment(start=40, end=70),
            ],
            outputType="youtube_short",
        )

        with (
            patch.dict(clipflow_app._sources, {"test-source": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_has_audio_stream", return_value=True),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            result = clipflow_app.render_short(request)
            self.assertIn("id", result)
            self.assertEqual(captured["duration"], 40.0)
            command = captured["command"]
            cmd_str = " ".join(command)
            self.assertIn("-filter_complex", command)
            self.assertIn("-ss 10.000 -t 10.000", cmd_str)
            self.assertIn("-ss 40.000 -t 30.000", cmd_str)
            self.assertIn("concat=n=2:v=1:a=1", cmd_str)
            self.assertIn("libvpx-vp9", cmd_str)
            self.assertIn("libopus", cmd_str)

    def test_multi_segment_render_instagram_reel(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], duration: float, progress_id: str, progress_span: int) -> None:
            captured["command"] = command
            captured["duration"] = duration
            Path(command[-1]).write_bytes(b"rendered mp4")

        request = clipflow_app.RenderRequest(
            sourceId="test-source",
            segments=[
                clipflow_app.VideoSegment(start=5, end=15),
                clipflow_app.VideoSegment(start=25, end=45),
            ],
            outputType="instagram_reel",
        )

        with (
            patch.dict(clipflow_app._sources, {"test-source": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.reel_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_has_audio_stream", return_value=True),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            result = clipflow_app.render_short(request)
            self.assertIn("id", result)
            self.assertEqual(captured["duration"], 30.0)
            command = captured["command"]
            cmd_str = " ".join(command)
            self.assertIn("libx264", cmd_str)
            self.assertIn("aac", cmd_str)
            self.assertIn("concat=n=2:v=1:a=1", cmd_str)

    def test_multi_segment_no_audio(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], duration: float, progress_id: str, progress_span: int) -> None:
            captured["command"] = command
            captured["duration"] = duration
            Path(command[-1]).write_bytes(b"rendered webm")

        request = clipflow_app.RenderRequest(
            sourceId="test-source",
            segments=[
                clipflow_app.VideoSegment(start=0, end=10),
                clipflow_app.VideoSegment(start=20, end=30),
            ],
            outputType="youtube_short",
        )

        with (
            patch.dict(clipflow_app._sources, {"test-source": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_has_audio_stream", return_value=False),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            result = clipflow_app.render_short(request)
            cmd_str = " ".join(captured["command"])
            self.assertIn("concat=n=2:v=1:a=0", cmd_str)
            self.assertNotIn("-map [ajoined]", cmd_str)

    def test_validation_rejects_exceeding_source_duration(self) -> None:
        request = clipflow_app.RenderRequest(
            sourceId="test-source",
            segments=[
                clipflow_app.VideoSegment(start=10, end=130),
            ],
        )
        with patch.dict(clipflow_app._sources, {"test-source": self.source}, clear=True):
            with self.assertRaises(clipflow_app.HTTPException) as ctx:
                clipflow_app.render_short(request)
            self.assertEqual(ctx.exception.status_code, 422)
            self.assertIn("exceeds the source video duration", ctx.exception.detail)

    def test_validation_rejects_invalid_cut_range(self) -> None:
        request = clipflow_app.RenderRequest(
            sourceId="test-source",
            segments=[
                clipflow_app.VideoSegment(start=20, end=10),
            ],
        )
        with patch.dict(clipflow_app._sources, {"test-source": self.source}, clear=True):
            with self.assertRaises(clipflow_app.HTTPException) as ctx:
                clipflow_app.render_short(request)
            self.assertEqual(ctx.exception.status_code, 422)
            self.assertIn("end time must be greater than start time", ctx.exception.detail)
