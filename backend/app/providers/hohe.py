import re
from dataclasses import replace
from pathlib import Path

from .base import TranscriptionResult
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
    MODEL_ID = "snapwre/hohe-asr-amharic"
    MODEL_REVISION = "217712df448adc0956b2d1b3f13bc30466c8733b"
    DECODER_FILES = ("lm/am-5gram.bin",)

    def transcribe(self, audio_path: Path) -> TranscriptionResult:
        result = super().transcribe(audio_path)
        return replace(result, text=clean_hohe_transcript(result.text))

    def _load_decoder(self, snapshot: Path):
        from pyctcdecode import build_ctcdecoder
        from transformers import AutoProcessor

        processor = AutoProcessor.from_pretrained(snapshot)
        vocab = processor.tokenizer.get_vocab()
        labels = sorted(vocab, key=vocab.__getitem__)
        decoder = build_ctcdecoder(
            labels=labels,
            kenlm_model_path=str(snapshot / self.DECODER_FILES[0]),
            alpha=0.3,
            beta=0.5,
        )
        return processor, decoder
