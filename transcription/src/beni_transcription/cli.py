"""Command line of the transcription service: download the model once, then serve it."""

import argparse
import logging
import math
import shutil
import sys
import time

from beni_transcription.hub_settings import set_hub_offline
from beni_transcription.mlx_settings import (
    DEFAULT_RESIDENCY_REFRESH_MS,
    DEFAULT_WIRED_LIMIT_GIB,
    MAX_RESIDENCY_REFRESH_MS,
    set_residency_refresh,
    wired_limit_bytes,
)

# Off the 8765 that nebi's CLI daemon takes by default, which `nebi up`, `nebi say` and
# `nebi eyes` start, and off the 8790 of mcp-twake-ai's gateway, through which Beni reads Twake.
DEFAULT_PORT = 8775
# On unless the command line gives 0: an idle inference every 30 s keeps the model's memory touched
# through a long pause, at the cost of processor time while nobody speaks, and a request that comes
# during one waits for it (see the README's Idle inference).
DEFAULT_IDLE_INFERENCE_EVERY_S = 30

logger = logging.getLogger(__name__)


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
    # Imported here and not at the top, for the reason that _serve gives: so that reading the
    # command line imports no MLX and no huggingface_hub, which the engine imports. Unlike _serve,
    # this leaves HF_HUB_OFFLINE alone: download is the one command that needs the network.
    from beni_transcription.engine import MODEL_ID, download_model

    download_model()
    logger.info("model %s is in the local cache", MODEL_ID)


def _serve(args: argparse.Namespace) -> None:
    if shutil.which("ffmpeg") is None:
        sys.exit("ffmpeg is required to decode audio; install it with: brew install ffmpeg")
    # Before the imports below, which import MLX: it reads the interval as its device starts.
    set_residency_refresh(args.residency_refresh_ms)
    # Before the imports below too, which import huggingface_hub: it reads the variable once, as it
    # is imported. The service has no use for the network, and loading the model from the cache
    # would still reach the Hub, for the library's registry of agent harnesses (hub_settings.py).
    set_hub_offline()
    # The engine and the server are imported here and not at the top of this module, because the
    # engine imports MLX, which starts its Metal device as mlx.core is imported, and
    # huggingface_hub, which reads its settings as it is imported. Reading the command line, as
    # --help does, then starts nothing, and the two lines above run before either.
    from beni_transcription.engine import (
        MODEL_ID,
        ModelNotDownloadedError,
        WiredLimitTooHighError,
        load_engine,
    )
    from beni_transcription.server import HOST, serve

    started = time.perf_counter()
    try:
        engine = load_engine(args.wired_limit_bytes)
    except ModelNotDownloadedError:
        sys.exit(
            f"The model {MODEL_ID} is not in the local cache. "
            "Download it once with: beni-transcription download"
        )
    except WiredLimitTooHighError as error:
        sys.exit(f"--wired-limit-gib {args.wired_limit_gib:g} is refused: {error}.")
    logger.info("model %s loaded and warmed up in %.1f s", MODEL_ID, time.perf_counter() - started)
    try:
        serve(engine, args.port, args.idle_inference_every_s)
    except OSError as error:
        sys.exit(f"Cannot listen on {HOST}:{args.port}: {error.strerror}")


def _parse_gibibytes(text: str) -> float:
    """A number of GiB that is 0 or more, as the command line gives it."""
    try:
        gibibytes = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a number of GiB") from None
    if not math.isfinite(gibibytes) or gibibytes < 0:
        raise argparse.ArgumentTypeError(f"{text!r} is not 0 or more GiB")
    return gibibytes


def _parse_whole_number(text: str, unit: str) -> int:
    """A whole number, as the command line gives it, which the refusal names the unit of."""
    try:
        return int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a whole number of {unit}") from None


def _parse_residency_refresh_ms(text: str) -> int:
    """A residency refresh in whole milliseconds, from 0 to what MLX can read, as given."""
    milliseconds = _parse_whole_number(text, "ms")
    if not 0 <= milliseconds <= MAX_RESIDENCY_REFRESH_MS:
        raise argparse.ArgumentTypeError(f"{text!r} is not from 0 to {MAX_RESIDENCY_REFRESH_MS} ms")
    return milliseconds


def _parse_idle_inference_every_s(text: str) -> int:
    """A number of seconds that is whole and 0 or more, as the command line gives it."""
    seconds = _parse_whole_number(text, "seconds")
    if seconds < 0:
        raise argparse.ArgumentTypeError(f"{text!r} is not 0 or more seconds")
    return seconds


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
        default=DEFAULT_WIRED_LIMIT_GIB,
        metavar="N",
        help=(
            "set MLX's wired limit to N GiB before the model loads, so that MLX keeps up to that "
            "much of the memory that it allocates resident, which the Mac then can neither "
            "compress nor swap out; the Mac's own limit is the most that it allows; "
            f"the default is {DEFAULT_WIRED_LIMIT_GIB:.2f} GiB, which fits the model and costs "
            "about 1 GiB of wired memory for each running service; "
            "0 sets none, and the residency refresh, which would do nothing without one, is off too"
        ),
    )
    serve_command.add_argument(
        "--residency-refresh-ms",
        type=_parse_residency_refresh_ms,
        # None, so that a refresh that was not given can be told from one that was: it takes the
        # default after parsing, below.
        default=None,
        metavar="N",
        help=(
            "set MLX's residency refresh to N ms before MLX starts its device, so that a thread of "
            "MLX asks the Mac again, every N ms, to keep resident the memory that MLX wired, at "
            "the cost of waking that thread that often; "
            f"the default is {DEFAULT_RESIDENCY_REFRESH_MS} ms, and 0 when --wired-limit-gib "
            "gives no wired limit above 0 bytes, since the refresh would do nothing without one, "
            "and an N above 0 is refused then; 0 turns the refresh off and keeps the wired limit; "
            "the command line decides, whatever MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS the shell "
            "holds"
        ),
    )
    serve_command.add_argument(
        "--idle-inference-every-s",
        type=_parse_idle_inference_every_s,
        default=DEFAULT_IDLE_INFERENCE_EVERY_S,
        metavar="N",
        help=(
            "run a silent inference, between requests, when no warm period is open and N seconds "
            "have passed since the model's last silent inference or transcription, so that the "
            "model's memory stays touched through a long pause, at the cost of one short "
            "inference each time, which a request that comes meanwhile waits for; "
            f"the default is {DEFAULT_IDLE_INFERENCE_EVERY_S}, and 0 runs none"
        ),
    )
    commands.add_parser(
        "download", help="download the model into the local Hugging Face cache (needs network)"
    )
    args = parser.parse_args()
    if args.command == "serve":
        # The wired limit that counts is the one in whole bytes, which is what the engine gets: a
        # number of GiB that rounds to 0 bytes sets none, and so it is for the refresh below.
        args.wired_limit_bytes = wired_limit_bytes(args.wired_limit_gib)
        has_wired_limit = args.wired_limit_bytes > 0
        if args.residency_refresh_ms is None:
            # Not given: the default, which goes with the wired limit and drops to 0 with it, as
            # the refresh would do nothing without one. A 0 that was given is not None, and stays.
            args.residency_refresh_ms = DEFAULT_RESIDENCY_REFRESH_MS if has_wired_limit else 0
        elif args.residency_refresh_ms > 0 and not has_wired_limit:
            serve_command.error(
                f"--residency-refresh-ms {args.residency_refresh_ms} is refused without a wired "
                "limit above 0 bytes, which --wired-limit-gib gives: MLX's refresh thread asks "
                "again for residency only for the memory that MLX wired, so with no wired limit "
                "it would do nothing"
            )
    return args
