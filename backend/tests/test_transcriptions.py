import os
import shutil
import struct
import tempfile
import unittest
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch
from uuid import UUID, uuid4

from fastapi.testclient import TestClient

from app import media, transcriptions
from app.main import app
from app.providers.base import TranscriptionError, TranscriptionResult


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg and FFprobe are required")
class TranscriptionEndpointTests(unittest.TestCase):
    def setUp(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = work / "media"
        self.enterContext(patch.object(media, "MEDIA_ROOT", self.root))
        self.client = self.enterContext(TestClient(app, base_url="http://localhost", client=("127.0.0.1", 54123)))
        source = work / "source.wav"
        samples = [index % 65536 - 32768 for index in range(16008)]
        with wave.open(str(source), "wb") as audio:
            audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            audio.writeframes(struct.pack(f"<{len(samples)}h", *samples))
        imported = self.client.post("/media/upload?filename=source.wav", content=source.read_bytes(),
                                    headers={"Content-Type": "application/octet-stream"})
        self.assertEqual(imported.status_code, 201, imported.text)
        self.media_id: str = imported.json()["id"]
        folder = media.media_folder(UUID(self.media_id))
        self.original = folder / "source"
        self.prepared = folder / "audio-speech.wav"
        # PCM with known sample positions and a final half-millisecond matches the media timeline.
        self.prepared.write_bytes(source.read_bytes())
        self.start = 137
        self.end = 481
        self.payload = {
            "media_id": self.media_id, "segment_id": f"{self.media_id}:initial",
            "start_ms": self.start, "end_ms": self.end, "provider": "hohe",
        }

    def request(self, **changes):
        return self.client.post("/transcriptions", json={**self.payload, **changes})

    def test_exact_sample_extraction_response_and_cleanup(self):
        original_bytes, prepared_bytes = self.original.read_bytes(), self.prepared.read_bytes()
        clips = []
        with wave.open(str(self.prepared), "rb") as audio:
            audio.setpos(self.start * 16)
            expected = audio.readframes((self.end - self.start) * 16)

        def inspect(clip):
            clips.append(clip)
            self.assertTrue(clip.is_file())
            with wave.open(str(clip), "rb") as audio:
                self.assertEqual((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()), (16000, 1, 2))
                self.assertEqual(audio.readframes(audio.getnframes()), expected)
            return TranscriptionResult("ሰላም ኢትዮጵያ", "snapwre/hohe-asr-amharic", 0.344, 0.25, 11, 22)

        provider = Mock()
        provider.transcribe.side_effect = inspect
        with patch.object(transcriptions, "create_provider", return_value=provider) as factory:
            response = self.request()
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(self.request().status_code, 200)
            factory.assert_called_with("hohe")
        self.assertEqual(response.json(), {
            **self.payload, "model": "snapwre/hohe-asr-amharic", "text": "ሰላም ኢትዮጵያ",
            "duration_seconds": 0.344, "processing_seconds": 0.25, "input_tokens": 11, "output_tokens": 22,
        })
        self.assertNotEqual(clips[0], clips[1])
        self.assertTrue(all(not clip.exists() for clip in clips))
        self.assertEqual(self.original.read_bytes(), original_bytes)
        self.assertEqual(self.prepared.read_bytes(), prepared_bytes)

    def test_last_rounded_millisecond_uses_only_remaining_samples(self):
        provider = Mock()

        def inspect(clip):
            with wave.open(str(clip), "rb") as audio:
                self.assertEqual(audio.getnframes(), 8)
            return TranscriptionResult("", "local-model", 8 / 16000, 0.01)

        provider.transcribe.side_effect = inspect
        with patch.object(transcriptions, "create_provider", return_value=provider):
            self.assertEqual(self.request(start_ms=1000, end_ms=1001).status_code, 200)

    def test_invalid_requests_do_not_start_extraction_or_provider(self):
        with (
            patch.object(transcriptions, "create_provider") as factory,
            patch.object(transcriptions, "extract_segment") as extract,
        ):
            for changes in (
                {"start_ms": -1}, {"start_ms": 500}, {"end_ms": self.start},
                {"start_ms": "137"}, {"end_ms": 2000}, {"start_ms": 10.5},
                {"start_ms": True}, {"provider": "unknown"}, {"segment_id": " "},
            ):
                with self.subTest(changes=changes):
                    self.assertEqual(self.request(**changes).status_code, 422)
            self.assertEqual(self.request(media_id=str(uuid4())).status_code, 404)
            self.prepared.write_bytes(b"invalid WAV")
            self.assertEqual(self.request().status_code, 422)
            self.prepared.unlink()
            self.assertEqual(self.request().status_code, 409)
            extract.assert_not_called()
            factory.assert_not_called()

    def test_failure_maps_provider_errors_and_cleans_up_audio(self):
        provider = Mock()
        clips = []
        for error, status, hint in (
            (TranscriptionError("private", code="upstream_error", upstream_status=429), 429, "quota"),
            (TranscriptionError("private", code="upstream_error", upstream_status=403), 503, "API key"),
            (TranscriptionError("private", code="model_unavailable"), 503, "could not load"),
            (TranscriptionError("private", code="out_of_memory"), 503, "batch_size or chunk_seconds"),
            (RuntimeError("private-token"), 502, "inference failed"),
        ):
            def fail(clip):
                clips.append(clip)
                raise error

            provider.transcribe.side_effect = fail
            name = "gemini" if isinstance(error, TranscriptionError) and error.upstream_status else "saarai"
            with patch.object(transcriptions, "create_provider", return_value=provider):
                response = self.request(provider=name)
            self.assertEqual(response.status_code, status)
            self.assertIn(hint, response.json()["detail"])
            self.assertNotIn("private", response.text)
            self.assertFalse(clips[-1].exists())
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_missing_credentials_reject_before_extraction(self):
        with (
            patch("app.providers.credentials._native_store", side_effect=RuntimeError),
            patch.dict(os.environ, {"GEMINI_API_KEY": "", "GOOGLE_API_KEY": ""}),
            patch.object(transcriptions, "extract_segment") as extract,
        ):
            response = self.request(provider="gemini")
        self.assertEqual(response.status_code, 503)
        self.assertIn("GEMINI_API_KEY", response.json()["detail"])
        extract.assert_not_called()

    def test_extraction_failure_does_not_call_inference_and_cleans_up(self):
        provider = Mock()

        def fail(source, clip, start_ms, frames):
            clip.write_bytes(b"partial")
            raise transcriptions.HTTPException(422, "Audio extraction failed")

        with (
            patch.object(transcriptions, "create_provider", return_value=provider),
            patch.object(transcriptions, "extract_segment", side_effect=fail),
        ):
            self.assertEqual(self.request().status_code, 422)
        provider.transcribe.assert_not_called()
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_health_and_range_playback_while_local_slot_is_busy(self):
        started, release = Event(), Event()

        def hold(clip):
            started.set()
            if not release.wait(10):
                raise RuntimeError("Test did not release transcription")
            return TranscriptionResult("ሰላም", "local-model", 0.344, 0.25)

        provider = Mock()
        provider.transcribe.side_effect = hold
        cloud = Mock()
        cloud.transcribe.return_value = TranscriptionResult("ሰላም", "gemini-transcribe-1", 0.344, 0.1, 10, 4)
        with (
            patch.object(
                transcriptions, "create_provider", side_effect={"hohe": provider, "gemini": cloud}.__getitem__
            ) as factory,
            ThreadPoolExecutor(max_workers=2) as pool,
        ):
            running = pool.submit(self.request)
            try:
                self.assertTrue(started.wait(5))
                self.assertEqual(pool.submit(self.client.get, "/health").result(timeout=3).json(), {"status": "ok"})
                response = pool.submit(
                    self.client.get, f"/media/{self.media_id}/playback", headers={"Range": "bytes=0-11"}
                ).result(timeout=3)
                self.assertEqual(response.status_code, 206)
                self.assertEqual(response.content, self.original.read_bytes()[:12])
                self.assertEqual(pool.submit(self.request, provider="saarai").result(timeout=3).status_code, 429)
                factory.assert_called_once_with("hohe")
                gemini = pool.submit(self.request, provider="gemini").result(timeout=3)
                self.assertEqual(gemini.status_code, 200, gemini.text)
                self.assertEqual(gemini.json()["input_tokens"], 10)
                self.assertEqual(gemini.json()["output_tokens"], 4)
            finally:
                release.set()
            self.assertEqual(running.result(timeout=3).status_code, 200)
