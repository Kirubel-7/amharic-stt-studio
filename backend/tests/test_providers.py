import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from google.genai.interactions import Interaction

from app.providers import create_provider
from app.providers.base import TranscriptionError, TranscriptionProvider, TranscriptionResult
from app.providers.gemini import GeminiProvider
from app.providers.hohe import HoheProvider
from app.providers.saarai import SaarAIProvider


class ProviderSelectionTests(unittest.TestCase):
    def test_local_providers_are_created_without_loading_dependencies(self):
        with patch.dict("sys.modules", {"torch": None, "transformers": None}):
            self.assertIsInstance(create_provider("hohe"), HoheProvider)
            self.assertIsInstance(create_provider("saarai"), SaarAIProvider)

    def test_unknown_provider_raises(self):
        with self.assertRaisesRegex(TranscriptionError, "Choose from gemini, hohe, saarai"):
            create_provider("unknown")

    def test_gemini_reports_missing_credentials(self):
        self.enterContext(patch("app.providers.credentials._native_store", side_effect=RuntimeError))
        with patch.dict("os.environ", clear=True):
            with self.assertRaisesRegex(TranscriptionError, "GEMINI_API_KEY"):
                create_provider("gemini")

    def test_local_provider_reports_missing_dependencies(self):
        with patch.dict("sys.modules", {"torch": None}):
            with self.assertRaisesRegex(TranscriptionError, "Local ASR dependencies"):
                create_provider("hohe").transcribe(Path("unused.wav"))


class GeminiContractTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("app.providers.credentials._native_store", side_effect=RuntimeError))
        with tempfile.NamedTemporaryFile(suffix=".wav", dir=Path.cwd(), delete=False) as temp:
            self.audio = Path(temp.name)
            self.addCleanup(self.audio.unlink)
            with wave.open(temp, "wb") as audio:
                audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                audio.writeframes(bytes(32000))

        self.client = Mock()
        self.client.files.upload.return_value = SimpleNamespace(
            name="files/test", uri="https://example.invalid/test", mime_type="audio/wav"
        )
        with patch.dict("os.environ", {"GEMINI_API_KEY": "mock"}):
            with patch("app.providers.gemini.genai.Client", return_value=self.client):
                self.provider = create_provider("gemini")

    def test_non_streaming_verbatim_request_and_optional_usage(self):
        response = Interaction(status="completed")
        response.output_text = "ሰላም"
        self.client.interactions.create.return_value = response
        self.assertIsInstance(self.provider, GeminiProvider)
        self.assertIsInstance(self.provider, TranscriptionProvider)
        result = self.provider.transcribe(self.audio)
        self.assertIsInstance(result, TranscriptionResult)
        self.assertEqual(result.text, "ሰላም")
        self.assertEqual(result.provider, "gemini-transcribe-1")
        self.assertEqual(result.duration_seconds, 1.0)
        self.assertGreaterEqual(result.processing_seconds, 0.0)
        self.assertIsNone(result.input_tokens)
        self.assertIsNone(result.output_tokens)
        self.client.interactions.create.assert_called_once_with(
            model="gemini-transcribe-1",
            stream=False,
            input=[{
                "type": "audio",
                "uri": "https://example.invalid/test",
                "mime_type": "audio/wav",
            }],
            generation_config={
                "transcription_config": {
                    "language_codes": ["am-ET"],
                    "mode": {"type": "verbatim"},
                }
            },
        )
        self.client.files.delete.assert_called_once_with(name="files/test")

    def test_incomplete_upload_skips_interaction_and_cleans_up(self):
        self.client.files.upload.return_value.uri = None
        with self.assertRaisesRegex(TranscriptionError, "incomplete upload"):
            self.provider.transcribe(self.audio)
        self.client.interactions.create.assert_not_called()
        self.client.files.delete.assert_called_once_with(name="files/test")

    def test_cleanup_error_preserves_transcription_failure(self):
        self.client.files.delete.side_effect = RuntimeError("cleanup failed")
        self.client.interactions.create.return_value = Interaction(status="completed")
        with self.assertLogs("app.providers.gemini", level="WARNING"):
            with self.assertRaisesRegex(TranscriptionError, "no transcription"):
                self.provider.transcribe(self.audio)
        self.client.files.delete.assert_called_once_with(name="files/test")

    def test_unexpected_stream_is_closed_and_upload_is_deleted(self):
        stream = Mock()
        self.client.interactions.create.return_value = stream
        with self.assertRaisesRegex(TranscriptionError, "returned a stream"):
            self.provider.transcribe(self.audio)
        stream.close.assert_called_once_with()
        self.client.files.delete.assert_called_once_with(name="files/test")
