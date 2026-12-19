import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from app.providers import create_provider, local
from app.providers.base import TranscriptionError
from app.providers.device import select_device
from app.providers.inference import DEFAULTS


class LocalLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.audio = Path("test.wav")
        samples = MagicMock(ndim=1)
        samples.__len__.return_value = 16000
        fake_soundfile = SimpleNamespace(read=Mock(return_value=(samples, 16000)))
        self.enterContext(patch.dict("sys.modules", {"soundfile": fake_soundfile, "torch": Mock()}))
        self.enterContext(patch.object(local, "_active_model", None))
        self.enterContext(patch.object(local, "read_settings", side_effect=DEFAULTS.__getitem__))
        self.enterContext(patch.object(local, "select_device", return_value="cpu"))
        self.enterContext(patch.object(local, "empty_device_cache"))
        self.load = self.enterContext(
            patch.object(local.LocalCTCProvider, "_load_model", autospec=True, side_effect=self.loaded)
        )
        self.decode = self.enterContext(
            patch.object(local.LocalCTCProvider, "_decode", return_value="transcript")
        )

    @staticmethod
    def loaded(provider, device):
        return local._LoadedModel(
            provider.MODEL_ID, provider.MODEL_REVISION, device, Mock(), Mock(), Mock()
        )

    def test_transcription_reuses_preload_and_unload_waits_for_decode(self):
        provider = create_provider("saarai")
        provider.preload("cpu")
        active = local._active_model
        entered, release, unloading = Event(), Event(), Event()

        def decode(audio, rate, model):
            self.assertIs(model, active)
            entered.set()
            self.assertTrue(release.wait(5))
            return "transcript"

        def unload():
            unloading.set()
            provider.unload()

        self.decode.side_effect = decode
        with ThreadPoolExecutor(max_workers=2) as pool:
            inference = pool.submit(create_provider("saarai").transcribe, self.audio)
            try:
                self.assertTrue(entered.wait(5))
                eviction = pool.submit(unload)
                self.assertTrue(unloading.wait(5))
                self.assertFalse(eviction.done())
                active.decoder.cleanup.assert_not_called()
            finally:
                release.set()
            self.assertEqual(inference.result(timeout=5).text, "transcript")
            eviction.result(timeout=5)
        self.load.assert_called_once()
        active.decoder.cleanup.assert_called_once()
        self.assertIsNone(local._active_model)

    def test_factory_instances_reuse_then_switch_back(self):
        create_provider("saarai").transcribe(self.audio)
        saarai = local._active_model
        self.assertIsNotNone(saarai)
        create_provider("saarai").transcribe(self.audio)
        self.assertIs(local._active_model, saarai)
        self.assertEqual(self.load.call_count, 1)
        assert saarai is not None
        def load_after_release(provider, device):
            saarai.decoder.cleanup.assert_called_once_with()
            return self.loaded(provider, device)

        self.load.side_effect = load_after_release
        create_provider("hohe").transcribe(self.audio)
        create_provider("saarai").transcribe(self.audio)
        self.assertEqual(self.load.call_count, 3)
        self.assertIsNot(local._active_model, saarai)

    def test_failed_switch_leaves_empty_slot_for_retry(self):
        create_provider("hohe").transcribe(self.audio)
        previous = local._active_model
        assert previous is not None
        self.load.side_effect = RuntimeError("load failed")
        with self.assertRaisesRegex(TranscriptionError, "loading failed on cpu"):
            create_provider("saarai").transcribe(self.audio)
        previous.decoder.cleanup.assert_called_once_with()
        self.assertIsNone(local._active_model)
        self.load.side_effect = self.loaded
        create_provider("saarai").transcribe(self.audio)
        self.assertIsNotNone(local._active_model)

    def test_failed_inference_evicts_model_and_reloads_on_retry(self):
        self.decode.side_effect = RuntimeError("inference failed")
        with self.assertRaisesRegex(TranscriptionError, "inference failed on cpu"):
            create_provider("hohe").transcribe(self.audio)
        active = self.decode.call_args.args[-1]
        active.decoder.cleanup.assert_called_once_with()
        self.assertIsNone(local._active_model)
        self.decode.side_effect = None
        create_provider("hohe").transcribe(self.audio)
        self.assertEqual(self.load.call_count, 2)

    def test_allocation_failure_evicts_without_retry_or_batch_fallback(self):
        settings = DEFAULTS["hohe"].model_copy(update={"batch_size": 4})
        for device, failure in (
            ("cpu", MemoryError()),
            ("cpu", RuntimeError("DefaultCPUAllocator: can't allocate memory")),
            ("cuda", RuntimeError("CUDA out of memory")),
            ("mps", RuntimeError("MPS backend out of memory")),
        ):
            with (
                self.subTest(device=device),
                patch.object(local, "read_settings", return_value=settings),
                patch.object(local, "select_device", return_value=device),
                patch.object(local, "empty_device_cache") as cleanup,
            ):
                self.decode.reset_mock()
                self.decode.side_effect = failure
                with self.assertRaisesRegex(TranscriptionError, "batch_size or chunk_seconds") as caught:
                    create_provider("hohe").transcribe(self.audio)
                self.assertEqual(caught.exception.code, "out_of_memory")
                self.decode.assert_called_once()
                self.assertEqual(self.decode.call_args.args[-1].settings.batch_size, 4)
                self.assertIsNone(local._active_model)
                cleanup.assert_called_once_with(device)

    def test_mps_failure_tells_caller_to_retry_on_cpu(self):
        with patch.object(local, "select_device", return_value="mps"):
            self.decode.side_effect = NotImplementedError("operator unavailable")
            with self.assertRaisesRegex(TranscriptionError, "Retry the full request with STT_DEVICE=cpu"):
                create_provider("hohe").transcribe(self.audio)
        self.assertIsNone(local._active_model)

    def test_switch_waits_for_inference(self):
        entered, release, second_started = Event(), Event(), Event()

        def decode(audio, rate, active):
            if active.model_id == "SaarAI/Amharic-ASR-v3":
                entered.set()
                if not release.wait(5):
                    raise RuntimeError("test timed out")
            return "transcript"

        def transcribe_hohe():
            second_started.set()
            return create_provider("hohe").transcribe(self.audio)

        self.decode.side_effect = decode
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(create_provider("saarai").transcribe, self.audio)
            try:
                self.assertTrue(entered.wait(5))
                self.assertTrue(local._local_lock.locked())
                second = pool.submit(transcribe_hohe)
                self.assertTrue(second_started.wait(5))
                self.assertEqual(self.load.call_count, 1)
                self.assertFalse(second.done())
            finally:
                release.set()
            self.assertEqual(first.result(timeout=5).provider, "SaarAI/Amharic-ASR-v3")
            self.assertEqual(second.result(timeout=5).provider, "snapwre/hohe-asr-amharic")
        self.assertEqual(self.load.call_count, 2)


class DeviceSelectionTests(unittest.TestCase):
    def test_auto_prioritizes_cuda_then_mps_then_cpu(self):
        for cuda, mps, expected in [(True, True, "cuda"), (False, True, "mps"), (False, False, "cpu")]:
            with self.subTest(device=expected):
                torch = Mock()
                torch.cuda.is_available.return_value = cuda
                torch.backends.mps.is_available.return_value = mps
                with patch.dict("sys.modules", {"torch": torch}), patch.dict("os.environ", {"STT_DEVICE": "auto"}):
                    self.assertEqual(select_device(), expected)

    def test_cpu_override_and_unavailable_explicit_mps(self):
        torch = Mock()
        torch.backends.mps.is_available.return_value = False
        with patch.dict("sys.modules", {"torch": torch}):
            with patch.dict("os.environ", {"STT_DEVICE": "cpu"}):
                self.assertEqual(select_device(), "cpu")
                torch.cuda.is_available.assert_not_called()
            with patch.dict("os.environ", {"STT_DEVICE": "mps"}):
                with self.assertRaisesRegex(TranscriptionError, "mps is unavailable"):
                    select_device()
