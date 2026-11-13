import json
import tempfile
import unittest
from contextlib import ExitStack, contextmanager
import os
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import HTTPException

from backend import app as clipflow_app


class InstagramPublishingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.root = Path(self.temporary_directory.name)
        self.reel_dir = self.root / "instagram-reels"
        self.reel_dir.mkdir()
        self.rendered_id = "a" * 32
        self.progress_id = "b" * 32
        self.video_path = self.reel_dir / f"{self.rendered_id}.mp4"
        self.video_path.write_bytes(b"rendered mp4 data")
        self.credentials_path = self.root / "instagram_api_token.txt"
        self.credentials_path.write_text(
            "Instagram account id: 17840000000000000\nGenerated token: test-token-value-with-sufficient-length\n",
            encoding="utf-8",
        )

    def _base_patches(self):
        return (
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.reel_dir),
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.credentials_path),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_NAME", "test-cloud"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_KEY", "test-api-key"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_SECRET", "test-api-secret"),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, {}, clear=True),
            patch.dict(clipflow_app._rendered, {self.rendered_id: self.video_path}, clear=True),
            patch.dict(clipflow_app._progress, {}, clear=True),
            patch.dict(clipflow_app._task_cancellations, {}, clear=True),
            patch.object(clipflow_app.time, "sleep"),
        )

    @contextmanager
    def _patched_environment(self):
        with ExitStack() as stack:
            for patcher in self._base_patches():
                stack.enter_context(patcher)
            yield stack

    def test_reads_labeled_credentials_and_restricts_file_permissions(self) -> None:
        with (
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.credentials_path),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, {}, clear=True),
        ):
            credentials = clipflow_app._read_instagram_credentials()

        self.assertEqual(
            credentials,
            ("17840000000000000", "test-token-value-with-sufficient-length"),
        )
        self.assertEqual(self.credentials_path.stat().st_mode & 0o077, 0)

    def test_reads_credentials_from_backend_environment(self) -> None:
        with (
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.root / "missing.txt"),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, {}, clear=True),
            patch.dict(os.environ, {
                "IG_ACCOUNT_ID": "17840000000000000",
                "IG_ACCESS_TOKEN": "test-token-value-with-sufficient-length",
            }),
        ):
            credentials = clipflow_app._read_instagram_credentials()

        self.assertEqual(
            credentials,
            ("17840000000000000", "test-token-value-with-sufficient-length"),
        )

    def test_reads_credentials_and_cloudinary_settings_from_json(self) -> None:
        config_path = self.root / "instagram_api_token.json"
        config_path.write_text(json.dumps({
            "instagram_config": {
                "account_id": "17840000000000000",
                "access_token": "test-token-value-with-sufficient-length",
                "api_version": "v27.0",
            },
            "cloudinary_config": {
                "cloud_name": "test-cloud",
                "api_key": "test-api-key",
                "api_secret": "test-api-secret",
                "secure": True,
            },
        }), encoding="utf-8")

        with patch.object(clipflow_app, "INSTAGRAM_CONFIG_FILE", config_path):
            config = clipflow_app._read_instagram_config_file()

        self.assertEqual(config["cloudinary_config"]["cloud_name"], "test-cloud")
        self.assertEqual(config["instagram_config"]["api_version"], "v27.0")
        self.assertEqual(config_path.stat().st_mode & 0o077, 0)
        with (
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.root / "missing.txt"),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, config["instagram_config"], clear=True),
            patch.dict(os.environ, {"IG_ACCOUNT_ID": "", "IG_ACCESS_TOKEN": ""}),
        ):
            credentials = clipflow_app._read_instagram_credentials()

        self.assertEqual(
            credentials,
            ("17840000000000000", "test-token-value-with-sufficient-length"),
        )

    def test_reads_shared_key_json_by_default(self) -> None:
        shared_config = {
            "instagram_config": {
                "account_id": "17840000000000000",
                "access_token": "test-token-value-with-sufficient-length",
                "api_version": "v27.0",
            },
            "cloudinary_config": {
                "cloud_name": "test-cloud",
                "api_key": "test-api-key",
                "api_secret": "test-api-secret",
            },
        }
        config_path = self.root / "key.json"
        config_path.write_text(json.dumps(shared_config), encoding="utf-8")

        with (
            patch.object(clipflow_app, "INSTAGRAM_CONFIG_FILE", config_path),
            patch.object(
                clipflow_app,
                "LEGACY_INSTAGRAM_CONFIG_FILE",
                self.root / "instagram_api_token.json",
            ),
        ):
            config = clipflow_app._read_instagram_config_file()

        self.assertEqual(config, shared_config)

    def test_status_returns_disconnected_when_credentials_are_missing(self) -> None:
        with (
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.root / "missing.txt"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_KEY", ""),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, {}, clear=True),
            patch.object(clipflow_app, "_instagram_graph_request") as graph_request,
        ):
            status = clipflow_app.instagram_status()

        self.assertFalse(status["configured"])
        self.assertFalse(status["accountConnected"])
        self.assertFalse(status["connected"])
        self.assertFalse(status["hostingConfigured"])
        graph_request.assert_not_called()

    def test_status_checks_supported_profile_fields_permissions_and_hosting(self) -> None:
        def fake_graph_request(method: str, path: str, _token: str, _params: dict[str, str] | None = None):
            if method == "GET" and path == "17840000000000000":
                return {
                    "id": "17840000000000000",
                    "username": "creator",
                }
            self.fail(f"Unexpected Instagram request: {method} {path}")

        with (
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.credentials_path),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_NAME", "test-cloud"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_KEY", "test-api-key"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_SECRET", "test-api-secret"),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, {}, clear=True),
            patch.object(clipflow_app, "_instagram_graph_request", side_effect=fake_graph_request),
        ):
            status = clipflow_app.instagram_status()

        self.assertTrue(status["configured"])
        self.assertTrue(status["accountConnected"])
        self.assertTrue(status["connected"])
        self.assertTrue(status["hostingConfigured"])
        self.assertEqual(status["username"], "creator")

    def test_profile_lookup_requests_only_supported_fields(self) -> None:
        with patch.object(
            clipflow_app,
            "_instagram_graph_request",
            return_value={"id": "17840000000000000", "username": "creator"},
        ) as graph_request:
            profile = clipflow_app._instagram_profile(
                "17840000000000000",
                "test-token-value-with-sufficient-length",
            )

        self.assertEqual(profile["username"], "creator")
        graph_request.assert_called_once_with(
            "GET",
            "17840000000000000",
            "test-token-value-with-sufficient-length",
            {"fields": "id,username"},
        )

    def test_status_does_not_precheck_optional_page_permissions(self) -> None:
        with (
            patch.object(clipflow_app, "INSTAGRAM_CREDENTIAL_FILE", self.credentials_path),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_NAME", "test-cloud"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_KEY", "test-api-key"),
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_SECRET", "test-api-secret"),
            patch.dict(clipflow_app._INSTAGRAM_JSON_SETTINGS, {}, clear=True),
            patch.object(
                clipflow_app,
                "_instagram_graph_request",
                return_value={"id": "17840000000000000", "username": "creator"},
            ) as graph_request,
        ):
            status = clipflow_app.instagram_status()

        self.assertTrue(status["connected"])
        self.assertTrue(status["accountConnected"])
        self.assertEqual(graph_request.call_count, 1)

    def test_publishes_container_with_caption_and_share_to_feed_setting(self) -> None:
        request = clipflow_app.InstagramUploadRequest(
            renderedId=self.rendered_id,
            progressId=self.progress_id,
            caption="Caption with #reels",
            shareToFeed=False,
        )

        def fake_graph_request(method: str, path: str, _token: str, params=None):
            if method == "POST" and path.endswith("/media"):
                self.assertEqual(params, {
                    "media_type": "REELS",
                    "video_url": "https://res.cloudinary.com/test-cloud/video/upload/clipflow/instagram/reel.mp4",
                    "caption": "Caption with #reels",
                    "share_to_feed": "false",
                })
                return {"id": "123456789"}
            if method == "GET" and path == "123456789":
                return {"status_code": "FINISHED"}
            if method == "POST" and path.endswith("/media_publish"):
                self.assertEqual(params, {"creation_id": "123456789"})
                return {"id": "987654321"}
            if method == "GET" and path == "987654321":
                self.assertEqual(params, {"fields": "id,permalink,caption"})
                return {
                    "id": "987654321",
                    "permalink": "https://www.instagram.com/reel/C0ffee/",
                    "caption": "Caption with #reels",
                }
            self.fail(f"Unexpected Instagram request: {method} {path}")

        with self._patched_environment() as stack:
            stack.enter_context(patch.object(clipflow_app, "_configure_cloudinary"))
            profile = stack.enter_context(patch.object(clipflow_app, "_instagram_profile"))
            cloudinary_upload = stack.enter_context(patch.object(
                clipflow_app,
                "_upload_reel_to_cloudinary",
                return_value=(
                    "clipflow/instagram/reel",
                    "https://res.cloudinary.com/test-cloud/video/upload/clipflow/instagram/reel.mp4",
                ),
            ))
            cloudinary_delete = stack.enter_context(
                patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=True)
            )
            graph_request = stack.enter_context(
                patch.object(clipflow_app, "_instagram_graph_request", side_effect=fake_graph_request)
            )
            stack.enter_context(patch.object(clipflow_app, "_is_cancelled", return_value=False))
            stack.enter_context(patch.object(clipflow_app, "_set_progress"))
            result = clipflow_app.upload_instagram_reel(request)

        self.assertEqual(result, {
            "mediaId": "987654321",
            "cleanupWarning": False,
            "permalink": "https://www.instagram.com/reel/C0ffee/",
            "permalinkWarning": False,
        })
        self.assertTrue(self.video_path.is_file())
        profile.assert_called_once_with("17840000000000000", "test-token-value-with-sufficient-length")
        cloudinary_upload.assert_called_once_with(self.video_path.resolve(), self.rendered_id, self.progress_id)
        cloudinary_delete.assert_called_once_with("clipflow/instagram/reel")
        self.assertEqual(graph_request.call_count, 4)

    def test_publishes_with_feed_sharing_enabled(self) -> None:
        request = clipflow_app.InstagramUploadRequest(
            renderedId=self.rendered_id,
            progressId=self.progress_id,
            shareToFeed=True,
        )
        graph_request = patch.object(
            clipflow_app,
            "_instagram_graph_request",
            side_effect=[
                {"id": "123456789"},
                {"status_code": "FINISHED"},
                {"id": "987654321"},
                {"id": "987654321", "permalink": "https://www.instagram.com/reel/C0ffee/"},
            ],
        )
        with self._patched_environment() as stack:
            stack.enter_context(patch.object(clipflow_app, "_configure_cloudinary"))
            stack.enter_context(patch.object(clipflow_app, "_instagram_profile"))
            stack.enter_context(patch.object(
                clipflow_app,
                "_upload_reel_to_cloudinary",
                return_value=("clipflow/instagram/reel", "https://res.cloudinary.com/test-cloud/video/upload/reel.mp4"),
            ))
            stack.enter_context(patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=True))
            api_request = stack.enter_context(graph_request)
            stack.enter_context(patch.object(clipflow_app, "_is_cancelled", return_value=False))
            stack.enter_context(patch.object(clipflow_app, "_set_progress"))
            clipflow_app.upload_instagram_reel(request)

        create_call = api_request.call_args_list[0]
        self.assertEqual(create_call.args[3]["share_to_feed"], "true")

    def test_cleans_up_temporary_hosting_after_instagram_processing_failure(self) -> None:
        request = clipflow_app.InstagramUploadRequest(
            renderedId=self.rendered_id,
            progressId=self.progress_id,
        )
        with self._patched_environment() as stack:
            stack.enter_context(patch.object(clipflow_app, "_configure_cloudinary"))
            stack.enter_context(patch.object(clipflow_app, "_instagram_profile"))
            stack.enter_context(patch.object(
                clipflow_app,
                "_upload_reel_to_cloudinary",
                return_value=("clipflow/instagram/reel", "https://res.cloudinary.com/test-cloud/video/upload/reel.mp4"),
            ))
            cleanup = stack.enter_context(
                patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=True)
            )
            stack.enter_context(patch.object(
                clipflow_app,
                "_instagram_graph_request",
                side_effect=[
                    {"id": "123456789"},
                    {"status_code": "ERROR", "status": "PROCESSING_FAILED"},
                ],
            ))
            stack.enter_context(patch.object(clipflow_app, "_is_cancelled", return_value=False))
            stack.enter_context(patch.object(clipflow_app, "_set_progress"))
            with self.assertRaises(HTTPException) as raised:
                clipflow_app.upload_instagram_reel(request)

        self.assertEqual(raised.exception.status_code, 422)
        cleanup.assert_called_once_with("clipflow/instagram/reel")
        self.assertTrue(self.video_path.is_file())

    def test_reports_cleanup_warning_without_claiming_publish_failed(self) -> None:
        request = clipflow_app.InstagramUploadRequest(
            renderedId=self.rendered_id,
            progressId=self.progress_id,
        )
        with self._patched_environment() as stack:
            stack.enter_context(patch.object(clipflow_app, "_configure_cloudinary"))
            stack.enter_context(patch.object(clipflow_app, "_instagram_profile"))
            stack.enter_context(patch.object(
                clipflow_app,
                "_upload_reel_to_cloudinary",
                return_value=("clipflow/instagram/reel", "https://res.cloudinary.com/test-cloud/video/upload/reel.mp4"),
            ))
            stack.enter_context(patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=False))
            stack.enter_context(patch.object(
                clipflow_app,
                "_instagram_graph_request",
                side_effect=[
                    {"id": "123456789"},
                    {"status_code": "FINISHED"},
                    {"id": "987654321"},
                    {"id": "987654321", "permalink": "https://www.instagram.com/reel/C0ffee/"},
                ],
            ))
            stack.enter_context(patch.object(clipflow_app, "_is_cancelled", return_value=False))
            stack.enter_context(patch.object(clipflow_app, "_set_progress"))
            result = clipflow_app.upload_instagram_reel(request)

        self.assertEqual(result, {
            "mediaId": "987654321",
            "cleanupWarning": True,
            "permalink": "https://www.instagram.com/reel/C0ffee/",
            "permalinkWarning": False,
        })

    def test_permalink_lookup_failure_does_not_mark_published_reel_as_failed(self) -> None:
        request = clipflow_app.InstagramUploadRequest(
            renderedId=self.rendered_id,
            progressId=self.progress_id,
        )
        with self._patched_environment() as stack:
            stack.enter_context(patch.object(clipflow_app, "_configure_cloudinary"))
            stack.enter_context(patch.object(clipflow_app, "_instagram_profile"))
            stack.enter_context(patch.object(
                clipflow_app,
                "_upload_reel_to_cloudinary",
                return_value=("clipflow/instagram/reel", "https://res.cloudinary.com/test-cloud/video/upload/reel.mp4"),
            ))
            stack.enter_context(patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=True))
            stack.enter_context(patch.object(
                clipflow_app,
                "_instagram_graph_request",
                side_effect=[
                    {"id": "123456789"},
                    {"status_code": "FINISHED"},
                    {"id": "987654321"},
                    HTTPException(status_code=502, detail="Instagram detail lookup failed."),
                ],
            ))
            stack.enter_context(patch.object(clipflow_app, "_is_cancelled", return_value=False))
            stack.enter_context(patch.object(clipflow_app, "_set_progress"))
            result = clipflow_app.upload_instagram_reel(request)

        self.assertEqual(result, {
            "mediaId": "987654321",
            "cleanupWarning": False,
            "permalink": None,
            "permalinkWarning": True,
        })

    def test_rejects_non_instagram_permalink_after_successful_publish(self) -> None:
        request = clipflow_app.InstagramUploadRequest(
            renderedId=self.rendered_id,
            progressId=self.progress_id,
        )
        with self._patched_environment() as stack:
            stack.enter_context(patch.object(clipflow_app, "_configure_cloudinary"))
            stack.enter_context(patch.object(clipflow_app, "_instagram_profile"))
            stack.enter_context(patch.object(
                clipflow_app,
                "_upload_reel_to_cloudinary",
                return_value=("clipflow/instagram/reel", "https://res.cloudinary.com/test-cloud/video/upload/reel.mp4"),
            ))
            stack.enter_context(patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=True))
            stack.enter_context(patch.object(
                clipflow_app,
                "_instagram_graph_request",
                side_effect=[
                    {"id": "123456789"},
                    {"status_code": "FINISHED"},
                    {"id": "987654321"},
                    {"id": "987654321", "permalink": "https://instagram.com.evil.example/reel/123/"},
                ],
            ))
            stack.enter_context(patch.object(clipflow_app, "_is_cancelled", return_value=False))
            stack.enter_context(patch.object(clipflow_app, "_set_progress"))
            result = clipflow_app.upload_instagram_reel(request)

        self.assertEqual(result["mediaId"], "987654321")
        self.assertIsNone(result["permalink"])
        self.assertTrue(result["permalinkWarning"])

    def test_rejects_reel_outside_managed_output_folder(self) -> None:
        outside_path = self.root / f"{self.rendered_id}.mp4"
        outside_path.write_bytes(b"rendered")
        request = clipflow_app.InstagramUploadRequest(renderedId=self.rendered_id)
        with (
            patch.object(clipflow_app, "INSTAGRAM_REEL_DIR", self.reel_dir),
            patch.dict(clipflow_app._rendered, {self.rendered_id: outside_path}, clear=True),
            patch.object(clipflow_app, "_configure_cloudinary"),
        ):
            with self.assertRaises(HTTPException) as raised:
                clipflow_app.upload_instagram_reel(request)

        self.assertEqual(raised.exception.status_code, 404)

    def test_graph_errors_redact_access_token(self) -> None:
        token = "test-token-value-with-sufficient-length"
        error = clipflow_app._instagram_api_error(
            400,
            {"error": {"code": 100, "message": f"Invalid request token={token}"}},
            token,
        )

        self.assertEqual(error.status_code, 422)
        self.assertNotIn(token, error.detail)
        self.assertIn("[redacted]", error.detail)

    def test_graph_post_sends_token_in_request_body(self) -> None:
        response = Mock()
        response.status_code = 200
        response.json.return_value = {"id": "123456789"}
        with patch.object(clipflow_app.requests, "request", return_value=response) as graph_request:
            result = clipflow_app._instagram_graph_request(
                "POST",
                "17840000000000000/media_publish",
                "test-token-value-with-sufficient-length",
                {"creation_id": "123456789"},
            )

        self.assertEqual(result, {"id": "123456789"})
        self.assertEqual(
            graph_request.call_args.kwargs["data"],
            {
                "creation_id": "123456789",
                "access_token": "test-token-value-with-sufficient-length",
            },
        )
        self.assertIsNone(graph_request.call_args.kwargs["params"])

    def test_cloudinary_upload_rejects_untrusted_url_and_attempts_cleanup(self) -> None:
        upload_result = {
            "public_id": "clipflow/instagram/expected-id",
            "secure_url": "https://untrusted.example/reel.mp4",
        }
        with (
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_NAME", "test-cloud"),
            patch.object(clipflow_app, "_configure_cloudinary"),
            patch.object(clipflow_app.cloudinary.uploader, "upload_large", return_value=upload_result),
            patch.object(clipflow_app, "_delete_cloudinary_reel", return_value=True) as cleanup,
            patch.object(clipflow_app, "_set_progress"),
            patch.object(clipflow_app.uuid, "uuid4") as uuid4,
        ):
            uuid4.return_value.hex = "expected-id"
            with self.assertRaises(HTTPException) as raised:
                clipflow_app._upload_reel_to_cloudinary(self.video_path, self.rendered_id, self.progress_id)

        self.assertEqual(raised.exception.status_code, 502)
        cleanup.assert_called_once_with(
            f"clipflow/instagram/{self.rendered_id}-expected-id",
        )

    def test_cloudinary_upload_returns_verified_https_video_url(self) -> None:
        def fake_upload(_path: str, **options: object) -> dict[str, str]:
            public_id = str(options["public_id"])
            return {
                "public_id": public_id,
                "secure_url": f"https://res.cloudinary.com/test-cloud/video/upload/{public_id}.mp4",
            }

        with (
            patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_NAME", "test-cloud"),
            patch.object(clipflow_app, "_configure_cloudinary"),
            patch.object(clipflow_app.cloudinary.uploader, "upload_large", side_effect=fake_upload) as upload,
            patch.object(clipflow_app, "_set_progress"),
            patch.object(clipflow_app.uuid, "uuid4") as uuid4,
        ):
            uuid4.return_value.hex = "expected-id"
            public_id, video_url = clipflow_app._upload_reel_to_cloudinary(
                self.video_path,
                self.rendered_id,
                self.progress_id,
            )

        expected_id = f"clipflow/instagram/{self.rendered_id}-expected-id"
        self.assertEqual(public_id, expected_id)
        self.assertEqual(
            video_url,
            f"https://res.cloudinary.com/test-cloud/video/upload/{expected_id}.mp4",
        )
        self.assertEqual(upload.call_args.kwargs["resource_type"], "video")
        self.assertFalse(upload.call_args.kwargs["overwrite"])

    def test_cloudinary_upload_requires_all_credentials(self) -> None:
        with patch.object(clipflow_app, "INSTAGRAM_CLOUDINARY_API_SECRET", ""):
            with self.assertRaises(HTTPException) as raised:
                clipflow_app._configure_cloudinary()
        self.assertEqual(raised.exception.status_code, 503)


if __name__ == "__main__":
    unittest.main()
