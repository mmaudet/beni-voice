"""Command line of the transcription service: download the model once, then serve it."""

import argparse
import logging
import math
import os
import shutil
import sys
import time

# Off the 8765 that nebi's CLI daemon takes by default, which `nebi up`, `nebi say` and
# `nebi eyes` start, and off the 8790 of mcp-twake-ai's gateway, through which Beni reads Twake.
DEFAULT_PORT = 8775

# The variable that MLX reads, as its Metal device starts, for how often its refresh thread asks the
# Mac again to keep resident what MLX wired. MLX reads it with atoi into a C int, so its largest
# value is that of a 32-bit int: on macOS, atoi turns a larger one into another number, 2147483648
# into -2147483648 and 4294967297 into 1.
RESIDENCY_REFRESH_VARIABLE = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"
MAX_RESIDENCY_REFRESH_MS = 2**31 - 1

logger = logging.getLogger(__name__)


# The commands import the engine and the server themselves, and this module does not at its top,
# because the engine imports MLX, and MLX starts its Metal device as mlx.core is imported. Reading
# the command line, as --help does, then starts nothing, and a command can set what MLX reads from
# the environment as its device starts before it imports them.
def main() -> None:
    args = _parse_args()
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    if args.command == "download":
        _download_model()
    else:
        _serve(args)


def _download_model() -> None:
    from beni_transcription.engine import MODEL_ID, download_model

    download_model()
    logger.info("model %s is in the local cache", MODEL_ID)


def _serve(args: argparse.Namespace) -> None:
    if shutil.which("ffmpeg") is None:
        sys.exit("ffmpeg is required to decode audio; install it with: brew install ffmpeg")
    # Before the imports below, which import MLX: it reads the interval as its device starts.
    _set_residency_refresh(args.residency_refresh_ms)
    from beni_transcription.engine import (
        BYTES_PER_GIB,
        MODEL_ID,
        ModelNotDownloadedError,
        WiredLimitTooHighError,
        load_engine,
    )
    from beni_transcription.server import HOST, serve

    started = time.perf_counter()
    try:
        engine = load_engine(
            round(args.wired_limit_gib * BYTES_PER_GIB),
            residency_refresh_ms=args.residency_refresh_ms,
        )
    except ModelNotDownloadedError:
        sys.exit(
            f"The model {MODEL_ID} is not in the local cache. "
            "Download it once with: beni-transcription download"
        )
    except WiredLimitTooHighError as error:
        sys.exit(f"--wired-limit-gib {args.wired_limit_gib:g} is refused: {error}.")
    logger.info("model %s loaded and warmed up in %.1f s", MODEL_ID, time.perf_counter() - started)
    try:
        serve(engine, args.port)
    except OSError as error:
        sys.exit(f"Cannot listen on {HOST}:{args.port}: {error.strerror}")


def _set_residency_refresh(milliseconds: int) -> None:
    """Sets how often MLX's refresh thread asks again for residency, when a refresh is asked for.

    0 sets nothing and leaves the environment as it is. MLX reads the interval once, as its Metal
    device starts, which is as mlx.core is imported, so this must run before anything imports it.
    """
    if milliseconds > 0:
        os.environ[RESIDENCY_REFRESH_VARIABLE] = str(milliseconds)


def _parse_gibibytes(text: str) -> float:
    """A number of GiB that is 0 or more, as the command line gives it."""
    try:
        gibibytes = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a number of GiB") from None
    if not math.isfinite(gibibytes) or gibibytes < 0:
        raise argparse.ArgumentTypeError(f"{text!r} is not 0 or more GiB")
    return gibibytes


def _parse_milliseconds(text: str) -> int:
    """A whole number of milliseconds from 0 to what MLX can read, as the command line gives it."""
    try:
        milliseconds = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a whole number of ms") from None
    if not 0 <= milliseconds <= MAX_RESIDENCY_REFRESH_MS:
        raise argparse.ArgumentTypeError(f"{text!r} is not from 0 to {MAX_RESIDENCY_REFRESH_MS} ms")
    return milliseconds


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="beni-transcription", description="Local speech-to-text service for beni-voice."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    serve_command = commands.add_parser(
        "serve", help="load the model and serve the transcription API on 127.0.0.1"
    )
    serve_command.add_argument("--port", type=int, default=DEFAULT_PORT)
    serve_command.add_argument(
        "--wired-limit-gib",
        type=_parse_gibibytes,
        default=0.0,
        metavar="N",
        help=(
            "set MLX's wired limit to N GiB before the model loads, so that MLX keeps up to that "
            "much of the memory that it allocates resident, which the Mac then can neither "
            "compress nor swap out; the Mac's own limit is the most that it allows; "
            "the default, 0, sets none"
        ),
    )
    serve_command.add_argument(
        "--residency-refresh-ms",
        type=_parse_milliseconds,
        default=0,
        metavar="N",
        help=(
            "needs --wired-limit-gib: set MLX's residency refresh to N ms before MLX starts its "
            "device, so that a thread of MLX asks the Mac again, every N ms, to keep resident the "
            "memory that MLX wired, at the cost of waking that thread that often; "
            "the default, 0, sets none"
        ),
    )
    commands.add_parser(
        "download", help="download the model into the local Hugging Face cache (needs network)"
    )
    args = parser.parse_args()
    if args.command == "serve" and args.residency_refresh_ms > 0 and args.wired_limit_gib == 0:
        serve_command.error(
            f"--residency-refresh-ms {args.residency_refresh_ms} is refused without "
            "--wired-limit-gib: MLX's refresh thread asks again for residency only for the "
            "memory that MLX wired, so with no wired limit it would do nothing"
        )
    return args
