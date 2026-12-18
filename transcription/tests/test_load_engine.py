"""load_engine caps MLX's cache before the model loads, and empties it once the model is warm."""

import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import mlx.core as mx

from beni_transcription import engine
from beni_transcription.engine import CACHE_LIMIT_BYTES, load_engine

MODEL_DIR = Path("/models/parakeet")


class LoadEngineTest(unittest.TestCase):
    def test_caps_the_cache_before_the_model_loads_and_empties_it_once_the_model_is_warm(
        self,
    ) -> None:
        # Faked: MLX's two cache calls, the model's directory and loader, the primers, which `say`
        # would render, and the warm-up. Nothing loads and nothing runs on the GPU. The manager
        # records, in their order, the calls of the four fakes attached to it.
        model = SimpleNamespace(preprocessor_config=SimpleNamespace(sample_rate=16_000))
        manager = mock.Mock()
        with (
            mock.patch.object(mx, "set_cache_limit") as set_cache_limit,
            mock.patch.object(mx, "clear_cache") as clear_cache,
            mock.patch.object(engine, "_cached_model_dir", return_value=MODEL_DIR),
            mock.patch.object(engine, "from_pretrained", return_value=model) as from_pretrained,
            mock.patch.object(engine, "render_primers", return_value={}),
            mock.patch.object(engine.Engine, "warm_up") as warm_up,
        ):
            manager.attach_mock(set_cache_limit, "set_cache_limit")
            manager.attach_mock(from_pretrained, "from_pretrained")
            manager.attach_mock(warm_up, "warm_up")
            manager.attach_mock(clear_cache, "clear_cache")
            load_engine()

        self.assertEqual(
            manager.mock_calls,
            [
                mock.call.set_cache_limit(CACHE_LIMIT_BYTES),
                mock.call.from_pretrained(mock.ANY),
                mock.call.warm_up(),
                mock.call.clear_cache(),
            ],
        )


if __name__ == "__main__":
    unittest.main()
