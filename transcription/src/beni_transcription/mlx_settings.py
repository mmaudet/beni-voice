"""What the service asks of MLX, said without importing MLX.

MLX starts its Metal device as mlx.core is imported, and reads some of its settings from the
environment as the device starts. So the command line sets them before it imports the engine, which
imports MLX, and it needs a module for that which does not import MLX, directly or not: this one.
"""

import os

BYTES_PER_GIB = 1024**3

# What `serve` asks of MLX when the command line says nothing (#226). The size fits the model,
# mlx-community/parakeet-tdt-0.6b-v3: it is what MLX holds once that model is warm, rounded up to
# the next hundredth of a GiB. The startup log gives that figure and the limit on one line, so it
# shows when the size no longer fits. The refresh goes with the limit and is 0 without one, as it
# would do nothing. The comparison that chose both is on #232.
DEFAULT_WIRED_LIMIT_GIB = 1.20
DEFAULT_RESIDENCY_REFRESH_MS = 1000

# The variable that MLX reads, as its Metal device starts, for how often its refresh thread asks the
# Mac again to keep resident what MLX wired. MLX reads it with atoi into an int (get_env in
# mlx/config.cpp at v0.32.5), so its largest value is that of a 32-bit int: on macOS 27.3, on
# 2026-12-29, atoi turned a larger one into another number, 2147483648 into -2147483648 and
# 4294967297 into 1.
RESIDENCY_REFRESH_VARIABLE = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"
MAX_RESIDENCY_REFRESH_MS = 2**31 - 1


def wired_limit_bytes(gibibytes: float) -> int:
    """The wired limit that a number of GiB asks for, in whole bytes. 0 is no wired limit."""
    return round(gibibytes * BYTES_PER_GIB)


def set_residency_refresh(milliseconds: int) -> None:
    """Writes how often MLX's refresh thread asks again for residency into the environment.

    The command line alone decides, so the interval goes in whatever it is, 0 included, over
    whatever the environment holds: a variable that the shell exports cannot start the thread when
    the command line turned the refresh off. MLX starts the thread only above 0, so 0 is the refresh
    off, and writing it does not rely on what MLX does with a variable that is not set. MLX reads
    the interval once, as its Metal device starts, which is as mlx.core is imported, so this must
    run before anything imports it.
    """
    os.environ[RESIDENCY_REFRESH_VARIABLE] = str(milliseconds)


def describe_residency_refresh() -> str:
    """What the environment holds for MLX's residency refresh, in words for the log.

    The command line writes the interval, 0 included, before anything imports MLX, and MLX reads
    it as its device starts, so the environment still holds what MLX read.
    """
    held = os.environ.get(RESIDENCY_REFRESH_VARIABLE)
    if held is None:
        return f"no {RESIDENCY_REFRESH_VARIABLE} in the environment"
    return f"{RESIDENCY_REFRESH_VARIABLE}={held} in the environment"
