"""The training stage: livekit-wakeword's own `run_train`, on the clips of the recipe.

It runs in a process of its own, started with the environment that `trainer_environment` builds:
the trainer caches under the home folder, which is the recipe's cache here, the Hugging Face Hub is
off, and the speech comes from the local shards that the patch points it at. The recipe never calls
`run_setup`, which makes speech on LiveKit Cloud.

Usage: python -I -m beni_wake_word.train_stage ARGUMENTS.json

The trainer and its bench are imported where they are used, in the training process only: they are
heavy, and the recipe's command and its tests do not need them.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import multiprocessing
import os
import shutil
import subprocess
import sys
import time
import zipfile
from collections.abc import Callable, Collection, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf
import yaml

from beni_wake_word import sources
from beni_wake_word.downloads import Downloaded
from beni_wake_word.errors import RecipeError
from beni_wake_word.files import matching_files, replacing
from beni_wake_word.noise_filter import (
    NoiseVerdicts,
    dns_row_groups,
    read_dns_row_group,
    read_verdicts,
)
from beni_wake_word.patch import CALIBRATION_DIR_VARIABLE, SPEECH_DIR_VARIABLE
from beni_wake_word.settings import MODEL_NAME, Settings

# What a source of the trainer's bench yields for each file: its name, its category, the samples,
# their rate, and what else it knows of the file.
Clip = tuple[str, str, np.ndarray, int, dict[str, str]]
Fetch = Callable[[], Iterator[Clip]]

# The simulated room impulse responses that the recipe uses: the first response of every other room
# of each size, 300 in all. The archive holds 60,000, which unpacked would take 2.1 GiB, so they
# are read from the archive, which is never unpacked.
SIM_RIR_SIZES = ("smallroom", "mediumroom", "largeroom")
SIM_RIR_ROOMS = range(1, 201, 2)
SIM_RIR_SOURCE = "sim_rir"

# The file in the trainer's cache that says what its pools were made from.
POOLS_FINGERPRINT_FILE = "pools-fingerprint"


@dataclass(frozen=True)
class TrainArguments:
    """What the stage needs, written to a file by the recipe and read back here."""

    musan: Path
    dns: Path
    sim_rir: Path
    noise_filter: Path
    trainer_cache: Path
    dataset: Path
    output: Path
    result: Path
    steps: int

    def to_json(self) -> str:
        return json.dumps({k: str(v) if isinstance(v, Path) else v for k, v in vars(self).items()})

    @staticmethod
    def from_json(text: str) -> TrainArguments:
        raw = json.loads(text)
        return TrainArguments(
            musan=Path(raw["musan"]),
            dns=Path(raw["dns"]),
            sim_rir=Path(raw["sim_rir"]),
            noise_filter=Path(raw["noise_filter"]),
            trainer_cache=Path(raw["trainer_cache"]),
            dataset=Path(raw["dataset"]),
            output=Path(raw["output"]),
            result=Path(raw["result"]),
            steps=int(raw["steps"]),
        )


def trainer_environment(
    base: Mapping[str, str],
    trainer_home: Path,
    tmp_dir: Path,
    encoders: Path,
    dataset: Path,
) -> dict[str, str]:
    """The environment of the training process: no Hub, no tokens, and the cache for a home."""
    env = {
        key: value
        for key, value in base.items()
        if key not in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")
    }
    env.update(
        {
            "HOME": str(trainer_home),
            "HF_HOME": str(trainer_home / "hf"),
            "HF_HUB_OFFLINE": "1",
            "HF_HUB_DISABLE_TELEMETRY": "1",
            "TMPDIR": str(tmp_dir),
            "LIVEKIT_WAKEWORD_ENCODERS": str(encoders),
            SPEECH_DIR_VARIABLE: str(dataset / "speech"),
            CALIBRATION_DIR_VARIABLE: str(dataset / "calibration"),
            "PYTORCH_ENABLE_MPS_FALLBACK": "1",
        }
    )
    return env


def run_training(settings: Settings, downloaded: Downloaded, dataset: Path) -> Path:
    """Train in a process of its own, which reads local files only. Returns the ONNX path."""
    work = settings.work_dir
    arguments = TrainArguments(
        musan=downloaded.musan,
        dns=downloaded.dns,
        sim_rir=downloaded.sim_rir,
        noise_filter=settings.noise_filter_path,
        trainer_cache=settings.trainer_cache,
        dataset=dataset,
        output=work / "trained",
        result=work / "trained.json",
        steps=settings.steps,
    )
    (work / "tmp").mkdir(parents=True, exist_ok=True)
    settings.trainer_home.mkdir(parents=True, exist_ok=True)
    arguments.result.unlink(missing_ok=True)
    arguments_file = work / "train-arguments.json"
    arguments_file.write_text(arguments.to_json(), encoding="utf-8")
    env = trainer_environment(
        os.environ, settings.trainer_home, work / "tmp", downloaded.encoders, dataset
    )
    # The stage ends its data loader's workers by force, once the model is written. The tracker of
    # their semaphores then warns, and the warning is no news to anyone.
    command = [
        sys.executable,
        "-I",
        "-W",
        "ignore::UserWarning:multiprocessing.resource_tracker",
        "-m",
        "beni_wake_word.train_stage",
        str(arguments_file),
    ]
    done = subprocess.run(command, env=env, cwd=settings.trainer_home, check=False)
    if done.returncode != 0 or not arguments.result.is_file():
        raise RecipeError(f"training stopped with the exit code {done.returncode}: see above")
    trained = Path(json.loads(arguments.result.read_text(encoding="utf-8"))["model"])
    if not trained.is_file():
        raise RecipeError(f"training reported {trained}, which is not there")
    return trained


def _wav_files(
    root: Path, patterns: tuple[str, ...], category: str, dropped: Collection[str]
) -> Fetch:
    """The audio files of a folder, but for those that the noise filter leaves out."""

    def fetch() -> Iterator[Clip]:
        for relative in matching_files(root, patterns):
            if relative in dropped:
                continue
            try:
                audio, rate = sf.read(root / relative, dtype="float32", always_2d=False)
            except Exception as error:
                logging.getLogger(__name__).warning("skip %s: %s", relative, error)
                continue
            yield relative, category, audio, rate, {}

    return fetch


def _dns_clips(root: Path, dropped: Collection[str]) -> Fetch:
    """The AudioSet clips of the DNS noise shards, but for those that the filter leaves out."""

    def fetch() -> Iterator[Clip]:
        for shard, group in dns_row_groups(root):
            for row in read_dns_row_group(root, shard, group):
                if row.name in dropped:
                    continue
                try:
                    audio, rate = sf.read(io.BytesIO(row.audio), dtype="float32")
                except Exception as error:
                    logging.getLogger(__name__).warning("skip %s: %s", row.name, error)
                    continue
                yield row.name, "mixed/audioset", audio, rate, {}

    return fetch


def sim_rir_members() -> list[str]:
    """The files of the archive of impulse responses that the recipe reads."""
    return [
        f"simulated_rirs_16k/{size}/Room{room:03d}/Room{room:03d}-00001.wav"
        for size in SIM_RIR_SIZES
        for room in SIM_RIR_ROOMS
    ]


def _sim_rirs(archive: Path) -> Fetch:
    """The impulse responses that the recipe uses, read from the archive without unpacking it."""

    def fetch() -> Iterator[Clip]:
        with zipfile.ZipFile(archive) as zipped:
            for member in sim_rir_members():
                audio, rate = sf.read(io.BytesIO(zipped.read(member)), dtype="float32")
                size = member.split("/")[1]
                yield member, f"sim/{size}", audio, rate, {}

    return fetch


def register_local_sources(arguments: TrainArguments, verdicts: NoiseVerdicts) -> None:
    """Have the trainer read its noise and room impulse responses from the checked downloads.

    The trainer turns its sources into pools: it downloads them from the Hub, unpinned, and
    converts them. Registering a source of the same name makes it read the downloaded files of the
    recipe instead, which are pinned and checked, and are the same files, but for the noise that
    the filter leaves out. The impulse responses are another set than the trainer's, whose license
    is not stated, so the trainer is told to build its pool from the recipe's.
    """
    from livekit.wakeword_train import data
    from livekit_wakeword_bench.sources import SourceSpec, register

    register(
        SourceSpec(
            "musan_noise",
            "noise",
            "train",
            _wav_files(
                arguments.musan, sources.MUSAN_NOISE.patterns, "mixed/musan", verdicts.musan_dropped
            ),
            "MUSAN noise (CC BY 4.0), from the recipe's checked download, without the speech",
        )
    )
    register(
        SourceSpec(
            "dns_noise",
            "noise",
            "train",
            _dns_clips(arguments.dns, verdicts.dns_dropped),
            "DNS Challenge noise, AudioSet part (CC BY 4.0), from the recipe's checked download, "
            "without the speech",
        )
    )
    register(
        SourceSpec(
            SIM_RIR_SOURCE,
            "rir",
            "train",
            _sim_rirs(arguments.sim_rir),
            "Simulated room impulse responses (Apache 2.0), from the recipe's checked download",
        )
    )
    data.TRAIN_RIRS = [SIM_RIR_SOURCE]


def load_verdicts(path: Path) -> NoiseVerdicts:
    """The list of the noise to leave out, which the recipe makes before it starts this stage."""
    verdicts = read_verdicts(path)
    if verdicts is None:
        raise RecipeError(
            f"{path} is not the list of the noise to leave out that this recipe makes: run the "
            "recipe's command, which scans the noise before it trains"
        )
    return verdicts


def pools_fingerprint(noise_filter: Path) -> str:
    """What the trainer's pools are made from: the noise that is left out, and the responses taken.

    The impulse responses are named by the digest of their archive and by their files.
    """
    digest = hashlib.sha256()
    digest.update(noise_filter.read_bytes())
    digest.update(sources.SIM_RIR.sha256.encode("utf-8"))
    digest.update("\n".join(sim_rir_members()).encode("utf-8"))
    return digest.hexdigest()


def forget_stale_pools(cache: Path, fingerprint: str) -> bool:
    """Remove the pools and the sources behind them, unless they were made from this fingerprint.

    The trainer reuses what it finds in its cache, whatever it was made from, so it would go on
    training on the noise of an earlier run. True if anything was removed.
    """
    marker = cache / POOLS_FINGERPRINT_FILE
    if marker.is_file() and marker.read_text(encoding="utf-8") == fingerprint:
        return False
    for folder in (cache / "pools", cache / "sources"):
        if folder.exists():
            shutil.rmtree(folder)
    cache.mkdir(parents=True, exist_ok=True)
    with replacing(marker) as partial:
        partial.write_text(fingerprint, encoding="utf-8")
    return True


def refresh_pools(arguments: TrainArguments) -> None:
    """Have the trainer build its pools again if the noise or the impulse responses changed.

    This runs where the trainer's cache is, which is under the home that the recipe gave this
    process. It removes files, so it first makes sure that the trainer's cache is the recipe's.
    """
    from livekit.wakeword_train import data

    if arguments.trainer_cache != data.CACHE:
        raise RecipeError(
            f"the trainer caches in {data.CACHE}, not in {arguments.trainer_cache}: "
            "it is not touched"
        )
    if forget_stale_pools(arguments.trainer_cache, pools_fingerprint(arguments.noise_filter)):
        print(
            "the noise or the impulse responses changed: the trainer builds its pools", flush=True
        )


def train(arguments: TrainArguments) -> Path:
    """Train, calibrate and export the model; returns the path of the ONNX file."""
    from livekit.wakeword_train import WakeWordConfig
    from livekit.wakeword_train.pipeline import run_train

    verdicts = load_verdicts(arguments.noise_filter)
    bench = yaml.safe_load((arguments.dataset / "natural/bench_config.yaml").read_text("utf-8"))
    counts = bench["splits"]["train"]
    # The trainer asks for half the positives, and doubles them: it has no steered set for French.
    config = WakeWordConfig.model_validate(
        {
            "wakeword": bench["wake_word"],
            "model_name": MODEL_NAME,
            "language": bench["language"],
            "hard_negatives": bench["hard_negatives"],
            "output_dir": str(arguments.output),
            "data_dir": str(arguments.dataset),
            "n_positive": counts["n_positive"] // 2,
            "n_confusable": counts["n_adversarial"],
            "n_sentence": counts["n_speech"],
            "steps": arguments.steps,
        }
    )
    register_local_sources(arguments, verdicts)
    refresh_pools(arguments)
    return Path(run_train(config, type="standard"))


def main(argv: list[str]) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    arguments = TrainArguments.from_json(Path(argv[1]).read_text(encoding="utf-8"))
    started = time.monotonic()
    model = train(arguments)
    seconds = round(time.monotonic() - started)
    arguments.result.write_text(json.dumps({"model": str(model), "seconds": seconds}), "utf-8")
    print(f"trained {model} in {seconds} s", flush=True)
    sys.stdout.flush()
    sys.stderr.flush()
    # The model is written. The data loader's workers can keep this process from ending, so end
    # the workers, then the process, without waiting for the loader to wind down.
    for child in multiprocessing.active_children():
        child.terminate()
    os._exit(0)


if __name__ == "__main__":
    main(sys.argv)
