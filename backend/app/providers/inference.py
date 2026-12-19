"""Immutable local inference preferences, independent of project contents."""
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .device import DeviceRequest


class InferenceSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, allow_inf_nan=False)

    device: DeviceRequest | None = None
    chunk_seconds: int = Field(default=20, ge=5, le=30)
    batch_size: Literal[1, 2, 4] = 1
    strategy: Literal["greedy", "beam"] = "beam"
    language_model: bool = True
    beam_width: int | None = Field(default=None, ge=2, le=200)
    alpha: float | None = Field(default=None, ge=0, le=2)
    beta: float | None = Field(default=None, ge=-2, le=3)

    @field_validator("batch_size", mode="before")
    @classmethod
    def integer_batch_size(cls, value):
        if type(value) is not int:
            raise ValueError("batch_size must be an integer")
        return value

    @model_validator(mode="after")
    def compatible(self):
        if self.strategy == "greedy" and (self.language_model or self.beam_width is not None):
            raise ValueError("Greedy decoding requires language_model=false and no beam_width.")
        if not self.language_model and (self.alpha is not None or self.beta is not None):
            raise ValueError("Alpha and beta require the language model.")
        return self

    def resolved(self, provider_id: str) -> "InferenceSettings":
        defaults = DEFAULTS[provider_id]
        return self.model_copy(update={
            "beam_width": defaults.beam_width if self.strategy == "beam" and self.beam_width is None else self.beam_width,
            "alpha": defaults.alpha if self.language_model and self.alpha is None else self.alpha,
            "beta": defaults.beta if self.language_model and self.beta is None else self.beta,
        })


# SaarAI's pinned language_model/attrs.json and Hohe's five-gram decoder.
DEFAULTS = {
    "hohe": InferenceSettings(beam_width=100, alpha=0.3, beta=0.5),
    "saarai": InferenceSettings(beam_width=100, alpha=0.5, beta=1.5),
}


def read_settings(provider_id: str) -> InferenceSettings:
    from .. import projects

    # Standalone provider calls can precede the first FastAPI startup/migration.
    if not projects.DATABASE.exists():
        return DEFAULTS[provider_id]
    with projects.connect() as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inference_settings'").fetchone():
            return DEFAULTS[provider_id]
        row = db.execute("SELECT settings FROM inference_settings WHERE provider_id=?", (provider_id,)).fetchone()
    return InferenceSettings.model_validate_json(row[0]).resolved(provider_id) if row else DEFAULTS[provider_id]


def save_settings(provider_id: str, settings: InferenceSettings | None) -> None:
    from ..projects import connect

    with connect() as db:
        if settings is None:
            db.execute("DELETE FROM inference_settings WHERE provider_id=?", (provider_id,))
        else:
            db.execute("""INSERT INTO inference_settings(provider_id, settings) VALUES (?, ?)
                          ON CONFLICT(provider_id) DO UPDATE SET settings=excluded.settings""",
                       (provider_id, settings.model_dump_json()))
