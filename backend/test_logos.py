from __future__ import annotations

import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from backend import app as clipflow_app


def _make_png_bytes(width: int = 64, height: int = 64, transparent: bool = True) -> bytes:
    buf = io.BytesIO()
    if transparent:
        img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        for x in range(width // 4, 3 * width // 4):
            for y in range(height // 4, 3 * height // 4):
                img.putpixel((x, y), (201, 239, 116, 255))
        img.save(buf, format="PNG")
    else:
        Image.new("RGB", (width, height), (220, 90, 40)).save(buf, format="JPEG")
    return buf.getvalue()


class LogoTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.temp_path = Path(self.temp_dir.name)
        self.project_root = self.temp_path / "project"
        self.project_root.mkdir()
        self.backend_root = self.project_root / "backend"
        self.backend_root.mkdir()
        self.project_logo_dir = self.project_root / "logo"
        self.project_logo_dir.mkdir()
        self.logo_cache_dir = self.temp_path / "logos_data"
        self.logo_cache_dir.mkdir()
        self.sub_tmp = self.temp_path / "sub_tmp"
        self.sub_tmp.mkdir()
        self.shorts_dir = self.temp_path / "shorts"
        self.shorts_dir.mkdir()

        (self.project_logo_dir / "logo.png").write_bytes(_make_png_bytes(120, 120, transparent=True))
        (self.project_logo_dir / "Jason_and_Lucia_17.jpg").write_bytes(_make_png_bytes(1920, 1080, transparent=False))
        (self.project_logo_dir / "Screenshot 2026\u202fAM.png").write_bytes(_make_png_bytes(300, 200, transparent=True))

        self.source_path = self.temp_path / "source.mp4"
        self.source_path.write_bytes(b"mock source")
        self.source = clipflow_app.VideoSource(
            id="src-logo-1",
            path=self.source_path,
            name="source.mp4",
            duration=60.0,
            width=1920,
            height=1080,
            color_options=(),
        )
        self.client = TestClient(clipflow_app.app)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_discovers_project_logo_folder_formats_4k_photo_and_uploads(self) -> None:
        with (
            patch.object(clipflow_app, "ROOT", self.backend_root),
            patch.object(clipflow_app, "LOGO_DIR", self.logo_cache_dir),
        ):
            resp = self.client.get("/api/logos")
            self.assertEqual(resp.status_code, 200)
            data = resp.json()
            self.assertEqual(data["defaultLogoId"], "default-logo")
            names = {item["name"]: item for item in data["logos"]}
            self.assertIn("logo.png", names)
            self.assertIn("Jason_and_Lucia_17.jpg", names)
            self.assertIn("Screenshot 2026\u202fAM.png", names)

            wide_item = names["Jason_and_Lucia_17.jpg"]
            formatted_resp = self.client.get(wide_item["url"])
            self.assertEqual(formatted_resp.status_code, 200)
            self.assertEqual(formatted_resp.headers["content-type"], "image/png")
            with Image.open(io.BytesIO(formatted_resp.content)) as formatted_img:
                self.assertEqual(formatted_img.size, (160, 160))
                self.assertEqual(formatted_img.mode, "RGBA")
                self.assertEqual(formatted_img.getpixel((0, 0))[3], 0)

            custom_bytes = _make_png_bytes(80, 80, transparent=True)
            upload_resp = self.client.post(
                "/api/logos/upload",
                files={"file": ("brand-mark.png", custom_bytes, "image/png")},
            )
            self.assertEqual(upload_resp.status_code, 200)
            uploaded = upload_resp.json()
            self.assertEqual(uploaded["name"], "brand-mark.png")
            self.assertTrue((self.project_logo_dir / "brand-mark.png").is_file())

            raw_resp = self.client.get(uploaded["rawUrl"])
            self.assertEqual(raw_resp.status_code, 200)
            self.assertEqual(raw_resp.content, custom_bytes)

            self.assertEqual(self.client.delete("/api/logos/default-logo").status_code, 400)
            del_custom = self.client.delete(f"/api/logos/{uploaded['id']}")
            self.assertEqual(del_custom.status_code, 200)
            self.assertFalse((self.project_logo_dir / "brand-mark.png").exists())

    def test_upload_rejects_corrupted_image_and_bad_extension(self) -> None:
        with (
            patch.object(clipflow_app, "ROOT", self.backend_root),
            patch.object(clipflow_app, "LOGO_DIR", self.logo_cache_dir),
        ):
            bad_ext = self.client.post(
                "/api/logos/upload",
                files={"file": ("logo.svg", b"<svg></svg>", "image/svg+xml")},
            )
            self.assertEqual(bad_ext.status_code, 415)

            corrupt_png = self.client.post(
                "/api/logos/upload",
                files={"file": ("fake.png", b"not actually a png image", "image/png")},
            )
            self.assertEqual(corrupt_png.status_code, 422)

    def test_render_auto_resizes_selected_folder_logo_and_cleans_up(self) -> None:
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            for idx, token in enumerate(command):
                if token == "-i" and "logo_" in command[idx + 1]:
                    with Image.open(command[idx + 1]) as prepared:
                        captured["prepared_size"] = prepared.size
                        captured["prepared_mode"] = prepared.mode
            Path(command[-1]).write_bytes(b"rendered")

        with (
            patch.dict(clipflow_app._sources, {"src-logo-1": self.source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.backend_root),
            patch.object(clipflow_app, "LOGO_DIR", self.logo_cache_dir),
            patch.object(clipflow_app, "SUBTITLES_TMP_DIR", self.sub_tmp),
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            wide_id = clipflow_app._folder_logo_id("Jason_and_Lucia_17.jpg")
            req_wide = clipflow_app.RenderRequest(
                sourceId="src-logo-1",
                start=0,
                end=10,
                aspectRatio="9:16",
                logoMode="custom",
                logoId=wide_id,
            )
            clipflow_app.render_short(req_wide)
            self.assertEqual(captured["prepared_size"], (120, 120))
            self.assertEqual(captured["prepared_mode"], "RGBA")
            self.assertEqual(list(self.sub_tmp.glob("logo_*.png")), [])

            req_landscape = clipflow_app.RenderRequest(
                sourceId="src-logo-1",
                start=0,
                end=10,
                aspectRatio="16:9",
                logoMode="custom",
                logoId=wide_id,
            )
            clipflow_app.render_short(req_landscape)
            self.assertEqual(captured["prepared_size"], (48, 48))
            self.assertEqual(captured["prepared_mode"], "RGBA")
            self.assertEqual(list(self.sub_tmp.glob("logo_*.png")), [])

            req_none = clipflow_app.RenderRequest(
                sourceId="src-logo-1",
                start=0,
                end=10,
                logoMode="none",
            )
            clipflow_app.render_short(req_none)
            self.assertNotIn("overlay=40:40", " ".join(captured["command"]))

            req_missing = clipflow_app.RenderRequest(
                sourceId="src-logo-1",
                start=0,
                end=10,
                logoMode="custom",
                logoId="folder-0000000000000000",
            )
            with self.assertRaises(clipflow_app.HTTPException) as ctx:
                clipflow_app.render_short(req_missing)
            self.assertEqual(ctx.exception.status_code, 404)

    def test_hdr10_logo_conversion_discovery_and_10bit_vp9_render(self) -> None:
        hdr_logo_path = self.project_logo_dir / "logo-2.png"
        clipflow_app.convert_logo_to_hdr10(self.project_logo_dir / "logo.png", hdr_logo_path)
        self.assertTrue(clipflow_app._is_hdr10_png(hdr_logo_path))

        hdr_source = clipflow_app.VideoSource(
            id="src-hdr-1",
            path=self.source_path,
            name="hdr_source.webm",
            duration=60.0,
            width=3840,
            height=2160,
            color_options=(
                "-color_primaries", "bt2020",
                "-color_trc", "smpte2084",
                "-colorspace", "bt2020nc",
                "-color_range", "tv",
            ),
        )
        captured: dict[str, object] = {}

        def fake_ffmpeg(command: list[str], *_args: object) -> None:
            captured["command"] = command
            Path(command[-1]).write_bytes(b"rendered hdr10")

        with (
            patch.dict(clipflow_app._sources, {"src-hdr-1": hdr_source}, clear=True),
            patch.dict(clipflow_app._rendered, {}, clear=True),
            patch.object(clipflow_app, "ROOT", self.backend_root),
            patch.object(clipflow_app, "LOGO_DIR", self.logo_cache_dir),
            patch.object(clipflow_app, "SUBTITLES_TMP_DIR", self.sub_tmp),
            patch.object(clipflow_app, "OUTPUT_DIR", self.shorts_dir),
            patch.object(clipflow_app, "_ffmpeg_path", return_value="ffmpeg"),
            patch.object(clipflow_app, "_run_ffmpeg", side_effect=fake_ffmpeg),
        ):
            list_resp = self.client.get("/api/logos")
            self.assertEqual(list_resp.status_code, 200)
            logos_by_name = {item["name"]: item for item in list_resp.json()["logos"]}
            self.assertIn("logo-2.png", logos_by_name)
            self.assertTrue(logos_by_name["logo-2.png"]["isHdr10"])
            self.assertFalse(logos_by_name["logo.png"]["isHdr10"])

            # Formatted thumbnail converts HDR10 PQ to SDR 8-bit PNG without crashing
            thumb_resp = self.client.get(logos_by_name["logo-2.png"]["url"])
            self.assertEqual(thumb_resp.status_code, 200)
            with Image.open(io.BytesIO(thumb_resp.content)) as thumb_img:
                self.assertEqual(thumb_img.size, (160, 160))
                self.assertEqual(thumb_img.mode, "RGBA")

            hdr_logo_id = logos_by_name["logo-2.png"]["id"]
            req = clipflow_app.RenderRequest(
                sourceId="src-hdr-1",
                start=0,
                end=10,
                aspectRatio="16:9",
                logoMode="custom",
                logoId=hdr_logo_id,
            )
            clipflow_app.render_short(req)
            cmd_joined = " ".join(captured["command"])
            self.assertIn("out_color_matrix=bt2020:out_range=tv,format=yuva420p10le", cmd_joined)
            self.assertIn("overlay=80:80:format=yuv420p10", cmd_joined)
            self.assertIn("-profile:v 2", cmd_joined)
            self.assertIn("-pix_fmt yuv420p10le", cmd_joined)
            self.assertIn(str(hdr_logo_path), cmd_joined)


if __name__ == "__main__":
    unittest.main()
