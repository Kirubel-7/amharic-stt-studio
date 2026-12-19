import logging
import math
import wave
from pathlib import Path
from threading import BoundedSemaphore
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, StringConstraints, model_validator

from .lifecycle import local_slots as _local_slots, router as lifecycle_router
from .media import executable, local_only, media_folder, metadata, run_tool, staging_folder
from .providers import ProviderMetadata, ProviderName, TranscriptionError, create_provider, list_providers
from .providers.local import MEMORY_ERROR


router = APIRouter(dependencies=[Depends(local_only)])
logger = logging.getLogger(__name__)
router.include_router(lifecycle_router)
_gemini_slots = BoundedSemaphore(2)
_frames_per_ms = 16


@router.get("/providers")
def providers() -> list[ProviderMetadata]:
    return list_providers()


class TranscriptionRequest(BaseModel):
    media_id: UUID
    segment_id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
    start_ms: Annotated[int, Field(strict=True, ge=0)]
    end_ms: Annotated[int, Field(strict=True, gt=0)]
    provider: ProviderName

    @model_validator(mode="after")
    def ordered_range(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("end_ms must be greater than start_ms")
        return self


class SegmentTranscription(BaseModel):
    media_id: UUID
    segment_id: str
    start_ms: int
    end_ms: int
    provider: ProviderName
    model: str
    text: str
    duration_seconds: float
    processing_seconds: float
    input_tokens: int | None
    output_tokens: int | None


def pcm_frame_count(path: Path) -> int:
    try:
        with wave.open(str(path), "rb") as audio:
            frames = audio.getnframes()
            if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) == (16000, 1, 2) and frames:
                return frames
    except (OSError, EOFError, wave.Error):
        pass
    raise HTTPException(422, "Prepared audio is unreadable or invalid. Prepare the recording again.")


def extract_segment(source: Path, output: Path, start_ms: int, frames: int) -> None:
    seconds, millis = divmod(start_ms, 1000)
    run_tool([
        executable("ffmpeg"), "-v", "error", "-nostdin", "-xerror",
        "-protocol_whitelist", "file", "-f", "wav", "-ss", f"{seconds}.{millis:03d}", "-i", str(source),
        "-map", "0:a:0", "-map_metadata", "-1", "-c:a", "pcm_s16le",
        "-af", f"atrim=end_sample={frames}", str(output),
    ], 1200, "Could not extract the requested audio. Prepare the recording again.", 422)
    if pcm_frame_count(output) != frames:
        raise HTTPException(422, "The extracted audio was incomplete. Prepare the recording again.")


def provider_failure(provider: ProviderName, error: TranscriptionError) -> HTTPException:
    # Provider diagnostics may contain filesystem paths or request details.
    match error.code, error.upstream_status:
        case "missing_credentials", _:
            return HTTPException(503, "Unlock the credential store, save a Gemini key or set GEMINI_API_KEY or GOOGLE_API_KEY.")
        case "upstream_error", 429:
            return HTTPException(429, "Gemini quota or rate limit reached. Check the project's quota and retry after it resets.")
        case "upstream_error", 401 | 403:
            return HTTPException(503, "Gemini denied access. Check the backend API key and the project's model permissions.")
        case "upstream_error", 404:
            return HTTPException(503, "Gemini could not find the configured model or uploaded audio. Check model availability and retry.")
        case "upstream_error", 400 | 413:
            return HTTPException(422, "Gemini rejected this audio request. Check the model's input limits or try a shorter segment.")
        case "upstream_error", _:
            return HTTPException(502, "Gemini could not complete the request. Check connectivity and service availability, then retry.")
        case "out_of_memory", _:
            return HTTPException(503, MEMORY_ERROR)
        case "audio_memory", _:
            return HTTPException(503, "Insufficient memory. Select a shorter audio segment.")
        case "audio_too_short", _:
            return HTTPException(422, "Local transcription requires at least 35 ms of audio.")
        case "device_unavailable", _:
            return HTTPException(503, "Local device unavailable. Check provider settings and STT_DEVICE or choose CPU.")
        case "dependencies_unavailable", _:
            return HTTPException(503, "Local transcription dependencies are unavailable. Follow the local ASR installation in README.md.")
        case "model_unavailable", _:
            return HTTPException(503, f"{provider} could not load its model. Check model files, device support, and available memory.")
        case _:
            return inference_failure(provider)


def inference_failure(provider: ProviderName) -> HTTPException:
    if provider == "gemini":
        return HTTPException(502, "Gemini did not return a usable transcript. Check the connection and try the segment again.")
    return HTTPException(502, f"{provider} inference failed. Check device support and memory, or try a shorter segment.")


@router.post("/transcriptions", max_body_size=4096)
def transcribe_segment(body: TranscriptionRequest) -> SegmentTranscription:
    media = metadata(body.media_id)
    source = media_folder(body.media_id) / "audio-speech.wav"
    if not source.is_file():
        raise HTTPException(409, "Prepare the recording's transcription audio first.")
    frame_count = pcm_frame_count(source)
    # The timeline rounds source duration to milliseconds. At its final
    # millisecond, a partial sample window can end at the actual WAV boundary.
    max_ms = min(math.floor(media.duration_seconds * 1000 + 0.5), (frame_count + 8) // _frames_per_ms)
    first_frame = body.start_ms * _frames_per_ms
    frames = min(body.end_ms * _frames_per_ms, frame_count) - first_frame
    if body.end_ms > max_ms or frames <= 0:
        raise HTTPException(422, f"The segment must stay inside the prepared timeline (0–{max_ms} ms).")

    slots = _gemini_slots if body.provider == "gemini" else _local_slots
    if not slots.acquire(blocking=False):
        raise HTTPException(429, "Transcription is busy for this provider. Retry when the active request finishes.")
    try:
        try:
            provider = create_provider(body.provider)
        except TranscriptionError as exc:
            raise provider_failure(body.provider, exc) from None
        except Exception as exc:
            logger.warning("Provider initialization failed for %s (%s)", body.provider, type(exc).__name__)
            raise inference_failure(body.provider) from None

        with staging_folder() as temporary:
            clip = Path(temporary) / "segment.wav"
            extract_segment(source, clip, body.start_ms, frames)
            try:
                result = provider.transcribe(clip)
            except TranscriptionError as exc:
                raise provider_failure(body.provider, exc) from None
            except Exception as exc:
                logger.warning("Provider inference failed for %s (%s)", body.provider, type(exc).__name__)
                raise inference_failure(body.provider) from None
        return SegmentTranscription(
            **body.model_dump(), model=result.provider, text=result.text,
            duration_seconds=result.duration_seconds, processing_seconds=result.processing_seconds,
            input_tokens=result.input_tokens, output_tokens=result.output_tokens,
        )
    except OSError:
        raise HTTPException(507, "Could not access local transcription storage. Check disk space and permissions.") from None
    finally:
        slots.release()
