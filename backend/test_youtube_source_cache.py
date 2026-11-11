import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import app as clipflow_app


class YoutubeSourceCacheTests(unittest.TestCase):
    def test_extracts_video_id_from_supported_youtube_url_forms(self) -> None:
        video_id = "abcdefghijk"
        urls = [
            f"https://www.youtube.com/watch?v={video_id}",
            f"https://youtu.be/{video_id}?feature=share",
            f"https://youtube.com/shorts/{video_id}",
            f"https://m.youtube.com/embed/{video_id}",
        ]
        for url in urls:
            with self.subTest(url=url):
                self.assertEqual(clipflow_app._youtube_video_id(url), video_id)

    def test_reuses_cached_youtube_download_even_after_registry_restart(self) -> None:
        video_id = "abcdefghijk"
        download_calls: list[str] = []

        class FakeYoutubeDL:
            def __init__(self, options: dict[str, object]) -> None:
                self.options = options

            def __enter__(self) -> "FakeYoutubeDL":
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def download(self, urls: list[str]) -> None:
                download_calls.extend(urls)
                template = str(self.options["outtmpl"])
                Path(template.replace("%(ext)s", "mp4")).write_bytes(b"downloaded video")

        with tempfile.TemporaryDirectory() as directory:
            source_dir = Path(directory)

            def register_source(path: Path, name: str) -> clipflow_app.VideoSource:
                source = clipflow_app.VideoSource(
                    id=f"source-{len(clipflow_app._sources) + 1}",
                    path=path,
                    name=name,
                    duration=30,
                    width=1920,
                    height=1080,
                    color_options=(),
                )
                clipflow_app._sources[source.id] = source
                return source

            with (
                patch.object(clipflow_app, "SOURCE_DIR", source_dir),
                patch.dict(clipflow_app._sources, {}, clear=True),
                patch.dict(clipflow_app._youtube_sources, {}, clear=True),
                patch.object(clipflow_app, "_register_source", side_effect=register_source),
                patch.object(clipflow_app.yt_dlp, "YoutubeDL", FakeYoutubeDL),
            ):
                first = clipflow_app.download_youtube_source(
                    clipflow_app.YoutubeSourceRequest(
                        url=f"https://www.youtube.com/watch?v={video_id}",
                        rights_confirmed=True,
                    )
                )
                self.assertEqual(len(download_calls), 1)

                clipflow_app._sources.clear()
                clipflow_app._youtube_sources.clear()
                reused = clipflow_app.download_youtube_source(
                    clipflow_app.YoutubeSourceRequest(
                        url=f"https://youtu.be/{video_id}",
                        rights_confirmed=True,
                    )
                )

                self.assertEqual(len(download_calls), 1)
                self.assertEqual(reused["name"], first["name"])
                self.assertEqual(reused["duration"], first["duration"])
                self.assertTrue(Path(clipflow_app._sources[reused["id"]].path).is_file())


if __name__ == "__main__":
    unittest.main()
