import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from backend import app as clipflow_app


class YoutubeShortFormatTests(unittest.TestCase):
    def test_renders_youtube_short_as_high_quality_webm(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source_path = root / "source.mp4"
            source_path.write_bytes(b"source")
            (root / "logo.png").write_bytes(b"logo")
            output_dir = root / "shorts"
            output_dir.mkdir()
            source = clipflow_app.VideoSource(
                id="source-test",
                path=source_path,
                name="source.mp4",
                duration=240,
                width=1920,
                height=1080,
                color_options=(),
            )
            captured: dict[str, object] = {}

            def fake_ffmpeg(command: list[str], *_args: object) -> None:
                captured["command"] = command
                Path(command[-1]).write_bytes(b"rendered short")

            request = clipflow_app.RenderRequest(
                sourceId="source-test",
                start=50,
                end=70,
            )
            with (
                patch.dict(clipflow_app._sources, {"source-test": source}, clear=True),
                patch.dict(clipflow_app._rendered, {}, clear=True),
                patch.object(clipflow_app, "ROOT", root),
                patch.object(clipflow_app, "OUTPUT_DIR", output_dir),
                patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
                patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
            ):
                result = clipflow_app.render_short(request)
                rendered_path = clipflow_app._rendered[result["id"]]

            command = captured["command"]
            self.assertEqual(rendered_path.suffix, ".webm")
            self.assertEqual(command[-1], str(rendered_path))
            self.assertIn("libvpx-vp9", command)
            self.assertIn("libopus", command)
            self.assertIn("15", command)
            self.assertNotIn("-movflags", command)
            input_positions = [index for index, value in enumerate(command) if value == "-i"]
            duration_option = command.index("-t")
            self.assertAlmostEqual(float(command[command.index("-ss") + 1]), 50)
            self.assertAlmostEqual(float(command[duration_option + 1]), 20)
            self.assertGreater(duration_option, input_positions[-1] + 1)

    def test_uploads_webm_with_matching_youtube_mime_type(self) -> None:
        class UploadRequest:
            def next_chunk(self) -> tuple[None, dict[str, str]]:
                return None, {"id": "abcdefghijk"}

        class Videos:
            def insert(self, **kwargs: object) -> UploadRequest:
                media_arguments["insert"] = kwargs
                return UploadRequest()

        class Youtube:
            def videos(self) -> Videos:
                return Videos()

        with tempfile.TemporaryDirectory() as directory:
            rendered_path = Path(directory) / "short.webm"
            rendered_path.write_bytes(b"rendered short")
            media_arguments: dict[str, object] = {}

            def fake_media_file_upload(*args: object, **kwargs: object) -> object:
                media_arguments.update(kwargs)
                media_arguments["path"] = args[0]
                return object()

            scheduled_publish_at = datetime.now(timezone.utc) + timedelta(days=1)
            with (
                patch.dict(clipflow_app._rendered, {"rendered-test": rendered_path}, clear=True),
                patch.object(clipflow_app, "_google_credentials", return_value=object()),
                patch.object(clipflow_app, "build", return_value=Youtube()),
                patch.object(clipflow_app, "MediaFileUpload", side_effect=fake_media_file_upload),
                patch.object(clipflow_app, "_record_uploaded_short"),
            ):
                for publish_at, expected_privacy in (
                    (None, "public"),
                    (scheduled_publish_at, "private"),
                ):
                    response = clipflow_app.upload_short(
                        clipflow_app.YoutubeUploadRequest(
                            renderedId="rendered-test",
                            title="Test Short",
                            publishAt=publish_at,
                        )
                    )
                    body = media_arguments["insert"]["body"]
                    self.assertEqual(body["status"]["privacyStatus"], expected_privacy)
                    if publish_at is not None:
                        self.assertEqual(body["status"]["publishAt"], publish_at.isoformat().replace("+00:00", "Z"))
                    else:
                        self.assertNotIn("publishAt", body["status"])
                    self.assertEqual(response["videoId"], "abcdefghijk")

            self.assertEqual(media_arguments["path"], str(rendered_path))
            self.assertEqual(media_arguments["mimetype"], "video/webm")
            insert_arguments = media_arguments["insert"]
            self.assertEqual(insert_arguments["part"], "snippet,status,localizations")
            body = insert_arguments["body"]
            self.assertEqual(body["snippet"]["defaultLanguage"], "en-IN")
            self.assertEqual(body["snippet"]["categoryId"], clipflow_app.YOUTUBE_UPLOAD_DEFAULTS["category_id"])
            self.assertIn("Grand Theft Auto VI", body["snippet"]["tags"])
            self.assertEqual(
                body["localizations"]["en-IN"],
                {"title": "Test Short", "description": ""},
            )
            self.assertNotIn("defaultAudioLanguage", body["snippet"])
            self.assertNotIn("recordingDetails", body)


if __name__ == "__main__":
    unittest.main()
