import logging
import time
from abc import abstractmethod
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Any

from .base import TranscriptionError, TranscriptionProvider, TranscriptionResult
from .device import Device, empty_device_cache, select_device, synchronize


logger = logging.getLogger(__name__)
_local_lock = Lock()
_acoustic_files = (
    "config.json",
    "model.safetensors",
    "preprocessor_config.json",
    "tokenizer_config.json",
    "vocab.json",
    "special_tokens_map.json",
    "added_tokens.json",
)


@dataclass
class _LoadedModel:
    model_id: str
    revision: str
    device: Device
    processor: Any
    decoder: Any
    acoustic_model: Any


_active_model: _LoadedModel | None = None


def active_identity() -> tuple[str, str, Device] | None:
    # Snapshot a single published reference without waiting for inference.
    active = _active_model
    return (active.model_id, active.revision, active.device) if active else None


def _release_active_model() -> None:
    global _active_model
    active = _active_model
    _active_model = None
    if active is not None:
        device = active.device
        try:
            active.decoder.cleanup()
        finally:
            del active
            empty_device_cache(device)


class LocalCTCProvider(TranscriptionProvider):
    MODEL_ID: str
    MODEL_REVISION: str
    DECODER_FILES: tuple[str, ...]
    CHUNK_SECONDS = 20
    BEAM_WIDTH = 100

    @classmethod
    def required_files(cls) -> tuple[str, ...]:
        return _acoustic_files + cls.DECODER_FILES

    @classmethod
    def cached_files(cls, *, repair: bool = False) -> dict[str, Path]:
        from huggingface_hub import try_to_load_from_cache

        files = {}
        for name in cls.required_files():
            path = try_to_load_from_cache(cls.MODEL_ID, name, revision=cls.MODEL_REVISION)
            present = isinstance(path, str) and Path(path).is_file()
            if present and Path(path).stat().st_size:
                files[name] = Path(path)
            elif repair:
                from huggingface_hub import hf_hub_download

                files[name] = Path(hf_hub_download(
                    cls.MODEL_ID, name, revision=cls.MODEL_REVISION, force_download=present,
                ))
                if not files[name].stat().st_size:
                    raise OSError("Empty model file")
        return files

    @classmethod
    def _ensure_snapshot(cls) -> Path:
        return cls.cached_files(repair=True)["config.json"].parent

    def download(self) -> None:
        with _local_lock:
            self._ensure_snapshot()

    def preload(self, device: Device) -> None:
        with _local_lock:
            try:
                self._ensure_loaded(device)
                return
            except Exception as exc:
                error = type(exc).__name__
            # Drop the traceback and any partially initialized tensors first.
            empty_device_cache(device)
            raise TranscriptionError(f"Preload failed on {device} ({error})", code="model_unavailable")

    def unload(self) -> None:
        with _local_lock:
            if _active_model and _active_model.model_id == self.MODEL_ID:
                _release_active_model()

    def _ensure_loaded(self, device: Device) -> bool:
        """Return whether the existing model was reused. Caller holds _local_lock."""
        global _active_model
        if active_identity() == (self.MODEL_ID, self.MODEL_REVISION, device):
            return True
        _release_active_model()
        _active_model = self._load_model(device)
        return False

    def transcribe(self, audio_path: Path) -> TranscriptionResult:
        request_start = time.perf_counter()
        try:
            import soundfile
            import torch
        except (ImportError, OSError) as exc:
            raise TranscriptionError(
                "Local ASR dependencies could not be loaded. Follow the setup in README.md",
                code="dependencies_unavailable",
            ) from exc

        try:
            audio, sample_rate = soundfile.read(audio_path, dtype="float32")
        except (OSError, RuntimeError) as exc:
            raise TranscriptionError(f"Cannot read audio: {audio_path}") from exc
        if audio.ndim != 1 or sample_rate != 16000 or not len(audio):
            raise TranscriptionError("Local ASR requires nonempty mono audio sampled at 16 kHz")

        # Hold the lock across selection, model switching, and the full inference.
        with _local_lock:
            device = select_device()
            result = self._transcribe_locked(audio, sample_rate, device, request_start)
        return result

    def _transcribe_locked(
        self, audio: Any, sample_rate: int, device: Device, request_start: float
    ) -> TranscriptionResult:
        stage = "loading"
        try:
            start = time.perf_counter()
            reused = self._ensure_loaded(device)
            load_seconds = 0.0 if reused else time.perf_counter() - start
            assert _active_model is not None
            stage = "inference"
            start = time.perf_counter()
            text = self._decode(audio, sample_rate, _active_model)
            inference_seconds = time.perf_counter() - start
        except Exception as exc:
            error = f"{self.MODEL_ID} {stage} failed on {device}: {exc}"
        else:
            logger.info(
                "%s device=%s model_reused=%s load_seconds=%.3f inference_seconds=%.3f request_seconds=%.3f",
                self.MODEL_ID, device, reused, load_seconds, inference_seconds,
                time.perf_counter() - request_start,
            )
            return TranscriptionResult(
                text=text,
                provider=self.MODEL_ID,
                duration_seconds=len(audio) / sample_rate,
                processing_seconds=inference_seconds,
            )

        # Leave the exception scope before eviction so its traceback cannot
        # retain inference tensors or a partially loaded acoustic model.
        try:
            _release_active_model()
            if stage == "loading":
                empty_device_cache(device)
        except Exception:
            logger.warning("Local ASR device cleanup failed", exc_info=True)
        if device == "mps":
            error += ". Retry the full request with STT_DEVICE=cpu"
        raise TranscriptionError(error, code="model_unavailable" if stage == "loading" else "inference_failed")

    def _load_model(self, device: Device) -> _LoadedModel:
        try:
            import kenlm  # pyctcdecode only warns if KenLM is missing.
            import pyctcdecode
            from transformers import AutoModelForCTC
        except (ImportError, OSError) as exc:
            raise TranscriptionError(f"Check local ASR dependencies in README.md ({exc})") from exc

        snapshot = self._ensure_snapshot()
        processor, decoder = self._load_decoder(snapshot)
        try:
            model = AutoModelForCTC.from_pretrained(snapshot).to(device).eval()
            synchronize(device)
        except BaseException:
            decoder.cleanup()
            raise
        return _LoadedModel(self.MODEL_ID, self.MODEL_REVISION, device, processor, decoder, model)

    def _decode(self, audio: Any, sample_rate: int, active: _LoadedModel) -> str:
        import torch

        chunk_size = self.CHUNK_SECONDS * sample_rate
        transcripts = []
        for offset in range(0, len(audio), chunk_size):
            chunk = audio[offset:offset + chunk_size]
            inputs = active.processor(chunk, sampling_rate=sample_rate, return_tensors="pt").to(active.device)
            with torch.inference_mode():
                logits = active.acoustic_model(**inputs).logits
            transcripts.append(
                active.decoder.decode(logits[0].float().cpu().numpy(), beam_width=self.BEAM_WIDTH)
            )
        synchronize(active.device)
        return " ".join(transcripts).strip()

    @abstractmethod
    def _load_decoder(self, snapshot: Path):
        raise NotImplementedError
