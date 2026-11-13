import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import app as clipflow_app


class YouTubeConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.config_path = Path(self.temporary_directory.name) / "key.json"
        self.client_config = {
            "installed": {
                "client_id": "test-client-id",
                "project_id": "test-project",
                "auth_uri": "https://accounts.google.test/o/oauth2/auth",
                "token_uri": "https://oauth2.google.test/token",
                "auth_provider_x509_cert_url": "https://www.googleapis.test/oauth2/v1/certs",
                "client_secret": "test-client-secret",
                "redirect_uris": ["http://localhost"],
            }
        }
        self.config_path.write_text(
            json.dumps({"youtube_config": self.client_config}),
            encoding="utf-8",
        )

    def test_reads_client_config_from_youtube_config_and_restricts_permissions(self) -> None:
        with patch.object(clipflow_app, "YOUTUBE_CONFIG_FILE", self.config_path):
            config = clipflow_app._youtube_client_config()

        self.assertEqual(config, self.client_config)
        self.assertEqual(self.config_path.stat().st_mode & 0o077, 0)

    def test_auth_url_uses_nested_youtube_client_config(self) -> None:
        flow = unittest.mock.Mock()
        flow.authorization_url.return_value = ("https://accounts.google.test/authorize", {})

        with (
            patch.object(clipflow_app, "YOUTUBE_CONFIG_FILE", self.config_path),
            patch.object(clipflow_app.Flow, "from_client_config", return_value=flow) as from_client_config,
            patch.dict(clipflow_app._oauth_flows, {}, clear=True),
        ):
            result = clipflow_app.youtube_auth_url()

        self.assertEqual(result["authorizationUrl"], "https://accounts.google.test/authorize")
        from_client_config.assert_called_once()
        self.assertEqual(from_client_config.call_args.args[0], self.client_config)
        self.assertEqual(from_client_config.call_args.kwargs["scopes"], clipflow_app.SCOPES)
        self.assertEqual(flow.redirect_uri, clipflow_app.OAUTH_REDIRECT_URI)

    def test_falls_back_to_legacy_standalone_client_file(self) -> None:
        legacy_path = Path(self.temporary_directory.name) / "client-secrets.json"
        legacy_path.write_text(json.dumps(self.client_config), encoding="utf-8")

        with (
            patch.object(clipflow_app, "YOUTUBE_CONFIG_FILE", self.config_path.parent / "missing.json"),
            patch.object(clipflow_app, "SECRETS_FILE", legacy_path),
        ):
            config = clipflow_app._youtube_client_config()

        self.assertEqual(config, self.client_config)


if __name__ == "__main__":
    unittest.main()
