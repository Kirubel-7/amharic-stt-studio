"""Process-local management of the same model used by segment transcription."""
import logging
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from threading import BoundedSemaphore, Lock
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

from .providers import provider_class
from .providers.base import TranscriptionError
from .providers.device import Device, DeviceRequest, device_preference
from .providers.inference import DEFAULTS, InferenceSettings, read_settings, save_settings
from .providers.local import LocalCTCProvider, active_identity


router = APIRouter(prefix="/providers/{provider_id}")
local_slots = BoundedSemaphore(1)
_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="model")
_state_lock = Lock()
logger = logging.getLogger(__name__)
Action = Literal["download", "preload", "unload"]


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


class SettingsResponse(BaseModel):
    provider_id: str
    current: InferenceSettings
    defaults: InferenceSettings
    effective_device: DeviceRequest | None
    constraints: dict


def _settings_response(provider_id: str, current: InferenceSettings) -> SettingsResponse:
    try:
        preference = device_preference(current.device)
    except TranscriptionError:
        preference = None  # An invalid STT_DEVICE must not prevent correcting the preference.
    return SettingsResponse(
        provider_id=provider_id, current=current, defaults=DEFAULTS[provider_id],
        effective_device=preference,
        constraints={
            "parameters": InferenceSettings.model_json_schema()["properties"],
            "beam_only": ["beam_width", "language_model"],
            "requires_language_model": ["alpha", "beta"],
        },
    )


@router.get("/settings")
def settings(provider_id: str) -> SettingsResponse:
    _local(provider_id)
    try:
        current = read_settings(provider_id)
    except (sqlite3.Error, ValueError):
        raise HTTPException(503, "Cannot read inference settings. Check storage or reset the provider.") from None
    return _settings_response(provider_id, current)


def _write_settings(provider_id: str, body: InferenceSettings | None) -> SettingsResponse:
    _local(provider_id)
    if not local_slots.acquire(blocking=False):
        raise HTTPException(409, "Local model busy. Retry after the current operation or transcription.")
    try:
        current = body.resolved(provider_id) if body else None
        save_settings(provider_id, current)
        return _settings_response(provider_id, current or DEFAULTS[provider_id])
    except sqlite3.Error:
        raise HTTPException(503, "Cannot save inference settings. Check database access and disk space.") from None
    finally:
        local_slots.release()


@router.put("/settings", max_body_size=4096)
def replace_settings(provider_id: str, body: InferenceSettings) -> SettingsResponse:
    return _write_settings(provider_id, body)


@router.post("/settings/reset")
def reset_settings(provider_id: str) -> SettingsResponse:
    return _write_settings(provider_id, None)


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
            applied = provider.preload(device)
            if device is not None:
                save_settings(provider_id, applied)
        else:
            provider.unload()
    except TranscriptionError as exc:
        error = str(exc) if exc.code == "device_unavailable" else (
            "Check local dependencies, download the model files and retry on CPU with enough memory."
        )
    except sqlite3.Error:
        error = "Cannot access inference settings. Check database access and disk space."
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
