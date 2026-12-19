import unittest
from importlib.util import find_spec
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app.providers import HoheProvider, SaarAIProvider, local
from app.providers.inference import InferenceSettings


class ChunkBoundaryTests(unittest.TestCase):
    @patch.object(local, "synchronize")
    def test_tail_preserves_samples_across_batch_boundaries(self, _sync):
        window = 5 * 16000
        for provider in (HoheProvider(), SaarAIProvider()):
            for size in (1, 2, 4):
                settings = InferenceSettings(chunk_seconds=5, batch_size=size)
                active = SimpleNamespace(settings=settings, device="cpu")
                for ms in (0, 1, 10, 25, 35, 50):
                    with self.subTest(provider=provider.PROVIDER_ID, size=size, ms=ms):
                        audio = range(4 * window + ms * 16)
                        with patch.object(provider, "_decode_batch", return_value=[]) as decode:
                            provider._decode(audio, 16000, active)
                        batches = [call.args[0] for call in decode.call_args_list]
                        expected = [audio[i * window:(i + 1) * window] for i in range(4)]
                        if ms >= 35:
                            expected.append(audio[4 * window:])
                        else:
                            expected[-1] = audio[3 * window:]
                        self.assertEqual(batches, [expected[i:i + size] for i in range(0, len(expected), size)])

    def test_short_recording_rejected_before_loading(self):
        audio = Mock(ndim=1)
        audio.__len__ = Mock(return_value=559)
        with (
            patch.dict("sys.modules", soundfile=Mock(read=Mock(return_value=(audio, 16000))), torch=Mock()),
            patch.object(HoheProvider, "_resolve_device") as resolve,
            self.assertRaises(local.TranscriptionError) as caught,
        ):
            HoheProvider().transcribe(None)
        self.assertEqual(caught.exception.code, "audio_too_short")
        resolve.assert_not_called()


@unittest.skipUnless(find_spec("torch") and find_spec("transformers"), "Local ASR dependencies required")
class BatchTests(unittest.TestCase):
    def test_order_forward_count_and_trimmed_decodes(self):
        import torch
        from transformers.feature_extraction_utils import BatchFeature

        # Six chunks, the last one short. Size four ends with a two-row batch.
        audio = [i for i in range(1, 6) for _ in range(5)] + [6, 6]

        def process(samples, *, sampling_rate, return_tensors, padding=False, return_attention_mask=False):
            self.assertEqual((sampling_rate, return_tensors), (1, "pt"))
            self.assertEqual((padding, return_attention_mask), (size > 1, size > 1))
            rows = samples if padding else [samples]
            # Feature counts differ from sample counts and logit counts.
            counts = [7 if len(row) == 5 else 3 for row in rows]
            return BatchFeature({
                "input_features": torch.tensor([row[0] for row in rows]),
                "attention_mask": (torch.arange(max(counts))[None, :] < torch.tensor(counts)[:, None]).long(),
            })

        def forward(input_features, attention_mask):
            lengths = (attention_mask.sum(-1) + 1) // 2
            # An untrimmed decode would include token zero from padding.
            ids = input_features[:, None] * (torch.arange(max(lengths)) < lengths[:, None])
            return SimpleNamespace(logits=torch.nn.functional.one_hot(ids, 7).float())

        def decode(ids):
            self.assertEqual(len(ids), 2 if ids[0] == 6 else 4)
            self.assertEqual(set(ids), {ids[0]})
            return str(ids[0])

        for provider in (HoheProvider(), SaarAIProvider()):
            for size, passes in ((1, 6), (2, 3), (4, 2)):
                for strategy in ("greedy", "beam"):
                    with self.subTest(provider=provider.PROVIDER_ID, size=size, strategy=strategy):
                        settings = InferenceSettings(
                            chunk_seconds=5, batch_size=size, strategy=strategy,
                            language_model=strategy == "beam", beam_width=17 if strategy == "beam" else None,
                        ).resolved(provider.PROVIDER_ID)
                        model = Mock(side_effect=forward)
                        model._get_feat_extract_output_lengths.side_effect = lambda counts: (counts + 1) // 2
                        processor = Mock(side_effect=process)
                        processor.tokenizer.decode.side_effect = lambda ids, group_tokens: decode(ids)
                        decoder = Mock()
                        decoder.decode.side_effect = lambda frames, beam_width: decode(frames.argmax(-1).tolist())
                        active = local._LoadedModel(
                            provider.MODEL_ID, provider.MODEL_REVISION, "cpu", processor, decoder, model,
                            settings=settings,
                        )
                        self.assertEqual(provider._decode(audio, 1, active), "1 2 3 4 5 6")
                        self.assertEqual(model.call_count, passes)
                        self.assertEqual(processor.call_count, passes)
                        self.assertEqual(model._get_feat_extract_output_lengths.call_count, 0 if size == 1 else passes)
                        if strategy == "beam":
                            self.assertEqual([c.kwargs["beam_width"] for c in decoder.decode.call_args_list], [17] * 6)
                        else:
                            self.assertEqual(processor.tokenizer.decode.call_count, 6)

    def test_real_feature_mask_and_adapter_with_tiny_random_ctc(self):
        import numpy as np
        import torch
        from transformers import SeamlessM4TFeatureExtractor, Wav2Vec2BertConfig, Wav2Vec2BertForCTC

        # Same feature stacking and adapter geometry as both pinned models.
        processor = SeamlessM4TFeatureExtractor(return_attention_mask=True)
        model = Wav2Vec2BertForCTC(Wav2Vec2BertConfig(
            hidden_size=16, intermediate_size=32, num_attention_heads=2, num_hidden_layers=1,
            output_hidden_size=16, add_adapter=True, adapter_stride=2, adapter_kernel_size=3,
            num_adapter_layers=1, vocab_size=8,
        )).eval()
        chunks = [np.zeros(n, dtype=np.float32) for n in (16000, 8320)]
        inputs = processor(chunks, sampling_rate=16000, padding=True, return_tensors="pt")
        self.assertEqual(inputs.attention_mask.sum(-1).tolist(), [49, 25])
        with torch.inference_mode():
            self.assertEqual(tuple(model(**inputs).logits.shape), (2, 25, 8))
        decoder = Mock()
        decoder.decode.side_effect = lambda frames, beam_width: str(len(frames))
        settings = InferenceSettings(batch_size=4).resolved("hohe")
        active = local._LoadedModel("fixture", "test", "cpu", processor, decoder, model, settings=settings)
        self.assertEqual(HoheProvider()._decode_batch(chunks, 16000, active, settings), ["25", "13"])
