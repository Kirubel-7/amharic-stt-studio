import logging
import time
import wave
from pathlib import Path

from google import genai
from google.genai.errors import APIError
from google.genai.interactions import Interaction

from . import credentials
from .base import TranscriptionError, TranscriptionProvider, TranscriptionResult


logger = logging.getLogger(__name__)


class GeminiProvider(TranscriptionProvider):

    MODEL_ID = "gemini-transcribe-1"

    def __init__(self):
        api_key = credentials.resolve().key

        if not api_key:
            raise TranscriptionError(
                "Store a Gemini key or set GEMINI_API_KEY or GOOGLE_API_KEY", code="missing_credentials"
            )

        self.client = genai.Client(
            api_key=api_key.get_secret_value(),
            http_options={"api_version": "v1beta"}
        )

    def transcribe(self, audio_path: Path) -> TranscriptionResult:

        try:
            with wave.open(str(audio_path), "rb") as audio:
                duration = audio.getnframes() / audio.getframerate()
        except (OSError, EOFError, wave.Error) as exc:
            raise TranscriptionError(f"Cannot read PCM WAV: {audio_path}") from exc
        if not duration:
            raise TranscriptionError("The WAV file contains no audio")

        start = time.perf_counter()
        upload_name = None
        try:
            uploaded = self.client.files.upload(file=str(audio_path))
            upload_name = uploaded.name
            if not upload_name or not uploaded.uri or not uploaded.mime_type:
                raise TranscriptionError("Gemini Files API returned incomplete upload metadata")

            response = self.client.interactions.create(
                model=self.MODEL_ID,
                stream=False,
                input=[
                    {
                        "type": "audio",
                        "uri": uploaded.uri,
                        "mime_type": uploaded.mime_type
                    }
                ],
                generation_config={
                    "transcription_config": {
                        "language_codes": ["am-ET"],
                        "mode": {"type": "verbatim"}
                    }
                }
            )
            if not isinstance(response, Interaction):
                response.close()
                raise TranscriptionError("Gemini returned a stream for a non-streaming request")

            transcript = response.output_text
            if not transcript or not transcript.strip():
                raise TranscriptionError("Gemini returned no transcription")

            usage = response.usage
            return TranscriptionResult(
                text=transcript,
                provider=self.MODEL_ID,
                duration_seconds=duration,
                processing_seconds=time.perf_counter() - start,
                input_tokens=usage.total_input_tokens if usage else None,
                output_tokens=usage.total_output_tokens if usage else None,
            )
        except APIError as exc:
            raise TranscriptionError(
                f"Gemini API request failed (HTTP {exc.code})",
                code="upstream_error", upstream_status=exc.code,
            ) from None
        except TranscriptionError:
            raise
        except Exception as exc:
            raise TranscriptionError(f"Gemini request failed ({type(exc).__name__})") from None
        finally:
            if upload_name:
                try:
                    self.client.files.delete(name=upload_name)
                except Exception as exc:
                    logger.warning("Gemini upload cleanup failed (%s)", type(exc).__name__)
