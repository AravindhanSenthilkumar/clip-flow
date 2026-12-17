from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.app import app, OUTPUT_DIR, REEL_DIR, INSTAGRAM_REEL_DIR, _rendered, _sanitize_filename


class TestLocalExport(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        self.temp_dir = tempfile.TemporaryDirectory()
        self.temp_path = Path(self.temp_dir.name)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_sanitize_filename(self):
        self.assertEqual(_sanitize_filename("GTA 6: Crazy Drift? <Stunt>"), "GTA 6 Crazy Drift Stunt")
        self.assertEqual(_sanitize_filename("  Video / Test \\ Name  "), "Video Test Name")
        self.assertEqual(_sanitize_filename(""), "")

    def test_export_save_local_shorts(self):
        # Create a mock rendered video file
        dummy_video = OUTPUT_DIR / "test_rendered_short_12345.webm"
        dummy_video.write_bytes(b"dummy_short_video_content")
        _rendered["test_rendered_short_12345"] = dummy_video

        try:
            payload = {
                "shorts": [
                    {
                        "id": 1,
                        "renderedId": "test_rendered_short_12345",
                        "title": "GTA 6 Insane Drift Stunt",
                        "description": "Watch this insane drift in Vice City!",
                        "tags": "gta6, drift, gaming",
                        "publishAt": "2026-11-26T14:00:00Z",
                        "segments": [{"start": 10.0, "end": 20.0}, {"start": 40.0, "end": 70.0}],
                    }
                ],
                "reels": []
            }
            response = self.client.post("/api/export/save-local", json=payload)
            self.assertEqual(response.status_code, 200)
            data = response.json()
            self.assertTrue(data["success"])
            self.assertEqual(len(data["savedShorts"]), 1)

            saved_item = data["savedShorts"][0]
            self.assertEqual(saved_item["videoFileName"], "GTA 6 Insane Drift Stunt.webm")
            self.assertEqual(saved_item["txtFileName"], "GTA 6 Insane Drift Stunt.txt")
            self.assertFalse(saved_item["alreadyPresent"])

            # Check that only ONE video file exists on disk (UUID file was moved, not duplicated)
            target_vid = OUTPUT_DIR / "GTA 6 Insane Drift Stunt.webm"
            target_txt = OUTPUT_DIR / "GTA 6 Insane Drift Stunt.txt"
            self.assertFalse(dummy_video.exists())
            self.assertTrue(target_vid.is_file())
            self.assertTrue(target_txt.is_file())
            self.assertEqual(target_vid.read_bytes(), b"dummy_short_video_content")

            # Re-saving the same rendered clip should recognize the file is already present
            second_resp = self.client.post("/api/export/save-local", json=payload)
            self.assertEqual(second_resp.status_code, 200)
            second_data = second_resp.json()
            self.assertTrue(second_data["savedShorts"][0]["alreadyPresent"])
            self.assertTrue(target_vid.is_file())
            self.assertFalse(dummy_video.exists())

            txt_content = target_txt.read_text(encoding="utf-8")
            self.assertIn("TITLE:", txt_content)
            self.assertIn("GTA 6 Insane Drift Stunt", txt_content)
            self.assertIn("DESCRIPTION:", txt_content)
            self.assertIn("Watch this insane drift in Vice City!", txt_content)
            self.assertIn("TAGS:", txt_content)
            self.assertIn("gta6, drift, gaming", txt_content)
            self.assertIn("PUBLISHED / SCHEDULED DATE:", txt_content)
            self.assertIn("2026-11-26T14:00:00Z", txt_content)
            self.assertIn("00:10 - 00:20, 00:40 - 01:10 (Total: 40.0s)", txt_content)
        finally:
            if dummy_video.is_file():
                dummy_video.unlink()
            if (OUTPUT_DIR / "GTA 6 Insane Drift Stunt.webm").is_file():
                (OUTPUT_DIR / "GTA 6 Insane Drift Stunt.webm").unlink()
            if (OUTPUT_DIR / "GTA 6 Insane Drift Stunt.txt").is_file():
                (OUTPUT_DIR / "GTA 6 Insane Drift Stunt.txt").unlink()

    def test_export_save_local_reels(self):
        # Create a mock rendered reel file
        dummy_reel = INSTAGRAM_REEL_DIR / "test_rendered_reel_9999.mp4"
        dummy_reel.write_bytes(b"dummy_reel_video_content")
        _rendered["test_rendered_reel_9999"] = dummy_reel

        try:
            payload = {
                "shorts": [],
                "reels": [
                    {
                        "id": 1,
                        "renderedId": "test_rendered_reel_9999",
                        "caption": "Sunset cruise through Vice City streets!\n#gta6 #reels",
                        "shareToFeed": True,
                        "segments": [{"start": 5.0, "end": 15.0}],
                    }
                ]
            }
            response = self.client.post("/api/export/save-local", json=payload)
            self.assertEqual(response.status_code, 200)
            data = response.json()
            self.assertTrue(data["success"])
            self.assertEqual(len(data["savedReels"]), 1)

            saved_item = data["savedReels"][0]
            self.assertEqual(saved_item["videoFileName"], "Sunset cruise through Vice City streets!.mp4")
            self.assertEqual(saved_item["txtFileName"], "Sunset cruise through Vice City streets!.txt")
            self.assertFalse(saved_item["alreadyPresent"])

            # Check that a single copy lives in REEL_DIR with zero duplicates in INSTAGRAM_REEL_DIR
            target_vid = REEL_DIR / "Sunset cruise through Vice City streets!.mp4"
            target_txt = REEL_DIR / "Sunset cruise through Vice City streets!.txt"
            self.assertFalse(dummy_reel.exists())
            self.assertFalse((INSTAGRAM_REEL_DIR / "Sunset cruise through Vice City streets!.mp4").exists())
            self.assertTrue(target_vid.is_file())
            self.assertTrue(target_txt.is_file())
            self.assertEqual(target_vid.read_bytes(), b"dummy_reel_video_content")

            txt_content = target_txt.read_text(encoding="utf-8")
            self.assertIn("CAPTION:", txt_content)
            self.assertIn("Sunset cruise through Vice City streets!", txt_content)
            self.assertIn("SHARE TO FEED:", txt_content)
            self.assertIn("Yes — share to feed", txt_content)
            self.assertIn("00:05 - 00:15 (Total: 10.0s)", txt_content)

            # Re-saving reuses the existing REEL_DIR file without duplicating
            second_resp = self.client.post("/api/export/save-local", json=payload)
            self.assertEqual(second_resp.status_code, 200)
            self.assertTrue(second_resp.json()["savedReels"][0]["alreadyPresent"])
        finally:
            if dummy_reel.is_file():
                dummy_reel.unlink()
            for folder in [REEL_DIR, INSTAGRAM_REEL_DIR]:
                v = folder / "Sunset cruise through Vice City streets!.mp4"
                t = folder / "Sunset cruise through Vice City streets!.txt"
                if v.is_file():
                    v.unlink()
                if t.is_file():
                    t.unlink()

    def test_export_duplicate_title_handling(self):
        dummy_v1 = OUTPUT_DIR / "v1.webm"
        dummy_v2 = OUTPUT_DIR / "v2.webm"
        dummy_v1.write_bytes(b"vid1")
        dummy_v2.write_bytes(b"vid2")
        _rendered["v1"] = dummy_v1
        _rendered["v2"] = dummy_v2

        try:
            payload = {
                "shorts": [
                    {"id": 1, "renderedId": "v1", "title": "Identical Title", "description": "desc1"},
                    {"id": 2, "renderedId": "v2", "title": "Identical Title", "description": "desc2"},
                ],
                "reels": []
            }
            response = self.client.post("/api/export/save-local", json=payload)
            self.assertEqual(response.status_code, 200)
            data = response.json()
            shorts = data["savedShorts"]
            self.assertEqual(shorts[0]["videoFileName"], "Identical Title.webm")
            self.assertEqual(shorts[0]["txtFileName"], "Identical Title.txt")
            self.assertEqual(shorts[1]["videoFileName"], "Identical Title (2).webm")
            self.assertEqual(shorts[1]["txtFileName"], "Identical Title (2).txt")
        finally:
            for name in ["v1.webm", "v2.webm", "Identical Title.webm", "Identical Title.txt", "Identical Title (2).webm", "Identical Title (2).txt"]:
                f = OUTPUT_DIR / name
                if f.is_file():
                    f.unlink()

    def test_open_folder_endpoint(self):
        with patch("backend.app.subprocess.Popen") as mock_popen:
            response = self.client.post("/api/export/open-folder", json={"folderType": "shorts"})
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.json()["opened"])
            mock_popen.assert_called_once()


if __name__ == "__main__":
    unittest.main()
