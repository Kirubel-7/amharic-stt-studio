import os
from typing import Literal

from .base import TranscriptionError


Device = Literal["cuda", "mps", "cpu"]
DeviceRequest = Literal["auto", "cpu", "cuda", "mps"]


def device_preference(requested: DeviceRequest | None) -> DeviceRequest:
    value = requested if requested is not None else os.environ.get("STT_DEVICE", "auto")
    if value not in ("auto", "cpu", "cuda", "mps"):
        raise TranscriptionError("STT_DEVICE must be auto, cuda, mps, or cpu", code="device_unavailable")
    return value


def select_device(requested: DeviceRequest | None = None) -> Device:
    import torch

    requested = device_preference(requested)
    if requested == "cpu":
        return "cpu"
    if requested in ("auto", "cuda") and torch.cuda.is_available():
        return "cuda"
    if requested in ("auto", "mps") and torch.backends.mps.is_available():
        return "mps"
    if requested == "auto":
        return "cpu"
    raise TranscriptionError(f"Device {requested} is unavailable. Choose cpu or auto.", code="device_unavailable")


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
