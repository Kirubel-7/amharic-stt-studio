from pathlib import Path

from .inference import DEFAULTS, InferenceSettings
from .local import LocalCTCProvider


class SaarAIProvider(LocalCTCProvider):
    PROVIDER_ID = "saarai"
    MODEL_ID = "SaarAI/Amharic-ASR-v3"
    MODEL_REVISION = "38d52c07a96e101b049c592b92c46876739c338c"
    DECODER_FILES = (
        "alphabet.json",
        "language_model/amh_4gram.bin",
        "language_model/attrs.json",
        "language_model/unigrams.txt",
    )

    def _load_processor(self, snapshot: Path):
        from transformers import Wav2Vec2Processor

        return Wav2Vec2Processor.from_pretrained(snapshot)

    def _beam_decoder(self, snapshot: Path, processor, settings: InferenceSettings):
        from pyctcdecode import Alphabet, BeamSearchDecoderCTC

        if not settings.language_model:
            return BeamSearchDecoderCTC(Alphabet.loads((snapshot / "alphabet.json").read_text(encoding="utf-8")))
        decoder = BeamSearchDecoderCTC.load_from_dir(str(snapshot), unigram_encoding="utf-8")
        defaults = DEFAULTS[self.PROVIDER_ID]
        if (settings.alpha, settings.beta) != (defaults.alpha, defaults.beta):
            try:
                decoder.reset_params(alpha=settings.alpha, beta=settings.beta)
            except Exception:
                decoder.cleanup()
                raise
        return decoder
