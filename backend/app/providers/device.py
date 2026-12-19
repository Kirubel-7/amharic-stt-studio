import os
from typing import Literal

from .base import TranscriptionError


Device = Literal["cuda", "mps", "cpu"]


def select_device(requested: Device | Literal["auto"] | None = None) -> Device:
    import torch

    if requested is None:
        requested = os.environ.get("STT_DEVICE", "auto")
    if requested == "cpu":
        return "cpu"
    if requested in ("auto", "cuda") and torch.cuda.is_available():
        return "cuda"
    if requested in ("auto", "mps") and torch.backends.mps.is_available():
        return "mps"
    if requested == "auto":
        return "cpu"
    if requested in ("cuda", "mps"):
        raise TranscriptionError(f"STT_DEVICE={requested} is unavailable. Use STT_DEVICE=cpu or auto")
    raise TranscriptionError("STT_DEVICE must be auto, cuda, mps, or cpu")


def synchronize(device: Device) -> None:
    import torch

    if device == "cuda":
        torch.cuda.synchronize()
    elif device == "mps":
        torch.mps.synchronize()


def empty_device_cache(device: Device) -> None:
    import torch

    if device == "cuda":
        torch.cuda.empty_cache()
    elif device == "mps":
        torch.mps.empty_cache()
