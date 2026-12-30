"""The loading of the model, faked around the Mac that fake_mac.py describes.

The tests of the engine and of the command line run the real engine with what it calls faked: MLX's
limits, the model's directory and loader, the primers and the warm-up. Nothing loads and nothing
runs on the GPU. This module also gives the base of the tests that check what the command line
writes into the environment, for MLX's residency refresh and for huggingface_hub, and what the
engine logs of the refresh.

The tests import this module by its plain name, as they import fake_mac. That works when they run
as the README says, with `python -m unittest discover -s tests`, which puts this directory on the
path. It does not work with `python -m unittest tests.test_cli`.
"""

import contextlib
import os
import unittest
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import mlx.core as mx
from fake_mac import MAC_DEVICE_INFO, RESIDENCY_REFRESH_VARIABLE

from beni_transcription import engine
from beni_transcription.engine import CACHE_LIMIT_BYTES

MODEL_DIR = Path("/models/parakeet")
# What huggingface_hub reads from the environment, as it is imported, for whether it may reach the
# Hub. It is written out here, and not taken from the service, so that a typo there would not pass.
HUB_OFFLINE_VARIABLE = "HF_HUB_OFFLINE"
# Made up for the tests, not a measurement: what the fake of mx.get_active_memory reports once the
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


def calls_with_a_wired_limit(wired_limit_bytes: int) -> list[mock._Call]:
    """What load_engine asks of MLX and of the model, in this order, for a wired limit above 0.

    The limit is set first, before the cache is capped and the model loads.
    """
    return [mock.call.set_wired_limit(wired_limit_bytes), *CALLS_WITHOUT_A_WIRED_LIMIT]


class OwnEnvironmentTestCase(unittest.TestCase):
    """A test with an environment of its own, which holds neither variable that serve writes.

    The command line writes two as it runs: the one that MLX reads for the residency refresh, and
    HF_HUB_OFFLINE, which huggingface_hub reads to stay off the Hub. The shell that runs the tests
    may export either. Each test starts with neither, whatever the shell exports, and the
    environment is put back as it was when the test ends.
    """

    def setUp(self) -> None:
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for variable in (RESIDENCY_REFRESH_VARIABLE, HUB_OFFLINE_VARIABLE):
            os.environ.pop(variable, None)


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
