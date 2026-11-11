import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import app as clipflow_app


class InstagramReelExportTests(unittest.TestCase):
    def test_renders_reel_into_manual_upload_folder_and_exposes_download(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source_path = root / "source.mp4"
            source_path.write_bytes(b"source")
            reel_dir = root / "instagram-reels"
            shorts_dir = root / "shorts"
            reel_dir.mkdir()
            shorts_dir.mkdir()
            source = clipflow_app.VideoSource(
                id="source-test",
                path=source_path,
                name="source.mp4",
                duration=30,
                width=1920,
                height=1080,
                color_options=(),
            )

            def fake_ffmpeg(command: list[str], *_args: object) -> None:
                Path(command[-1]).write_bytes(b"rendered reel")

            request = clipflow_app.RenderRequest(
                sourceId="source-test",
                start=2,
                end=8,
                outputType="instagram_reel",
            )
            with (
                patch.dict(clipflow_app._sources, {"source-test": source}, clear=True),
                patch.dict(clipflow_app._rendered, {}, clear=True),
                patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", reel_dir),
                patch.object(clipflow_app, "OUTPUT_DIR", shorts_dir),
                patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
                patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
            ):
                result = clipflow_app.render_short(request)
                reel_path = reel_dir / f"{result['id']}.mp4"
                response = clipflow_app.download_instagram_reel(result["id"])
                progress = clipflow_app.get_progress(request.progressId)

            self.assertTrue(reel_path.is_file())
            self.assertEqual(progress, {"percent": 100, "stage": "Ready", "status": "completed"})
            self.assertEqual(result["fileName"], f"instagram_reel_{result['id']}.mp4")
            self.assertEqual(result["folder"], str(reel_dir))
            self.assertEqual(
                result["downloadUrl"],
                f"/api/exports/instagram-reels/{result['id']}",
            )
            self.assertEqual(Path(response.path), reel_path)
            self.assertEqual(response.filename, result["fileName"])

    def test_rejects_reel_shorter_than_three_seconds(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "source.mp4"
            source_path.write_bytes(b"source")
            source = clipflow_app.VideoSource(
                id="source-test",
                path=source_path,
                name="source.mp4",
                duration=30,
                width=1920,
                height=1080,
                color_options=(),
            )
            with patch.dict(clipflow_app._sources, {"source-test": source}, clear=True):
                with self.assertRaises(clipflow_app.HTTPException) as raised:
                    clipflow_app.render_short(
                        clipflow_app.RenderRequest(
                            sourceId="source-test",
                            start=2,
                            end=4,
                            outputType="instagram_reel",
                        )
                    )
        self.assertIn("3 seconds", raised.exception.detail)


if __name__ == "__main__":
    unittest.main()
