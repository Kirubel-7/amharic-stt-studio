import os
import unittest
from unittest.mock import Mock, patch

import requests
from fastapi.testclient import TestClient

from app.main import app
from app.providers import GeminiProvider, credentials


class MemoryStore:
    def __init__(self):
        self.values = {}

    def get_password(self, service, account):
        return self.values.get((service, account))

    def set_password(self, service, account, value):
        self.values[service, account] = value

    _set_password = set_password

    def delete_password(self, service, account):
        del self.values[service, account]


class GeminiSettingsTests(unittest.TestCase):
    prefix = "/providers/gemini"
    secret = "fixture-private-value"

    def setUp(self):
        self.client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 52000))
        self.store = MemoryStore()
        self.native = self.enterContext(patch.object(credentials, "_native_store", return_value=self.store))
        self.get = self.enterContext(patch("app.cloud.requests.get"))
        self.sdk = self.enterContext(patch("app.providers.gemini.genai.Client"))
        self.enterContext(patch.dict(os.environ, GEMINI_API_KEY="", GOOGLE_API_KEY=""))

    def request(self, method, path, expected=200, **kwargs):
        response = self.client.request(method, self.prefix + "/" + path, **kwargs)
        self.assertNotIn(self.secret, response.text)
        self.assertNotIn(self.secret, str(response.headers))
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    def save(self, suffix="", expected=200):
        return self.request("PUT", "credentials", expected, json={"api_key": self.secret + suffix})

    def test_precedence_replace_and_remove(self):
        self.assertEqual(self.request("GET", "config"), {
            "configured": False, "credential_source": "none", "secure_storage_available": True,
            "model_id": GeminiProvider.MODEL_ID, "provider_type": "cloud",
        })
        os.environ["GOOGLE_API_KEY"] = self.secret + "-google"
        self.assertEqual(self.request("GET", "config")["credential_source"], "GOOGLE_API_KEY")
        os.environ["GEMINI_API_KEY"] = self.secret + "-gemini"
        self.assertEqual(self.request("GET", "config")["credential_source"], "GEMINI_API_KEY")
        self.assertEqual(self.save()["credential_source"], "stored")
        self.save("-replacement")
        self.assertEqual(list(self.store.values.values()), [self.secret + "-replacement"])
        self.assertNotIn(self.secret, repr(credentials.resolve()))
        self.store.values["other", "user"] = "unrelated"
        self.assertEqual(self.request("DELETE", "credentials")["credential_source"], "GEMINI_API_KEY")
        self.assertEqual(self.store.values, {("other", "user"): "unrelated"})
        self.assertEqual(os.environ["GEMINI_API_KEY"], self.secret + "-gemini")
        self.assertEqual(os.environ["GOOGLE_API_KEY"], self.secret + "-google")
        self.assertTrue(self.request("DELETE", "credentials")["configured"])
        self.get.assert_not_called()

    def test_locked_or_missing_store_uses_environment_but_never_writes(self):
        os.environ["GOOGLE_API_KEY"] = self.secret
        for exc in (ImportError(self.secret), RuntimeError(self.secret)):
            self.native.side_effect = exc
            info = self.request("GET", "config")
            self.assertFalse(info["secure_storage_available"])
            self.assertEqual(info["credential_source"], "GOOGLE_API_KEY")
            self.save(expected=503)
            self.request("DELETE", "credentials", 503)
            GeminiProvider()
            self.assertEqual(self.sdk.call_args.kwargs["api_key"], self.secret)
        self.assertFalse(self.store.values)

    def test_failed_write_or_delete_is_not_reported_as_success(self):
        with patch.object(self.store, "get_password", return_value=None):
            self.save(expected=503)
        self.save()
        with patch.object(self.store, "delete_password", side_effect=RuntimeError(self.secret)):
            self.request("DELETE", "credentials", 503)
        self.assertEqual(self.request("GET", "config")["credential_source"], "stored")

    def test_transcription_and_probe_use_same_key_and_only_metadata_is_checked(self):
        os.environ["GEMINI_API_KEY"] = "ignored"
        self.save()
        GeminiProvider()
        self.assertEqual(self.sdk.call_args.kwargs["api_key"], self.secret)
        self.get.return_value.status_code = 200
        self.get.return_value.json.return_value = {"name": "models/" + GeminiProvider.MODEL_ID, "extra": self.secret}
        result = self.request("POST", "test-connection")
        self.assertEqual(result, {
            "check": "model_metadata", "transcription_verified": False,
            "credential_source": "stored", "model_id": GeminiProvider.MODEL_ID,
        })
        self.get.assert_called_once_with(
            "https://generativelanguage.googleapis.com/v1beta/models/" + GeminiProvider.MODEL_ID,
            headers={"x-goog-api-key": self.secret}, timeout=(5, 10), allow_redirects=False,
        )
        self.sdk.return_value.files.upload.assert_not_called()
        self.sdk.return_value.interactions.create.assert_not_called()

    def test_missing_rejected_and_unreachable_credentials_are_sanitized(self):
        self.request("POST", "test-connection", 409)
        self.get.assert_not_called()
        self.save()
        with self.assertLogs(level="INFO") as logs:
            for upstream, expected in [(400, 400), (401, 401), (403, 403), (404, 404), (429, 429),
                                       (500, 502), (302, 502), (200, 502), (504, 504)]:
                self.get.return_value.status_code = upstream
                self.get.return_value.json.return_value = {"error": {"message": self.secret}, "name": self.secret}
                self.request("POST", "test-connection", expected)
            self.get.return_value.status_code = 400
            self.get.return_value.json.return_value = {"error": {"details": [{"reason": "API_KEY_INVALID"}]}}
            self.request("POST", "test-connection", 401)
            for exception, code in [(requests.Timeout, 504), (requests.ConnectionError, 502), (ValueError, 502)]:
                self.get.side_effect = exception(self.secret)
                self.request("POST", "test-connection", code)
        self.assertNotIn(self.secret, str(logs.output))

    def test_invalid_bodies_and_loopback_guard(self):
        for data in [{"api_key": [self.secret]}, {"api_key": " "}, {"api_key": self.secret * 50},
                     {"api_key": self.secret, self.secret: True}, self.secret]:
            self.request("PUT", "credentials", 422, json=data)
        self.request("PUT", "credentials", 422, content='{"api_key":"' + self.secret,
                     headers={"Content-Type": "application/json"})
        for method, path in [("GET", "config"), ("PUT", "credentials"), ("DELETE", "credentials"),
                             ("POST", "test-connection")]:
            self.request(method, path, 403, headers={"Origin": "https://external.invalid"},
                         json={"api_key": self.secret})
        self.native.assert_not_called()
        self.get.assert_not_called()


class BackendSelectionTests(unittest.TestCase):
    def test_only_explicit_native_backends_are_used(self):
        for platform, module, backend in (
            ("win32", "Windows", "WinVaultKeyring"),
            ("darwin", "macOS", "Keyring"),
            ("linux", "SecretService", "Keyring"),
        ):
            with self.subTest(platform=platform), (
                patch.dict(os.environ, {"DBUS_SESSION_BUS_ADDRESS": "mock",
                                        "PYTHON_KEYRING_BACKEND": "untrusted.Plaintext"}, clear=True)
            ), patch("sys.platform", platform):
                native = Mock(priority=5)
                module_mock = Mock(**{backend: native})
                with patch.dict("sys.modules", {"keyring.backends." + module: module_mock}):
                    self.assertIs(credentials._native_store(), native.return_value)
                    if platform == "win32":
                        self.assertEqual(native.return_value.persist, "local machine")
                    native.priority = 0
                    with self.assertRaises(credentials.StorageUnavailable):
                        credentials._native_store()

    def test_headless_linux_does_not_require_a_session_bus(self):
        with patch("sys.platform", "linux"), patch.dict(os.environ, {"GOOGLE_API_KEY": "fixture"}, clear=True):
            result = credentials.resolve()
            self.assertEqual(result.source, "GOOGLE_API_KEY")
            self.assertFalse(result.storage_available)

    def test_unsupported_platform_and_property_overrides_fail_closed(self):
        with patch("sys.platform", "other"), self.assertRaises(credentials.StorageUnavailable):
            credentials._native_store()
        with patch.dict(os.environ, KEYRING_PROPERTY_KEYCHAIN="other"), self.assertRaises(credentials.StorageUnavailable):
            credentials._native_store()
