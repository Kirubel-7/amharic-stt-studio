"""Process-local management of the same model used by segment transcription."""
import logging
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from threading import BoundedSemaphore, Lock
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

from .providers import provider_class
from .providers.base import TranscriptionError
from .providers.device import Device, select_device
from .providers.local import LocalCTCProvider, active_identity


router = APIRouter(prefix="/providers/{provider_id}")
local_slots = BoundedSemaphore(1)
_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="model")
_state_lock = Lock()
logger = logging.getLogger(__name__)
Action = Literal["download", "preload", "unload"]
DeviceRequest = Literal["auto", "cpu", "cuda", "mps"]


class PreloadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device: DeviceRequest | None = None


@dataclass(frozen=True)
class Operation:
    id: UUID
    action: Action
    state: Literal["running", "succeeded", "failed"]
    error: str | None = None


@dataclass(frozen=True)
class ActiveModel:
    model_id: str
    revision: str
    device: Device


@dataclass(frozen=True)
class ModelStatus:
    provider_id: str
    download_state: Literal["missing", "incomplete", "ready", "unknown"]
    cached_files: int | None
    required_files: int
    cache_error: str | None
    runtime_state: Literal["loaded", "unloaded"]
    active_model: ActiveModel | None
    operation: Operation | None


_operations: dict[str, Operation] = {}


def _local(provider_id: str) -> type[LocalCTCProvider]:
    try:
        cls = provider_class(provider_id)
    except TranscriptionError:
        raise HTTPException(404, "Unknown provider.") from None
    if not issubclass(cls, LocalCTCProvider):
        raise HTTPException(400, "Model management is available only for local providers.")
    return cls


@router.get("/status")
def status(provider_id: str) -> ModelStatus:
    cls = _local(provider_id)
    total = len(cls.required_files())
    with _state_lock:
        operation = _operations.get(provider_id)
        active = active_identity()
    cache_error = None
    try:
        count = len(cls.cached_files())
        state = "ready" if count == total else "incomplete" if count else "missing"
    except (ImportError, OSError):
        count, state = None, "unknown"
        cache_error = "Check huggingface_hub installation and cache permissions."
    loaded = active and active[:2] == (cls.MODEL_ID, cls.MODEL_REVISION)
    return ModelStatus(
        provider_id, state, count, total, cache_error, "loaded" if loaded else "unloaded",
        ActiveModel(*active) if active else None, operation,
    )


def _run(provider_id: str, provider: LocalCTCProvider, op: Operation, device: DeviceRequest | None):
    error = None
    try:
        if op.action == "download":
            provider.download()
        elif op.action == "preload":
            try:
                selected = select_device(device)
            except TranscriptionError as exc:
                error = str(exc)
            else:
                provider.preload(selected)
        else:
            provider.unload()
    except ImportError:
        error = "Install the local ASR dependencies from requirements-local.txt and restart the backend."
    except Exception as exc:
        logger.warning("%s %s failed (%s)", provider_id, op.action, type(exc).__name__)
        error = {
            "download": "Check network access, HF_HUB_OFFLINE, free disk space and cache permissions, then retry.",
            "preload": "Check local dependencies, download the model files and retry on CPU with enough memory.",
            "unload": "Resource cleanup failed. Restart the backend if memory remains occupied.",
        }[op.action]
    finally:
        with _state_lock:
            _operations[provider_id] = replace(op, state="failed" if error else "succeeded", error=error)
            local_slots.release()


def _start(provider_id: str, action: Action, device: DeviceRequest | None = None) -> Operation:
    provider = _local(provider_id)()
    with _state_lock:
        current = _operations.get(provider_id)
        if action == "download" and current and current.action == action and current.state == "running":
            return current
        if not local_slots.acquire(blocking=False):
            raise HTTPException(409, "Local model busy. Retry after the current operation or transcription.")
        try:
            op = Operation(uuid4(), action, "running")
            _worker.submit(_run, provider_id, provider, op, device)
        except Exception:
            local_slots.release()
            raise HTTPException(503, "Could not start model operation. Retry shortly.") from None
        _operations[provider_id] = op
        return op


@router.post("/download", status_code=202)
def download(provider_id: str) -> Operation:
    return _start(provider_id, "download")


@router.post("/preload", status_code=202, max_body_size=4096)
def preload(provider_id: str, body: PreloadRequest | None = None) -> Operation:
    return _start(provider_id, "preload", body.device if body else None)


@router.post("/unload", status_code=202)
def unload(provider_id: str) -> Operation:
    return _start(provider_id, "unload")
