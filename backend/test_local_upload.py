from __future__ import annotations

import errno
import tempfile
import unittest
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import app as clipflow_app


DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])


class LocalUploadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.sources_dir = Path(self.temp_dir.name) / "sources"
        self.sources_dir.mkdir()
        self.client = TestClient(clipflow_app.app)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_raw_stream_upload_succeeds(self) -> None:
        def fake_register(path: Path, name: str) -> clipflow_app.VideoSource:
            return clipflow_app.VideoSource(
                id="src-raw-1",
                path=path,
                name=name,
                duration=30.0,
                width=1920,
                height=1080,
                color_options=(),
            )

        with (
            patch.object(clipflow_app, "SOURCE_DIR", self.sources_dir),
            patch.object(clipflow_app, "_register_source", side_effect=fake_register),
        ):
            response = self.client.post(
                "/api/sources/local",
                content=b"raw-video-bytes",
                headers={
                    "X-File-Name": "My%20Gameplay%20Clip.mp4",
                    "X-File-Size": str(len(b"raw-video-bytes")),
                    "Content-Type": "video/mp4",
                },
            )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["id"], "src-raw-1")
        self.assertEqual(body["name"], "My Gameplay Clip.mp4")
        saved_files = list(self.sources_dir.glob("*.mp4"))
        self.assertEqual(len(saved_files), 1)
        self.assertEqual(saved_files[0].read_bytes(), b"raw-video-bytes")

    def test_multipart_upload_still_supported(self) -> None:
        def fake_register(path: Path, name: str) -> clipflow_app.VideoSource:
            return clipflow_app.VideoSource(
                id="src-mp-1",
                path=path,
                name=name,
                duration=15.0,
                width=1080,
                height=1920,
                color_options=(),
            )

        with (
            patch.object(clipflow_app, "SOURCE_DIR", self.sources_dir),
            patch.object(clipflow_app, "_register_source", side_effect=fake_register),
        ):
            response = self.client.post(
                "/api/sources/local",
                files={"file": ("clip.mov", b"multipart-video-bytes", "video/quicktime")},
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["id"], "src-mp-1")

    def test_rejects_insufficient_disk_space_preflight(self) -> None:
        tiny_disk = DiskUsage(total=100 * 1024 ** 3, used=99 * 1024 ** 3, free=1 * 1024 ** 3)
        with (
            patch.object(clipflow_app, "SOURCE_DIR", self.sources_dir),
            patch("backend.app.shutil.disk_usage", return_value=tiny_disk),
        ):
            response = self.client.post(
                "/api/sources/local",
                content=b"abc",
                headers={
                    "X-File-Name": "huge.mp4",
                    "X-File-Size": str(5 * 1024 ** 3),
                    "Content-Type": "application/octet-stream",
                },
            )
        self.assertEqual(response.status_code, 507)
        self.assertIn("Not enough free disk space", response.json()["detail"])
        self.assertEqual(list(self.sources_dir.iterdir()), [])

    def test_enospc_mid_write_returns_507_and_cleans_partial_file(self) -> None:
        class EnospcWriter:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def write(self, _chunk: bytes) -> int:
                raise OSError(errno.ENOSPC, "No space left on device")

        low_disk = DiskUsage(total=100 * 1024 ** 3, used=100 * 1024 ** 3, free=512 * 1024 ** 2)
        with (
            patch.object(clipflow_app, "SOURCE_DIR", self.sources_dir),
            patch("backend.app.shutil.disk_usage", return_value=low_disk),
            patch.object(Path, "open", return_value=EnospcWriter()),
        ):
            response = self.client.post(
                "/api/sources/local",
                content=b"video-data",
                headers={
                    "X-File-Name": "video.mp4",
                    "X-File-Size": "10",
                    "Content-Type": "video/mp4",
                },
            )
        self.assertEqual(response.status_code, 507)
        self.assertIn("Not enough free disk space", response.json()["detail"])

    def test_empty_upload_returns_400(self) -> None:
        with patch.object(clipflow_app, "SOURCE_DIR", self.sources_dir):
            response = self.client.post(
                "/api/sources/local",
                content=b"",
                headers={
                    "X-File-Name": "empty.mp4",
                    "X-File-Size": "0",
                    "Content-Type": "video/mp4",
                },
            )
        self.assertEqual(response.status_code, 400)
        self.assertIn("empty", response.json()["detail"].lower())


if __name__ == "__main__":
    unittest.main()
