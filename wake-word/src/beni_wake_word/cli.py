"""The command: train the "Hé Beni" model on this Mac from synthetic voices, then measure it.

Run it with `npm run wake-word-model` from the repo. The stages, in order: check the disk and the
trainer, download what is missing (once, into the cache), filter the speech out of the noise, make
the clips with `say` and Piper, build the training sets, train, install the model into `models/`,
and measure it on held-out clips.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import time
from collections.abc import Iterator, MutableMapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from beni_wake_word.errors import RecipeError
from beni_wake_word.files import GIB, folder_size, format_bytes, replacing
from beni_wake_word.settings import Settings, SettingsError, read_settings

# What a full run keeps in the cache (the README gives the figures), with a margin. The command
# stops here, before it downloads anything, and not when the disk fills in the middle of a run.
DISK_NEEDED = 6 * GIB

EPILOG = """\
Settings, from the environment:
  BENI_WAKE_WORD_HOME   the cache: downloads, clips and the trainer's files (default
                        ~/.cache/beni-voice/wake-word)
  BENI_WAKE_WORD_CLIPS  the share of the recipe's clips to make, above 0 and at most 1 (default 1)
  BENI_WAKE_WORD_STEPS  the training steps (default 3000)
  BENI_WAKE_WORD_JOBS   the processes that make clips and scan the noise (default 4)
A run with fewer clips or steps than the default is a check of the pipeline: it writes
models/he_beni-clips<share>-steps<steps>.onnx and never replaces a full model.
"""


def log(message: str) -> None:
    print(f"{time.strftime('%H:%M:%S')} {message}", flush=True)


def format_duration(seconds: float) -> str:
    whole = round(seconds)
    hours, rest = divmod(whole, 3600)
    minutes, secs = divmod(rest, 60)
    if hours:
        return f"{hours} h {minutes:02d} min"
    if minutes:
        return f"{minutes} min {secs:02d} s"
    return f"{secs} s"


def check_disk(home: Path, needed: int) -> tuple[int, int]:
    """Stop before a run that the disk cannot hold. Returns (free bytes, bytes in the cache)."""
    home.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(home).free
    held = folder_size(home)
    if free + held < needed:
        raise RecipeError(
            f"the disk has {format_bytes(free)} free beside {format_bytes(held)} of cache in "
            f"{home}, and a run needs about {format_bytes(needed)}: free some space, or set "
            "BENI_WAKE_WORD_HOME to a folder on a larger disk"
        )
    return free, held


def install_model(trained: Path, target: Path) -> Path:
    """Put the trained model in `models/`, whole or not at all."""
    target.parent.mkdir(parents=True, exist_ok=True)
    with replacing(target) as partial:
        shutil.copy2(trained, partial)
    return target


@dataclass
class Timer:
    """The time of each stage, logged as it ends and listed in the report."""

    stages: list[tuple[str, float]] = field(default_factory=list)

    @contextmanager
    def stage(self, name: str) -> Iterator[None]:
        log(f"-- {name}")
        started = time.monotonic()
        try:
            yield
        finally:
            seconds = time.monotonic() - started
            self.stages.append((name, seconds))
            log(f"-- {name}: {format_duration(seconds)}")


def prepare_environment(home: Path, environ: MutableMapping[str, str]) -> None:
    """Keep the Hugging Face cache in the recipe's, and the user's token out of its downloads."""
    environ["HF_HOME"] = str(home / "hf")
    environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        environ.pop(name, None)


def run(settings: Settings) -> None:
    prepare_environment(settings.home, os.environ)
    # The stages are imported here, and not above: the Hugging Face libraries read their settings
    # when they load, which must be after the environment above, and `--help` is quick without them.
    from beni_wake_word import patch
    from beni_wake_word.dataset import build_datasets
    from beni_wake_word.downloads import fetch_all
    from beni_wake_word.evaluate import format_measurement, measure
    from beni_wake_word.noise_filter import ensure_noise_filter
    from beni_wake_word.plan import build_plan
    from beni_wake_word.roster import build_roster, load_plan_texts
    from beni_wake_word.synth import write_clips
    from beni_wake_word.train_stage import run_training

    timer = Timer()
    started = time.monotonic()
    note = (
        " (a reduced run, to check the pipeline: not a good model)" if settings.is_reduced else ""
    )
    log(
        f"wake word model: clips {settings.clips:g}, steps {settings.steps}, "
        f"{settings.jobs} processes{note}"
    )
    log(f"cache: {settings.home}")
    with timer.stage("checks"):
        free, held = check_disk(settings.home, DISK_NEEDED)
        log(f"disk: {format_bytes(free)} free, {format_bytes(held)} in the cache already")
        for line in patch.patch_trainer():
            log(f"trainer {patch.EXPECTED_VERSION}, {line}")
    with timer.stage("downloads"):
        downloaded = fetch_all(settings.downloads_dir, log)
    with timer.stage("noise filter"):
        ensure_noise_filter(settings, downloaded, log)
    with timer.stage("voices and texts"):
        roster = build_roster(settings, downloaded, log)
        plan = build_plan(roster, load_plan_texts(downloaded), settings.clips)
        log("plan: " + ", ".join(f"{name} {len(jobs)}" for name, jobs in plan.items()))
    settings.work_dir.mkdir(parents=True, exist_ok=True)
    with timer.stage("clips"):
        jobs = [job for planned in plan.values() for job in planned]
        stats = write_clips(jobs, settings.work_dir, downloaded.piper, settings.jobs, log)
        log(
            f"clips: {stats.made} made, {stats.skipped} there already, {stats.failed} failed, "
            f"in {format_duration(stats.seconds)}"
        )
    with timer.stage("training sets"):
        build_datasets(settings.work_dir, plan, settings.clips, log)
    with timer.stage("training"):
        trained = run_training(settings, downloaded, settings.work_dir / "dataset")
    with timer.stage("install"):
        model = install_model(trained, settings.model_path)
        log(f"model: {model} ({format_bytes(model.stat().st_size)})")
    with timer.stage("measure"):
        measurement = measure(model, settings.work_dir, plan, log)
    print_report(
        settings, model, format_measurement(measurement), timer, time.monotonic() - started
    )


def print_report(
    settings: Settings, model: Path, measurement: list[str], timer: Timer, total: float
) -> None:
    print()
    print(f"Model: {model} ({format_bytes(model.stat().st_size)})")
    if settings.is_reduced:
        print(
            f"This was a reduced run (clips {settings.clips:g}, steps {settings.steps}): "
            "the model is not good and the numbers below mean nothing."
        )
    for line in measurement:
        print(line)
    print("Time: " + ", ".join(f"{name} {format_duration(s)}" for name, s in timer.stages))
    print(f"Total: {format_duration(total)}. Cache: {format_bytes(folder_size(settings.home))}.")


def default_repo_root() -> Path | None:
    """The repo that this package sits in, when it runs from a checkout."""
    candidate = Path(__file__).resolve().parents[3]
    return candidate if (candidate / "package.json").is_file() else None


def parse_arguments(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="npm run wake-word-model --",
        description='Trains the "Hé Beni" wake word model on this Mac, from the voices of say '
        "and Piper, and measures it on held-out voices.",
        epilog=EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--repo-root", type=Path, help="the repo whose models/ gets the model")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    arguments = parse_arguments(argv)
    repo_root = arguments.repo_root or default_repo_root()
    if repo_root is None:
        print("error: run this from a checkout of the repo, or pass --repo-root", file=sys.stderr)
        return 2
    try:
        run(read_settings(os.environ, repo_root.resolve()))
    except SettingsError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    except RecipeError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("interrupted: run it again, and the clips and downloads that are done are kept")
        return 130
    return 0
