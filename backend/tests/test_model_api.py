import tempfile
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from app import lifecycle, transcriptions
from app.main import app
from app.providers import HoheProvider, SaarAIProvider, local


class ModelApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 54123))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.hub = Mock()
        self.hub.try_to_load_from_cache.side_effect = self.lookup
        self.hub.hf_hub_download.side_effect = self.fetch
        self.torch = Mock()
        self.torch.cuda.is_available.return_value = False
        self.torch.backends.mps.is_available.return_value = False
        self.transformers = Mock()
        self.enterContext(patch.dict("sys.modules", {
            "huggingface_hub": self.hub, "torch": self.torch, "transformers": self.transformers,
            "kenlm": Mock(), "pyctcdecode": Mock(),
        }))
        self.enterContext(patch.dict("os.environ", {"STT_DEVICE": "cpu"}))
        self.enterContext(patch.object(local, "_active_model", None))
        self.enterContext(patch.object(lifecycle, "_operations", {}))
        self.addCleanup(self.wait)

    def lookup(self, model, name, *, revision):
        path = self.root / model / revision / name
        return str(path) if path.is_file() else None

    def fetch(self, model, name, *, revision, force_download=False):
        path = self.root / model / revision / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fixture")
        return str(path)

    def wait(self):
        lifecycle._worker.submit(lambda: None).result(timeout=5)

    def status(self, provider="hohe"):
        response = self.client.get(f"/providers/{provider}/status")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def run_action(self, action, provider="hohe", **kwargs):
        response = self.client.post(f"/providers/{provider}/{action}", **kwargs)
        self.assertEqual(response.status_code, 202, response.text)
        self.assertEqual(response.json()["state"], "running")
        self.wait()
        status = self.status(provider)
        self.assertEqual(status["operation"]["id"], response.json()["id"])
        return status

    def test_background_download_progress_deduplication_and_conflicts(self):
        entered, release = Event(), Event()
        self.addCleanup(release.set)

        def paused(model, name, **kwargs):
            if name == "model.safetensors":
                entered.set()
                self.assertTrue(release.wait(5))
            return self.fetch(model, name, **kwargs)

        self.hub.hf_hub_download.side_effect = paused
        self.fetch(HoheProvider.MODEL_ID, "config.json", revision="wrong")
        self.assertEqual(self.status()["download_state"], "missing")
        self.hub.hf_hub_download.assert_not_called()
        first = self.client.post("/providers/hohe/download")
        self.assertTrue(entered.wait(5))
        status = self.status()
        self.assertEqual(status["download_state"], "incomplete")
        self.assertEqual(status["cached_files"], 1)
        self.assertEqual(status["operation"], first.json())
        self.assertEqual(self.client.post("/providers/hohe/download").json(), first.json())
        for path in ("hohe/unload", "saarai/preload", "saarai/download"):
            self.assertEqual(self.client.post("/providers/" + path).status_code, 409)
        self.assertFalse(transcriptions._local_slots.acquire(blocking=False))
        release.set()
        self.wait()
        status = self.status()
        self.assertEqual(status["download_state"], "ready")
        self.assertEqual(status["runtime_state"], "unloaded")
        self.assertEqual(status["operation"]["state"], "succeeded")
        self.assertEqual(self.hub.hf_hub_download.call_count, len(HoheProvider.required_files()))
        self.transformers.AutoModelForCTC.from_pretrained.assert_not_called()

    def test_failure_retry_and_offline_preload_with_real_loader(self):
        self.hub.hf_hub_download.side_effect = OSError("secret/path")
        failed = self.run_action("download", "saarai")["operation"]
        self.assertEqual(failed["state"], "failed")
        self.assertNotIn("secret", failed["error"])
        self.hub.hf_hub_download.side_effect = self.fetch
        ready = self.run_action("download", "saarai")
        self.assertEqual(ready["download_state"], "ready")
        self.assertEqual(ready["required_files"], len(SaarAIProvider.required_files()))
        self.hub.hf_hub_download.side_effect = AssertionError("offline")
        with patch.dict("os.environ", {"HF_HUB_OFFLINE": "1"}):
            status = self.run_action("preload", "saarai")
        self.assertEqual(status["runtime_state"], "loaded")
        self.assertEqual(status["active_model"], {
            "model_id": SaarAIProvider.MODEL_ID, "revision": SaarAIProvider.MODEL_REVISION, "device": "cpu",
        })
        snapshot = self.root / SaarAIProvider.MODEL_ID / SaarAIProvider.MODEL_REVISION
        self.transformers.Wav2Vec2Processor.from_pretrained.assert_called_once_with(snapshot)
        model = self.transformers.AutoModelForCTC.from_pretrained
        model.assert_called_once_with(snapshot)
        decoder = local._active_model.decoder
        self.run_action("preload", "saarai")
        self.run_action("unload", "hohe")
        model.assert_called_once()
        decoder.cleanup.assert_not_called()
        status = self.run_action("unload", "saarai")
        decoder.cleanup.assert_called_once()
        self.assertIsNone(status["active_model"])
        self.assertEqual(status["download_state"], "ready")

    def test_missing_decoder_and_empty_weights_are_repaired(self):
        self.run_action("download")
        snapshot = self.root / HoheProvider.MODEL_ID / HoheProvider.MODEL_REVISION
        (snapshot / HoheProvider.DECODER_FILES[0]).unlink()
        (snapshot / "model.safetensors").write_bytes(b"")
        self.hub.hf_hub_download.reset_mock()
        self.assertEqual(self.status()["download_state"], "incomplete")
        self.hub.hf_hub_download.assert_not_called()
        self.assertEqual(self.run_action("download")["download_state"], "ready")
        self.assertEqual(self.hub.hf_hub_download.call_count, 2)
        self.hub.hf_hub_download.assert_any_call(
            HoheProvider.MODEL_ID, "model.safetensors", revision=HoheProvider.MODEL_REVISION,
            force_download=True,
        )

    def test_device_switch_failure_and_recovery(self):
        load = self.transformers.AutoModelForCTC.from_pretrained
        self.run_action("preload", "saarai")
        failed = self.run_action("preload", "saarai", json={"device": "cuda"})
        self.assertIn("cuda is unavailable", failed["operation"]["error"])
        self.assertEqual(failed["active_model"]["device"], "cpu")
        load.assert_called_once()
        self.torch.cuda.is_available.return_value = True
        switched = self.run_action("preload", "saarai", json={"device": "auto"})
        self.assertEqual(switched["active_model"]["device"], "cuda")
        self.assertEqual(load.call_count, 2)
        load.side_effect = RuntimeError("out of memory")
        failed = self.run_action("preload", "saarai", json={"device": "cpu"})
        self.assertEqual(failed["operation"]["state"], "failed")
        self.assertIsNone(failed["active_model"])
        self.torch.cuda.empty_cache.assert_called_once()
        load.side_effect = None
        self.assertEqual(self.run_action("preload", "saarai")["runtime_state"], "loaded")

    def test_admission_validation_and_local_only(self):
        with transcriptions._local_slots:
            self.assertEqual(self.client.post("/providers/hohe/unload").status_code, 409)
            self.assertEqual(self.status()["runtime_state"], "unloaded")
        for action in ("download", "preload", "unload"):
            self.assertEqual(self.client.post("/providers/gemini/" + action).status_code, 400)
            self.assertEqual(self.client.post("/providers/unknown/" + action).status_code, 404)
            response = self.client.post("/providers/hohe/" + action, headers={"Sec-Fetch-Site": "cross-site"})
            self.assertEqual(response.status_code, 403)
        self.assertEqual(self.client.post("/providers/hohe/preload", json={"device": "gpu"}).status_code, 422)
        self.assertEqual(self.client.get("/providers/gemini/status").status_code, 400)
