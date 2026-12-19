import re
from dataclasses import replace
from pathlib import Path

from .base import TranscriptionResult
from .inference import InferenceSettings
from .local import LocalCTCProvider


# The pinned tokenizer assigns these tokens to language, padding, and sequence
# control. [UNK] still represents an unrecognized part of the recording.
_MARKERS = ("[AMH]", "[TIR]", "[WAL]", "[SID]", "[ORM]", "[PAD]", "<s>", "</s>")
_MARKER = "(?:" + "|".join(map(re.escape, _MARKERS)) + ")"
_MARKER_RUN = re.compile(rf"([ \t]*){_MARKER}(?:[ \t]*{_MARKER})*([ \t]*)")


def clean_hohe_transcript(text: str) -> str:
    """Remove Hohe control tokens and tidy whitespace at their positions."""
    def remove_markers(match: re.Match[str]) -> str:
        left = text[match.start() - 1:match.start()] if match.start() else ""
        right = text[match.end():match.end() + 1]
        if not left or not right or left in "\r\n" or right in "\r\n":
            return ""
        return match[1] or match[2]

    return _MARKER_RUN.sub(remove_markers, text)


class HoheProvider(LocalCTCProvider):
    PROVIDER_ID = "hohe"
    MODEL_ID = "snapwre/hohe-asr-amharic"
    MODEL_REVISION = "217712df448adc0956b2d1b3f13bc30466c8733b"
    DECODER_FILES = ("lm/am-5gram.bin",)

    def transcribe(self, audio_path: Path) -> TranscriptionResult:
        result = super().transcribe(audio_path)
        return replace(result, text=clean_hohe_transcript(result.text))

    def _load_processor(self, snapshot: Path):
        from transformers import AutoProcessor

        return AutoProcessor.from_pretrained(snapshot)

    def _beam_decoder(self, snapshot: Path, processor, settings: InferenceSettings):
        from pyctcdecode import build_ctcdecoder

        vocab = processor.tokenizer.get_vocab()
        labels = sorted(vocab, key=vocab.__getitem__)
        if not settings.language_model:
            return build_ctcdecoder(labels=labels)
        return build_ctcdecoder(
            labels=labels,
            kenlm_model_path=str(snapshot / self.DECODER_FILES[0]),
            alpha=settings.alpha,
            beta=settings.beta,
        )
