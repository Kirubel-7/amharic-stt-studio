import unittest
from typing import get_args
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.main import app
from app.providers import (
    GeminiProvider, HoheProvider, ProviderName, SaarAIProvider, create_provider, list_providers,
)
from app.providers.local import LocalCTCProvider


class ProviderRegistryTests(unittest.TestCase):
    def test_registry_matches_schema_and_factory(self):
        self.enterContext(patch("app.providers.credentials._native_store", side_effect=RuntimeError))
        expected = {
            "gemini": ("Gemini", "cloud", GeminiProvider),
            "hohe": ("Hohe", "local", HoheProvider),
            "saarai": ("SaarAI", "local", SaarAIProvider),
        }
        self.assertEqual(set(get_args(ProviderName)), set(expected))
        entries = list_providers()
        self.assertCountEqual([item.id for item in entries], list(expected))
        with patch.dict("os.environ", {"GEMINI_API_KEY": "mock"}), patch("app.providers.gemini.genai.Client"):
            for item in entries:
                label, kind, cls = expected[item.id]
                self.assertEqual((item.display_name, item.provider_type), (label, kind))
                self.assertEqual(item.model_id, cls.MODEL_ID)
                self.assertEqual(item.model_revision, cls.MODEL_REVISION if kind == "local" else None)
                self.assertIs(type(create_provider(item.id)), cls)

    def test_discovery_is_static_and_read_only(self):
        client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 54123))
        self.enterContext(patch.dict("os.environ", clear=True))
        self.enterContext(patch.dict("sys.modules", dict(torch=None, transformers=None, huggingface_hub=None)))
        for cls in (GeminiProvider, HoheProvider, SaarAIProvider):
            self.enterContext(patch.object(cls, "__init__", side_effect=AssertionError))
        self.enterContext(patch.object(LocalCTCProvider, "_load_model", side_effect=AssertionError))
        self.enterContext(patch("socket.create_connection", side_effect=AssertionError))
        self.enterContext(patch("socket.getaddrinfo", side_effect=AssertionError))
        response = client.get("/providers")
        self.assertEqual(response.status_code, 200)
        rows = response.json()
        self.assertIsInstance(rows, list)
        self.assertCountEqual([row["id"] for row in rows], ["gemini", "hohe", "saarai"])
        for row in rows:
            self.assertEqual(set(row), {
                "id", "display_name", "model_id", "provider_type", "model_revision", "capabilities",
            })
            local = row["id"] != "gemini"
            self.assertEqual(row["capabilities"], {
                "download": "implemented" if local else "unsupported",
                "preload": "implemented" if local else "unsupported",
                "unload": "implemented" if local else "unsupported",
                "device_selection": "implemented" if local else "unsupported",
                "api_key_configuration": "unsupported" if local else "implemented",
                "connection_test": "unsupported" if local else "implemented",
                "advanced_inference": "implemented" if local else "unsupported",
            })
        self.assertEqual(client.post("/providers").status_code, 405)
        self.assertEqual(client.get("/providers", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
