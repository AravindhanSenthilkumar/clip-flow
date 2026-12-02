import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient

from backend.app import (
    AiMetadataRequest,
    VideoSegment,
    VideoSource,
    _parse_ai_metadata,
    _sample_storyboard_timestamps,
    _sources,
    app,
)


class TestAiMetadata(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_parse_ai_metadata_standard_format(self):
        sample_text = """
TITLE: Epic Gameplay Highlights #shorts
DESCRIPTION: Watch this crazy sequence! Subscribe for more daily gaming videos.
TAGS: gta, gameplay, gaming, viral, shorts
CAPTION: Check out this intense moment! Follow for more #gaming #viral #reels
"""
        result = _parse_ai_metadata(sample_text)
        self.assertEqual(result["title"], "Epic Gameplay Highlights #shorts")
        self.assertIn("Watch this crazy sequence!", result["description"])
        self.assertEqual(result["tags"], "gta, gameplay, gaming, viral, shorts")
        self.assertIn("Check out this intense moment!", result["caption"])

    def test_parse_ai_metadata_markdown_bold_format(self):
        sample_text = """
**TITLE:** Insane Speedrun Record!
**DESCRIPTION:**
World record achieved in record time.
Subscribe now!
**TAGS:** speedrun, gaming, record
**CAPTION:**
Can you believe this time?
Follow for more content! #speedrun
"""
        result = _parse_ai_metadata(sample_text)
        self.assertEqual(result["title"], "Insane Speedrun Record!")
        self.assertIn("World record achieved", result["description"])
        self.assertEqual(result["tags"], "speedrun, gaming, record")
        self.assertIn("Can you believe this time?", result["caption"])

    def test_parse_ai_metadata_json_format(self):
        sample_json = """```json
{
  "title": "JSON Generated Short Title",
  "description": "JSON Description with CTA",
  "tags": "json, test, tags",
  "caption": "JSON Reel Caption #test"
}
```"""
        result = _parse_ai_metadata(sample_json)
        self.assertEqual(result["title"], "JSON Generated Short Title")
        self.assertEqual(result["description"], "JSON Description with CTA")
        self.assertEqual(result["tags"], "json, test, tags")
        self.assertEqual(result["caption"], "JSON Reel Caption #test")

    def test_parse_ai_metadata_200_plus_words(self):
        long_desc = " ".join([f"detail_word_{i}" for i in range(220)])
        long_caption = " ".join([f"caption_word_{i}" for i in range(210)])
        sample_text = f"""
TITLE: Unbelievable Pro Play in Seconds!

DESCRIPTION:
Get ready for an insane breakdown! {long_desc}
Make sure to smash that Subscribe button for daily gaming highlights!

TAGS: gaming, viral, shorts, proplay, highlights

CAPTION:
You won't believe what happened next! {long_caption}
Drop your thoughts in the comments below and follow @clipflow for more! #gaming #viral #reels
"""
        result = _parse_ai_metadata(sample_text)
        self.assertEqual(result["title"], "Unbelievable Pro Play in Seconds!")
        self.assertGreaterEqual(len(result["description"].split()), 220)
        self.assertGreaterEqual(len(result["caption"].split()), 210)
        self.assertIn("gaming, viral, shorts", result["tags"])

    def test_parse_ai_metadata_bullet_points_and_emojis(self):
        desc_para1 = (
            "Get ready for an absolutely insane sequence that completely flipped the momentum of the entire match! "
            "In this highlight, watch closely as quick reflexes, tactical positioning, and rapid decision-making turn a "
            "guaranteed defeat into an epic, jaw-dropping victory that left every single spectator completely speechless."
        )
        desc_points = (
            "• 🎯 Split-second reaction timing under extreme pressure\n"
            "• 💥 Flawless execution across multiple consecutive targets in real time\n"
            "• 🚀 Strategic maneuver that outsmarted the entire opposing defense\n"
            "• ⚡ Game-changing turnaround that sealed the victory in record time\n"
            "• 🔥 Exceptional clutch mechanics that showcase masterclass short-form gameplay"
        )
        desc_cta = (
            "Did you expect that finish or would you have played it differently? Drop your hot takes in the comments below! "
            "Don't forget to smash like and Subscribe to Clipflow for daily viral gaming shorts! 🔔👇"
        )
        desc_tags = "#Shorts #Viral #Gaming #Trending #EpicMoments #GTA #GamingCommunity #Highlights #ViralGaming"

        cap_para1 = (
            "You will not believe what just happened in this round! We were down to the wire with zero room for error, "
            "and somehow this unbelievable play took place right before our eyes. The energy, the adrenaline, and the "
            "precision here are simply unmatched across competitive gaming."
        )
        cap_points = (
            "• ✨ Masterclass in clutch positioning and spatial awareness\n"
            "• 👀 Unbelievable accuracy when it mattered most to seal the round\n"
            "• 🎮 Instant viral classic play that will go down in the record books\n"
            "• ⚡ Pure gaming perfection under maximum pressure\n"
            "• 🚀 High-octane action from start to finish"
        )
        cap_cta = (
            "Tag a friend who needs to see this insane play right now! Would you have pulled this off? Let us know in the "
            "comments below! ✨ Follow @clipflow for daily high-octane clips and gaming highlights! 👇"
        )
        cap_tags = "#reels #viralreels #trendingreels #fyp #explorepage #gamingreels #viral #instadaily #gamingcommunity"

        sample_text = f"""
TITLE: 🔥 Unbelievable Ending You Can't Miss! #Shorts

DESCRIPTION:
🔥 {desc_para1}

{desc_points}

{desc_cta}

{desc_tags}

TAGS: gaming, viral, shorts, proplay, highlights

CAPTION:
😱 {cap_para1}

{cap_points}

{cap_cta}

{cap_tags}
"""
        result = _parse_ai_metadata(sample_text)
        self.assertIn("🔥", result["title"])
        self.assertIn("🎯", result["description"])
        self.assertIn("#Shorts #Viral", result["description"])
        self.assertIn("• 💥", result["description"])
        self.assertIn("😱", result["caption"])
        self.assertIn("#reels #viralreels", result["caption"])
        self.assertGreaterEqual(len(result["description"].split()), 140)
        self.assertLessEqual(len(result["description"].split()), 200)
        self.assertGreaterEqual(len(result["caption"].split()), 140)
        self.assertLessEqual(len(result["caption"].split()), 200)

    def test_endpoint_missing_source_returns_404(self):
        response = self.client.post(
            "/api/ai/metadata",
            json={
                "sourceId": "nonexistent_source_id",
                "start": 0.0,
                "end": 10.0,
                "clipType": "short",
            },
        )
        self.assertEqual(response.status_code, 404)
        self.assertIn("This source is no longer available", response.json()["detail"])

    def test_endpoint_invalid_range_returns_422(self):
        fake_id = "test_source_id"
        fake_path = Path("/tmp/fake_test_source.mp4")
        fake_path.touch()
        _sources[fake_id] = VideoSource(
            id=fake_id,
            path=fake_path,
            name="fake.mp4",
            duration=30.0,
            width=1920,
            height=1080,
            color_options=(),
        )
        try:
            response = self.client.post(
                "/api/ai/metadata",
                json={
                    "sourceId": fake_id,
                    "start": 20.0,
                    "end": 10.0,
                    "clipType": "short",
                },
            )
            self.assertEqual(response.status_code, 422)
        finally:
            _sources.pop(fake_id, None)
            fake_path.unlink(missing_ok=True)

    @patch("subprocess.run")
    @patch("backend.app.genai.Client")
    def test_endpoint_success_youtube_short(self, mock_genai_client_class, mock_run):
        fake_id = "test_source_ai_success"
        fake_path = Path("/tmp/fake_test_source_ai.mp4")
        fake_path.touch()
        _sources[fake_id] = VideoSource(
            id=fake_id,
            path=fake_path,
            name="fake.mp4",
            duration=60.0,
            width=1920,
            height=1080,
            color_options=(),
        )

        def mock_subprocess(cmd, *args, **kwargs):
            # Write a dummy grid file so stat().st_size > 0
            grid_file = cmd[-1]
            Path(grid_file).write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 100)
            return MagicMock(returncode=0)

        mock_run.side_effect = mock_subprocess

        mock_client = MagicMock()
        mock_genai_client_class.return_value = mock_client
        mock_upload = MagicMock()
        mock_upload.name = "files/test1234"
        mock_client.files.upload.return_value = mock_upload

        mock_response = MagicMock()
        mock_response.text = """
TITLE: Viral AI Short Title #shorts
DESCRIPTION: Best video ever! Subscribe!
TAGS: viral, ai, short
CAPTION: Instagram caption here #viral
"""
        mock_client.models.generate_content.return_value = mock_response

        try:
            response = self.client.post(
                "/api/ai/metadata",
                json={
                    "sourceId": fake_id,
                    "start": 5.0,
                    "end": 25.0,
                    "clipType": "short",
                },
            )
            self.assertEqual(response.status_code, 200)
            data = response.json()
            self.assertEqual(data["title"], "Viral AI Short Title #gta6")
            self.assertEqual(data["description"], "Best video ever! Subscribe!")
            self.assertEqual(data["tags"], "viral, ai, short")
            self.assertEqual(data["caption"], "Instagram caption here #viral")

            # Verify Gemini cleanup was called
            mock_client.files.delete.assert_called_once_with(name="files/test1234")
        finally:
            _sources.pop(fake_id, None)
            fake_path.unlink(missing_ok=True)

    @patch("subprocess.run")
    @patch("backend.app.genai.Client")
    def test_endpoint_gemini_error_returns_502(self, mock_genai_client_class, mock_run):
        fake_id = "test_source_ai_error"
        fake_path = Path("/tmp/fake_test_source_error.mp4")
        fake_path.touch()
        _sources[fake_id] = VideoSource(
            id=fake_id,
            path=fake_path,
            name="fake.mp4",
            duration=60.0,
            width=1920,
            height=1080,
            color_options=(),
        )

        def mock_subprocess(cmd, *args, **kwargs):
            grid_file = cmd[-1]
            Path(grid_file).write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 100)
            return MagicMock(returncode=0)

        mock_run.side_effect = mock_subprocess

        mock_client = MagicMock()
        mock_genai_client_class.return_value = mock_client
        mock_upload = MagicMock()
        mock_upload.name = "files/test_err"
        mock_client.files.upload.return_value = mock_upload
        mock_client.models.generate_content.side_effect = RuntimeError("API Quota exceeded")

        try:
            response = self.client.post(
                "/api/ai/metadata",
                json={
                    "sourceId": fake_id,
                    "start": 0.0,
                    "end": 15.0,
                    "clipType": "reel",
                },
            )
            self.assertEqual(response.status_code, 502)
            self.assertIn("AI metadata generation failed", response.json()["detail"])
            # Ensure delete was attempted even on error
            mock_client.files.delete.assert_called_once_with(name="files/test_err")
        finally:
            _sources.pop(fake_id, None)
            fake_path.unlink(missing_ok=True)

    @patch("subprocess.run")
    @patch("backend.app.genai.Client")
    def test_endpoint_clamps_51_tags_to_at_most_20(self, mock_genai_client_class, mock_run):
        fake_id = "test_source_many_tags"
        fake_path = Path("/tmp/fake_test_source_many_tags.mp4")
        fake_path.touch()
        _sources[fake_id] = VideoSource(
            id=fake_id,
            path=fake_path,
            name="fake.mp4",
            duration=60.0,
            width=1920,
            height=1080,
            color_options=(),
        )

        def mock_subprocess(cmd, *args, **kwargs):
            grid_file = cmd[-1]
            Path(grid_file).write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 100)
            return MagicMock(returncode=0)

        mock_run.side_effect = mock_subprocess

        mock_client = MagicMock()
        mock_genai_client_class.return_value = mock_client
        mock_upload = MagicMock()
        mock_upload.name = "files/test_tags"
        mock_client.files.upload.return_value = mock_upload

        fifty_one_tags = ", ".join(f"tag{i}" for i in range(1, 52))
        mock_response = MagicMock()
        mock_response.text = f"""
TITLE: Test Title
DESCRIPTION: Test Description
TAGS: {fifty_one_tags}
CAPTION: Test Caption
"""
        mock_client.models.generate_content.return_value = mock_response

        try:
            response = self.client.post(
                "/api/ai/metadata",
                json={
                    "sourceId": fake_id,
                    "start": 0.0,
                    "end": 10.0,
                    "clipType": "short",
                },
            )
            self.assertEqual(response.status_code, 200)
            data = response.json()
            tags_returned = [t.strip() for t in data["tags"].split(",") if t.strip()]
            self.assertLessEqual(len(tags_returned), 20)
            self.assertEqual(tags_returned[0], "tag1")
        finally:
            _sources.pop(fake_id, None)
            fake_path.unlink(missing_ok=True)

    def test_sample_storyboard_timestamps_multi_segment(self):
        segs = [VideoSegment(start=10.0, end=20.0), VideoSegment(start=100.0, end=130.0)]
        timestamps = _sample_storyboard_timestamps(segs, source_duration=200.0, target_samples=24)
        self.assertEqual(len(timestamps), 24)
        self.assertTrue(all(
            (10.0 <= t <= 20.0) or (100.0 <= t <= 130.0)
            for t in timestamps
        ))
        first_seg_count = sum(1 for t in timestamps if t <= 20.0)
        second_seg_count = sum(1 for t in timestamps if t >= 100.0)
        self.assertEqual(first_seg_count, 6)
        self.assertEqual(second_seg_count, 18)


if __name__ == "__main__":
    unittest.main()
