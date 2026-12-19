import os
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from threading import Event
from unittest.mock import MagicMock, Mock, patch

from fastapi.testclient import TestClient

from app import lifecycle, projects, transcriptions
from app.main import app
from app.providers import HoheProvider, SaarAIProvider, local


class ModelApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 54123))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(projects, "DATABASE", self.root / "studio.sqlite3"))
        projects.initialize()
        self.hub = Mock()
        self.hub.try_to_load_from_cache.side_effect = self.lookup
        self.hub.hf_hub_download.side_effect = self.fetch
        self.torch = Mock()
        self.torch.cuda.is_available.return_value = False
        self.torch.backends.mps.is_available.return_value = False
        self.transformers = Mock()
        self.ctc = Mock()
        self.enterContext(patch.dict("sys.modules", {
            "huggingface_hub": self.hub, "torch": self.torch, "transformers": self.transformers,
            "kenlm": Mock(), "pyctcdecode": self.ctc,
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

    def test_settings_defaults_persistence_and_reset(self):
        endpoint = "/providers/hohe/settings"
        defaults = self.client.get(endpoint).json()
        self.assertEqual(defaults["current"], defaults["defaults"])
        self.assertEqual(defaults["current"], {
            "device": None, "batch_size": 1, "chunk_seconds": 20, "strategy": "beam",
            "language_model": True, "beam_width": 100, "alpha": 0.3, "beta": 0.5,
        })
        self.assertEqual(defaults["effective_device"], "cpu")
        self.assertEqual(defaults["constraints"]["parameters"]["chunk_seconds"]["minimum"], 5)
        updated = self.client.put(endpoint, json={"chunk_seconds": 7, "device": "auto", "alpha": 0.0}).json()
        self.assertEqual(updated["effective_device"], "auto")
        self.assertEqual(updated["current"]["beta"], 0.5)
        self.assertEqual(updated["current"]["alpha"], 0.0)
        # A new lifespan reopens the database and repeats startup migrations.
        with patch("app.main.clean_staging"), (
            TestClient(app, base_url="http://localhost", client=("127.0.0.1", 54124))
        ) as restarted:
            self.assertEqual(restarted.get(endpoint).json(), updated)
            other = restarted.get("/providers/saarai/settings").json()["current"]
            self.assertEqual((other["alpha"], other["beta"], other["chunk_seconds"]), (0.5, 1.5, 20))
            self.assertEqual(restarted.post(endpoint + "/reset").json(), defaults)
        self.assertEqual(self.client.get(endpoint).json(), defaults)
        self.hub.hf_hub_download.assert_not_called()

    def test_batch_size_constraints_and_reuse_on_next_transcription(self):
        endpoint = "/providers/saarai/settings"
        constraints = self.client.get(endpoint).json()["constraints"]["parameters"]["batch_size"]
        self.assertEqual(constraints["enum"], [1, 2, 4])
        self.assertEqual(constraints["default"], 1)
        self.run_action("preload", "saarai")
        active = local._active_model
        decoder = active.decoder
        samples = MagicMock(ndim=1)
        samples.__len__.return_value = 16000
        with (
            patch.dict("sys.modules", {"soundfile": Mock(read=Mock(return_value=(samples, 16000)))}),
            patch.object(SaarAIProvider, "_decode_batch", return_value=["ok"]) as decode,
        ):
            for size in (2, 4, 1):
                response = self.client.put(endpoint, json={"batch_size": size})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(self.client.get(endpoint).json()["current"]["batch_size"], size)
                SaarAIProvider().transcribe(Path("unused.wav"))
                self.assertEqual(decode.call_args.args[-1].batch_size, size)
                self.assertIs(local._active_model, active)
                self.assertIs(active.decoder, decoder)
        decoder.reset_params.assert_not_called()
        self.transformers.AutoModelForCTC.from_pretrained.assert_called_once()

    def test_invalid_and_conflicting_settings(self):
        endpoint = "/providers/hohe/settings"
        for invalid in [
            {"device": "gpu"}, {"chunk_seconds": 4}, {"chunk_seconds": 31}, {"chunk_seconds": "20"},
            {"batch_size": 3}, {"batch_size": True}, {"batch_size": 2.0}, {"batch_size": "2"},
            {"beam_width": 1}, {"beam_width": 201},
            {"alpha": -0.1}, {"alpha": 2.1}, {"beta": -3}, {"beta": 4}, {"unknown": 0},
            {"strategy": "greedy"}, {"strategy": "greedy", "language_model": False, "beam_width": 12},
            {"language_model": False, "alpha": 0.2}, {"language_model": False, "beta": 1},
        ]:
            with self.subTest(invalid=invalid):
                self.assertEqual(self.client.put(endpoint, json=invalid).status_code, 422)
        self.assertEqual(self.client.get("/providers/gemini/settings").status_code, 400)
        self.assertEqual(self.client.put("/providers/unknown/settings", json={}).status_code, 404)
        self.assertEqual(self.client.post("/providers/gemini/settings/reset").status_code, 400)
        self.assertEqual(self.client.put(endpoint, json={}, headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
        with lifecycle.local_slots:
            self.assertEqual(self.client.put(endpoint, json={}).status_code, 409)
            self.assertEqual(self.client.post(endpoint + "/reset").status_code, 409)
            self.assertEqual(self.client.get(endpoint).status_code, 200)

    def test_explicit_preload_persists_only_on_success_and_matches_transcription(self):
        endpoint = "/providers/saarai/settings"
        self.torch.cuda.is_available.return_value = True
        self.client.put(endpoint, json={"chunk_seconds": 9})
        self.run_action("preload", "saarai", json={"device": "cuda"})
        active = local._active_model
        self.assertEqual(active.device, "cuda")
        self.assertEqual(self.client.get(endpoint).json()["current"]["device"], "cuda")
        self.run_action("preload", "saarai", json={"device": "mps"})
        self.assertEqual(self.client.get(endpoint).json()["current"]["device"], "cuda")
        samples = MagicMock(ndim=1)
        samples.__len__.return_value = 16000
        with patch.dict("sys.modules", {"soundfile": Mock(read=Mock(return_value=(samples, 16000)))}), (
            patch.object(SaarAIProvider, "_decode", return_value="ok")
        ):
            SaarAIProvider().transcribe(Path("unused.wav"))
        self.assertIs(local._active_model, active)
        self.assertEqual(active.settings.chunk_seconds, 9)
        self.client.post(endpoint + "/reset")
        with patch.dict(os.environ, STT_DEVICE="cpu"):
            self.assertEqual(self.run_action("preload", "saarai")["active_model"]["device"], "cpu")

    def test_decoder_changes_and_real_chunk_loop_reuse_acoustic_model(self):
        endpoint = "/providers/saarai/settings"
        self.run_action("preload", "saarai")
        active = local._active_model
        decoder = active.decoder
        processor = active.processor
        processor.return_value.to.return_value = {}
        self.torch.inference_mode.side_effect = nullcontext
        active.acoustic_model.return_value.logits = [MagicMock()]
        decoder.decode.return_value = "beam"
        self.client.put(endpoint, json={"chunk_seconds": 5, "beam_width": 12, "alpha": 0.6, "beta": -1})
        self.run_action("preload", "saarai")
        self.assertIs(active.decoder, decoder)
        decoder.reset_params.assert_called_once_with(alpha=0.6, beta=-1.0)
        audio = list(range(11))
        self.assertEqual(SaarAIProvider()._decode(audio, 1, active), "beam beam beam")
        self.assertEqual([call.args[0] for call in processor.call_args_list], [audio[:5], audio[5:10], audio[10:]])
        self.assertEqual(decoder.decode.call_args.kwargs["beam_width"], 12)
        self.client.put(endpoint, json={"strategy": "greedy", "language_model": False})
        self.run_action("preload", "saarai")
        decoder.cleanup.assert_called_once()
        self.assertIsNone(active.decoder)
        logits = MagicMock()
        active.acoustic_model.return_value.logits = [logits]
        logits.argmax.return_value.cpu.return_value.tolist.return_value = [1, 1, 2]
        processor.tokenizer.decode.return_value = "greedy"
        self.assertEqual(SaarAIProvider()._decode(audio, 1, active), "greedy")
        logits.argmax.assert_called_once_with(dim=-1)
        processor.tokenizer.decode.assert_called_once_with([1, 1, 2], group_tokens=True)
        self.client.put(endpoint, json={"language_model": False})
        self.run_action("preload", "saarai")
        self.assertIsNotNone(active.decoder)
        self.assertIsNot(active.decoder, decoder)
        self.assertIs(local._active_model, active)
        self.transformers.AutoModelForCTC.from_pretrained.assert_called_once()
        self.transformers.Wav2Vec2Processor.from_pretrained.assert_called_once()

    def test_hohe_lm_arguments_and_reconfiguration(self):
        endpoint = "/providers/hohe/settings"
        processor = self.transformers.AutoProcessor.from_pretrained.return_value
        processor.tokenizer.get_vocab.return_value = {"b": 1, "a": 0}
        build = self.ctc.build_ctcdecoder
        build.side_effect = [Mock(), Mock(), Mock()]
        self.run_action("preload")
        active = local._active_model
        original = active.decoder
        build.assert_called_once_with(
            labels=["a", "b"], kenlm_model_path=str(active.snapshot / "lm/am-5gram.bin"),
            alpha=0.3, beta=0.5,
        )
        self.client.put(endpoint, json={"chunk_seconds": 8, "beam_width": 80})
        self.run_action("preload")
        original.reset_params.assert_not_called()
        self.assertIs(active.decoder, original)
        self.client.put(endpoint, json={"language_model": False})
        self.run_action("preload")
        build.assert_called_with(labels=["a", "b"])
        original.cleanup.assert_called_once()
        self.client.post(endpoint + "/reset")
        self.run_action("preload")
        self.assertEqual(build.call_args_list[0], build.call_args_list[-1])
        self.assertIs(active, local._active_model)
        self.transformers.AutoModelForCTC.from_pretrained.assert_called_once()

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
        self.assertEqual(self.client.put("/providers/saarai/settings", json={"device": "cpu"}).status_code, 409)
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
