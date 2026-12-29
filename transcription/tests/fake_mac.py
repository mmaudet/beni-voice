"""The Mac that the tests of the engine and of the command line fake, and what MLX reads there.

It also fakes the loading of the model around that Mac, as the engine does it: MLX's limits, the
model's directory and loader, the primers and the warm-up.

The tests import this module by its plain name. That works when they run as the README says,
with `python -m unittest discover -s tests`, which puts this directory on the path. It does not
work with `python -m unittest tests.test_cli`.
"""

import contextlib
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import mlx.core as mx

from beni_transcription import engine
from beni_transcription.engine import CACHE_LIMIT_BYTES

# What MLX reads from the environment, as its Metal device starts, for how often its refresh thread
# asks again for residency. It is written out here, and not taken from the service, so that a typo
# there would not pass.
RESIDENCY_REFRESH_VARIABLE = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"

# What the Mac of the tests, an M4 Pro of 24 GiB, tells mx.device_info() that it lets MLX wire. Its
# memory is more, so that a limit read from the wrong key would let more through.
MACS_LIMIT_BYTES = 19_069_665_280
MAC_DEVICE_INFO = {
    "max_recommended_working_set_size": MACS_LIMIT_BYTES,
    "memory_size": 25_769_803_776,
}
# What the engine says when that Mac is asked to wire 20 GiB, which is more than it lets MLX wire.
REFUSAL_OF_20_GIB = (
    "20.00 GiB (21474836480 bytes) is more than the 17.76 GiB (19069665280 bytes) "
    "that this Mac lets MLX wire"
)

MODEL_DIR = Path("/models/parakeet")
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
