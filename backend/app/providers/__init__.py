from .base import TranscriptionError, TranscriptionProvider
from .gemini import GeminiProvider
from .hohe import HoheProvider
from .saarai import SaarAIProvider


_PROVIDERS: dict[str, type[TranscriptionProvider]] = {
    "gemini": GeminiProvider,
    "hohe": HoheProvider,
    "saarai": SaarAIProvider,
}


def create_provider(name: str) -> TranscriptionProvider:
    """Create exactly the requested provider."""
    try:
        provider = _PROVIDERS[name]
    except KeyError:
        raise TranscriptionError(
            f"Unknown transcription provider {name!r}. Choose from {', '.join(_PROVIDERS)}"
        ) from None
    return provider()
