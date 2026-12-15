from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path


class TranscriptionError(RuntimeError):
    """A provider cannot complete a transcription."""

    def __init__(self, message: str, *, code: str = "inference_failed", upstream_status: int | None = None):
        super().__init__(message)
        self.code = code
        self.upstream_status = upstream_status


@dataclass
class TranscriptionResult:
    text: str
    provider: str
    duration_seconds: float
    processing_seconds: float
    input_tokens: int | None = None
    output_tokens: int | None = None


class TranscriptionProvider(ABC):

    @abstractmethod
    def transcribe(self, audio_path: Path) -> TranscriptionResult:
        pass
