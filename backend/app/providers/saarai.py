from pathlib import Path

from .local import LocalCTCProvider


class SaarAIProvider(LocalCTCProvider):
    MODEL_ID = "SaarAI/Amharic-ASR-v3"
    MODEL_REVISION = "38d52c07a96e101b049c592b92c46876739c338c"
    DECODER_FILES = (
        "alphabet.json",
        "language_model/amh_4gram.bin",
        "language_model/attrs.json",
        "language_model/unigrams.txt",
    )

    def _load_decoder(self, snapshot: Path):
        from pyctcdecode import BeamSearchDecoderCTC
        from transformers import Wav2Vec2Processor

        processor = Wav2Vec2Processor.from_pretrained(snapshot)
        decoder = BeamSearchDecoderCTC.load_from_dir(str(snapshot), unigram_encoding="utf-8")
        return processor, decoder
