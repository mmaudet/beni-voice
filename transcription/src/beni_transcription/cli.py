"""Command line of the transcription service: download the model once, then serve it."""

import argparse
import logging
import shutil
import sys
import time

from beni_transcription.engine import (
    MODEL_ID,
    ModelNotDownloadedError,
    download_model,
    load_engine,
)
from beni_transcription.server import HOST, serve

# Off the 8765 that nebi's CLI daemon takes by default, which `nebi up`, `nebi say` and
# `nebi eyes` start, and off the 8790 of mcp-twake-ai's gateway, through which Beni reads Twake.
DEFAULT_PORT = 8775

logger = logging.getLogger(__name__)


def main() -> None:
    args = _parse_args()
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    if args.command == "download":
        download_model()
        logger.info("model %s is in the local cache", MODEL_ID)
        return
    if shutil.which("ffmpeg") is None:
        sys.exit("ffmpeg is required to decode audio; install it with: brew install ffmpeg")
    started = time.perf_counter()
    try:
        engine = load_engine()
    except ModelNotDownloadedError:
        sys.exit(
            f"The model {MODEL_ID} is not in the local cache. "
            "Download it once with: beni-transcription download"
        )
    logger.info("model %s loaded and warmed up in %.1f s", MODEL_ID, time.perf_counter() - started)
    try:
        serve(engine, args.port)
    except OSError as error:
        sys.exit(f"Cannot listen on {HOST}:{args.port}: {error.strerror}")


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="beni-transcription", description="Local speech-to-text service for beni-voice."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    serve_command = commands.add_parser(
        "serve", help="load the model and serve the transcription API on 127.0.0.1"
    )
    serve_command.add_argument("--port", type=int, default=DEFAULT_PORT)
    commands.add_parser(
        "download", help="download the model into the local Hugging Face cache (needs network)"
    )
    return parser.parse_args()
