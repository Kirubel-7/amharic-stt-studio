from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path


class TranscriptionError(RuntimeError):
    """A provider cannot complete a transcription."""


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
