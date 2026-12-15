import unittest
from pathlib import Path
from unittest.mock import patch

from app.providers.base import TranscriptionResult
from app.providers.hohe import HoheProvider, clean_hohe_transcript


class HohePostProcessingTests(unittest.TestCase):
    def test_removes_tokenizer_control_markers_at_boundaries_and_between_words(self):
        raw = "<s>[AMH] ሰላም፣ [TIR] [WAL] እንዴት [SID] ነህ? [ORM][PAD]</s>"
        self.assertEqual(clean_hohe_transcript(raw), "ሰላም፣ እንዴት ነህ?")
        self.assertEqual(clean_hohe_transcript("[PAD][AMH]</s>"), "")

    def test_preserves_bracketed_content_unknown_tokens_and_case(self):
        text = "ሰላም [ሙዚቃ]፣ [AMHARIC] [amh] [UNK] [AMH speech] <note>"
        self.assertEqual(clean_hohe_transcript(text), text)

    def test_preserves_spelling_punctuation_and_spacing_away_from_markers(self):
        raw = "[AMH]፩፡  ጤና[PAD]።\n[AMH] አዲስ  አበባ"
        expected = "፩፡  ጤና።\nአዲስ  አበባ"
        self.assertEqual(clean_hohe_transcript(raw), expected)
        self.assertEqual(clean_hohe_transcript(expected), expected)

    def test_provider_returns_clean_text_and_preserves_result_metadata(self):
        raw = TranscriptionResult("[AMH] ሰላም", HoheProvider.MODEL_ID, 1.0, 0.1)
        with patch("app.providers.local.LocalCTCProvider.transcribe", return_value=raw):
            result = HoheProvider().transcribe(Path("test.wav"))
        self.assertEqual(result, TranscriptionResult("ሰላም", HoheProvider.MODEL_ID, 1.0, 0.1))
        self.assertEqual(raw.text, "[AMH] ሰላም")
