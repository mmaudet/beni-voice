"""load_engine sets MLX's limits before the model loads, and empties the cache once it is warm.

The limits are the cache's, always, and the wired limit, when it is asked for and the Mac allows it.
"""

import contextlib
import os
import unittest
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import mlx.core as mx
from fake_mac import (
    MAC_DEVICE_INFO,
    MACS_LIMIT_BYTES,
    REFUSAL_OF_20_GIB,
    RESIDENCY_REFRESH_VARIABLE,
)

from beni_transcription import engine
from beni_transcription.engine import CACHE_LIMIT_BYTES, WiredLimitTooHighError, load_engine
from beni_transcription.mlx_settings import BYTES_PER_GIB

MODEL_DIR = Path("/models/parakeet")
WIRED_LIMIT_BYTES = 4 * BYTES_PER_GIB
# Made up for the test, not a measurement: what the fake of mx.get_active_memory reports once the
# model is warm, which the log words as 1.30 GiB.
ACTIVE_MEMORY_BYTES = 1_400_000_000
# What load_engine asks of MLX and of the model, in this order, when it is not asked for a wired
# limit: the cache is capped before the model loads, emptied once it is warm, and then read.
CALLS_WITHOUT_A_WIRED_LIMIT = [
    mock.call.set_cache_limit(CACHE_LIMIT_BYTES),
    mock.call.from_pretrained(mock.ANY),
    mock.call.warm_up(),
    mock.call.clear_cache(),
    mock.call.get_active_memory(),
]


@contextlib.contextmanager
def faked_loading() -> Iterator[mock.Mock]:
    """Fakes what loading calls: MLX, the model's directory and loader, the primers, the warm-up.

    Nothing loads and nothing runs on the GPU, as `say` would render the primers. The manager that
    it yields records, in their order, the calls of the six fakes that set a limit, load, warm or
    read what MLX holds.
    """
    model = SimpleNamespace(preprocessor_config=SimpleNamespace(sample_rate=16_000))
    manager = mock.Mock()
    with (
        mock.patch.object(mx, "device_info", return_value=MAC_DEVICE_INFO),
        mock.patch.object(mx, "set_wired_limit") as set_wired_limit,
        mock.patch.object(mx, "set_cache_limit") as set_cache_limit,
        mock.patch.object(mx, "clear_cache") as clear_cache,
        mock.patch.object(
            mx, "get_active_memory", return_value=ACTIVE_MEMORY_BYTES
        ) as get_active_memory,
        mock.patch.object(engine, "_cached_model_dir", return_value=MODEL_DIR),
        mock.patch.object(engine, "from_pretrained", return_value=model) as from_pretrained,
        mock.patch.object(engine, "render_primers", return_value={}),
        mock.patch.object(engine.Engine, "warm_up") as warm_up,
    ):
        manager.attach_mock(set_wired_limit, "set_wired_limit")
        manager.attach_mock(set_cache_limit, "set_cache_limit")
        manager.attach_mock(from_pretrained, "from_pretrained")
        manager.attach_mock(warm_up, "warm_up")
        manager.attach_mock(clear_cache, "clear_cache")
        manager.attach_mock(get_active_memory, "get_active_memory")
        yield manager


class LoadEngineTest(unittest.TestCase):
    def setUp(self) -> None:
        # The log tells what the environment holds for MLX's residency refresh. Each test starts
        # with none, whatever the shell that runs the tests exports, and puts the environment back.
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)

    def test_caps_the_cache_before_the_model_loads_and_empties_it_once_the_model_is_warm(
        self,
    ) -> None:
        with faked_loading() as manager:
            load_engine()

        self.assertEqual(manager.mock_calls, CALLS_WITHOUT_A_WIRED_LIMIT)

    def test_sets_no_wired_limit_unless_it_is_asked_for(self) -> None:
        for arguments in ({}, {"wired_limit_bytes": 0}):
            with self.subTest(arguments=arguments), faked_loading() as manager:
                load_engine(**arguments)

                self.assertNotIn("set_wired_limit", [name for name, _, _ in manager.mock_calls])

    def test_sets_the_wired_limit_before_the_model_loads_when_it_is_asked_for(self) -> None:
        with faked_loading() as manager:
            load_engine(WIRED_LIMIT_BYTES)

        self.assertEqual(
            manager.mock_calls,
            [mock.call.set_wired_limit(WIRED_LIMIT_BYTES), *CALLS_WITHOUT_A_WIRED_LIMIT],
        )

    def test_sets_a_wired_limit_that_is_all_that_the_mac_allows(self) -> None:
        with faked_loading() as manager:
            load_engine(MACS_LIMIT_BYTES)

        self.assertIn(mock.call.set_wired_limit(MACS_LIMIT_BYTES), manager.mock_calls)

    def test_logs_the_wired_limit_that_it_set_and_the_memory_that_mlx_holds_once_warm(self) -> None:
        with faked_loading(), self.assertLogs(engine.logger, level="INFO") as logs:
            load_engine(WIRED_LIMIT_BYTES)

        self.assertEqual(
            [record.getMessage() for record in logs.records],
            [
                "MLX wired limit set to 4.00 GiB (4294967296 bytes), "
                "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
                f"with no {RESIDENCY_REFRESH_VARIABLE} in the environment",
                "MLX holds 1.30 GiB (1400000000 bytes) of active memory once the model is warm, "
                "with a wired limit of 4.00 GiB (4294967296 bytes)",
            ],
        )

    def test_logs_the_residency_refresh_that_the_service_set_with_the_wired_limit(self) -> None:
        # As the command line leaves the environment before it loads the engine.
        os.environ[RESIDENCY_REFRESH_VARIABLE] = "1000"

        with faked_loading(), self.assertLogs(engine.logger, level="INFO") as logs:
            load_engine(WIRED_LIMIT_BYTES, residency_refresh_ms=1000)

        self.assertEqual(
            logs.records[0].getMessage(),
            "MLX wired limit set to 4.00 GiB (4294967296 bytes), "
            "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
            f"with {RESIDENCY_REFRESH_VARIABLE}=1000 in the environment, set by the service",
        )

    def test_logs_a_residency_refresh_that_the_environment_holds_and_the_service_did_not_set(
        self,
    ) -> None:
        # MLX's thread runs every 500 ms with this variable, whoever put it there.
        os.environ[RESIDENCY_REFRESH_VARIABLE] = "500"

        with faked_loading(), self.assertLogs(engine.logger, level="INFO") as logs:
            load_engine(WIRED_LIMIT_BYTES)

        self.assertEqual(
            logs.records[0].getMessage(),
            "MLX wired limit set to 4.00 GiB (4294967296 bytes), "
            "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
            f"with {RESIDENCY_REFRESH_VARIABLE}=500 in the environment, not set by the service",
        )

    def test_leaves_the_environment_alone_and_calls_mlx_as_it_does_without_a_refresh(self) -> None:
        with faked_loading() as manager:
            load_engine(WIRED_LIMIT_BYTES, residency_refresh_ms=1000)

        self.assertNotIn(RESIDENCY_REFRESH_VARIABLE, os.environ)
        self.assertEqual(
            manager.mock_calls,
            [mock.call.set_wired_limit(WIRED_LIMIT_BYTES), *CALLS_WITHOUT_A_WIRED_LIMIT],
        )

    def test_logs_the_memory_that_mlx_holds_once_warm_and_that_it_set_no_wired_limit(self) -> None:
        with faked_loading(), self.assertLogs(engine.logger, level="INFO") as logs:
            load_engine()

        self.assertEqual(
            [record.getMessage() for record in logs.records],
            [
                "MLX holds 1.30 GiB (1400000000 bytes) of active memory once the model is warm, "
                "with no wired limit"
            ],
        )

    def test_refuses_a_wired_limit_a_byte_above_the_macs_before_it_sets_or_loads_anything(
        self,
    ) -> None:
        with faked_loading() as manager, self.assertRaises(WiredLimitTooHighError):
            load_engine(MACS_LIMIT_BYTES + 1)

        self.assertEqual(manager.mock_calls, [])

    def test_the_refusal_gives_the_limit_that_the_mac_allows_and_the_one_asked_for(self) -> None:
        with faked_loading(), self.assertRaises(WiredLimitTooHighError) as refused:
            load_engine(20 * BYTES_PER_GIB)

        self.assertEqual(str(refused.exception), REFUSAL_OF_20_GIB)


if __name__ == "__main__":
    unittest.main()
