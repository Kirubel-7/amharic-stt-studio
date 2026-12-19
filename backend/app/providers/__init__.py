from dataclasses import dataclass
from typing import Literal, cast

from .base import TranscriptionError, TranscriptionProvider
from .gemini import GeminiProvider
from .hohe import HoheProvider
from .local import LocalCTCProvider
from .saarai import SaarAIProvider


ProviderName = Literal["gemini", "saarai", "hohe"]
ProviderType = Literal["local", "cloud"]
CapabilityStatus = Literal["unsupported", "planned", "implemented"]


@dataclass(frozen=True)
class ProviderCapabilities:
    download: CapabilityStatus = "unsupported"
    preload: CapabilityStatus = "unsupported"
    unload: CapabilityStatus = "unsupported"
    device_selection: CapabilityStatus = "unsupported"
    api_key_configuration: CapabilityStatus = "unsupported"
    connection_test: CapabilityStatus = "unsupported"
    advanced_inference: CapabilityStatus = "unsupported"


@dataclass(frozen=True)
class ProviderMetadata:
    id: ProviderName
    display_name: str
    model_id: str
    provider_type: ProviderType
    model_revision: str | None
    capabilities: ProviderCapabilities


@dataclass(frozen=True)
class _Registration:
    provider: type[GeminiProvider | LocalCTCProvider]
    display_name: str
    provider_type: ProviderType
    capabilities: ProviderCapabilities


_LOCAL = ProviderCapabilities(
    download="implemented", preload="implemented", unload="implemented",
    device_selection="implemented", advanced_inference="implemented",
)
_PROVIDERS: dict[ProviderName, _Registration] = {
    "gemini": _Registration(
        GeminiProvider, "Gemini", "cloud",
        ProviderCapabilities(api_key_configuration="implemented", connection_test="implemented"),
    ),
    HoheProvider.PROVIDER_ID: _Registration(HoheProvider, "Hohe", "local", _LOCAL),
    SaarAIProvider.PROVIDER_ID: _Registration(SaarAIProvider, "SaarAI", "local", _LOCAL),
}


def list_providers() -> list[ProviderMetadata]:
    """Read static class metadata without creating clients or loading models."""
    return [
        ProviderMetadata(
            id=name,
            display_name=entry.display_name,
            model_id=entry.provider.MODEL_ID,
            provider_type=entry.provider_type,
            model_revision=getattr(entry.provider, "MODEL_REVISION", None),
            capabilities=entry.capabilities,
        )
        for name, entry in _PROVIDERS.items()
    ]


def provider_class(name: str) -> type[GeminiProvider | LocalCTCProvider]:
    try:
        return _PROVIDERS[cast(ProviderName, name)].provider
    except KeyError:
        raise TranscriptionError(
            f"Unknown transcription provider {name!r}. Choose from {', '.join(_PROVIDERS)}"
        ) from None


def create_provider(name: str) -> TranscriptionProvider:
    """Create exactly the requested provider."""
    return provider_class(name)()
