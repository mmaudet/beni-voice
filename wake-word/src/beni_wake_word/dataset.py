"""The trainer's data, built from the clips: what livekit-wakeword makes with LiveKit Cloud.

The trainer reads a dataset in the format of livekit-wakeword-bench, which `run_setup` fills with
speech from LiveKit Cloud's text-to-speech. The recipe fills it from the local clips instead:

- `natural/` holds the positives ("Hé Beni"), the adversarial clips (near misses and sentences with
  Beni's name in them) and some sentences, with where the phrase is in each;
- `speech/` is the background speech that the trainer mixes into its batches, in place of the
  LibriSpeech, FLEURS and Common Voice recordings that it streams from the Hub by default;
- `calibration/` is the speech that sets the threshold of 0.5 false wake-ups per hour.
"""

from __future__ import annotations

import io
import random
import shutil
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import soundfile as sf
import yaml
from livekit_wakeword_bench.dataset import ShardWriter

from beni_wake_word import texts as bank
from beni_wake_word.clips import (
    SAMPLE_RATE,
    TRAIN_PHRASE_BOUNDS,
    TRAIN_SENTENCE_BOUNDS,
    Bounds,
    ClipRow,
    clip_path,
    keep_plausible,
    made_rows,
)
from beni_wake_word.downloads import Log
from beni_wake_word.errors import RecipeError
from beni_wake_word.languages import LANGUAGES
from beni_wake_word.plan import Job, SetName, scaled

SHARD_CLIPS = 1000
POOL_SHARD_CLIPS = 200
POOL_ROW_GROUP = 24
# The most English clips among the positives and the near misses of the full recipe: the wake word
# is French first, and the English variants must not outnumber the French ones.
MAX_ENGLISH_POSITIVES = 900
MAX_ENGLISH_NEAR_MISSES = 500
SPEECH_CLIPS = 400
SEED = 7


class DatasetError(RecipeError):
    """The clips cannot make a training set; the message says what is missing."""


@dataclass(frozen=True)
class DatasetCounts:
    positives: int
    adversarial: int
    speech: int
    pool_clips: int
    pool_hours: float
    calibration_clips: int
    calibration_hours: float


def balance_languages(rows: Sequence[ClipRow], max_english: int) -> list[ClipRow]:
    """All the French clips and at most `max_english` English ones, in the order they came."""
    english = [row for row in rows if row.lang == "en"]
    if len(english) > max_english:
        dropped = {
            row.id for row in random.Random(SEED).sample(english, len(english) - max_english)
        }
        return [row for row in rows if row.id not in dropped]
    return list(rows)


def _read_clip(work_dir: Path, row: ClipRow) -> np.ndarray:
    samples, rate = sf.read(clip_path(work_dir, row), dtype="float32")
    if rate != SAMPLE_RATE:
        raise DatasetError(f"{row.file} is at {rate} Hz, not {SAMPLE_RATE} Hz")
    return np.asarray(samples, dtype=np.float32)


def _meta(
    row: ClipRow, category: str, label: int, index: int, phrase: str
) -> dict[str, str | int | float | bool]:
    return {
        "id": f"{category}-{index:05d}",
        "label": label,
        "category": category,
        "wake_word": bank.WAKE_WORD,
        "text": row.text,
        "phrase": phrase,
        "provider": row.engine,
        "voice_name": row.voice_id,
        "language": row.lang,
        "held_out_voice": False,
        "onset_s": row.phrase_start_s,
        "offset_s": row.phrase_end_s,
        "phrase_onset_s": row.phrase_start_s,
        "phrase_offset_s": row.phrase_end_s,
    }


def _write_bench_dataset(
    work_dir: Path,
    out: Path,
    positives: Sequence[ClipRow],
    adversarial: Sequence[ClipRow],
    speech: Sequence[ClipRow],
) -> None:
    writer = ShardWriter(out, "train", SAMPLE_RATE, shard_size=SHARD_CLIPS)
    for index, row in enumerate(positives):
        writer.add(_read_clip(work_dir, row), _meta(row, "positive", 1, index, bank.WAKE_WORD))
    for index, row in enumerate(adversarial):
        writer.add(_read_clip(work_dir, row), _meta(row, "adversarial", 0, index, row.phrase_text))
    for index, row in enumerate(speech):
        writer.add(_read_clip(work_dir, row), _meta(row, "speech", 0, index, ""))
    writer.flush()
    hard_negatives = sorted({text for lang in LANGUAGES for text in bank.NEAR_MISSES_TRAIN[lang]})
    config = {
        "wake_word": bank.WAKE_WORD,
        "language": "fr",
        "pronunciations": {},
        "hard_negatives": hard_negatives,
        "splits": {
            "train": {
                "n_positive": len(positives),
                "n_adversarial": len(adversarial),
                "n_speech": len(speech),
            }
        },
        "note": "built from clips that macOS say and Piper made on this Mac; no TTS service",
    }
    (out / "bench_config.yaml").write_text(
        yaml.safe_dump(config, allow_unicode=True, sort_keys=False), encoding="utf-8"
    )


def _write_pool(
    work_dir: Path, rows: Sequence[ClipRow], directory: Path, prefix: str, seed: int
) -> float:
    """Shards of FLAC clips in parquet files, the form of the speech that the trainer streams.

    Returns the hours of speech in the pool.
    """
    directory.mkdir(parents=True, exist_ok=True)
    shuffled = list(rows)
    random.Random(seed).shuffle(shuffled)
    schema = pa.schema(
        [
            pa.field(
                "audio", pa.struct([pa.field("bytes", pa.binary()), pa.field("path", pa.string())])
            )
        ]
    )
    for start in range(0, len(shuffled), POOL_SHARD_CLIPS):
        cells = []
        for row in shuffled[start : start + POOL_SHARD_CLIPS]:
            buffer = io.BytesIO()
            sf.write(
                buffer, _read_clip(work_dir, row), SAMPLE_RATE, format="FLAC", subtype="PCM_16"
            )
            cells.append({"audio": {"bytes": buffer.getvalue(), "path": f"{row.id}.flac"}})
        table = pa.Table.from_pylist(cells, schema=schema)
        shard = directory / f"{prefix}-{start // POOL_SHARD_CLIPS:05d}.parquet"
        pq.write_table(table, shard, row_group_size=POOL_ROW_GROUP)
    return sum(row.duration_s for row in shuffled) / 3600


def _believable(
    work_dir: Path, plan: dict[SetName, list[Job]], name: SetName, bounds: Bounds, log: Log
) -> list[ClipRow]:
    """The made clips of a set that say their text."""
    good = keep_plausible(made_rows(work_dir, name, plan[name]), bounds)
    log(f"{name}: {len(good)} of {len(plan[name])} planned clips say their text")
    return good


def build_datasets(
    work_dir: Path, plan: dict[SetName, list[Job]], scale: float, log: Log
) -> DatasetCounts:
    """Build the training set, the background speech and the calibration speech from the clips."""
    positives = balance_languages(
        _believable(work_dir, plan, "train_pos", TRAIN_PHRASE_BOUNDS, log),
        scaled(MAX_ENGLISH_POSITIVES, scale),
    )
    if len(positives) % 2:  # the trainer asks for twice half the count
        positives = positives[:-1]
    near_misses = balance_languages(
        _believable(work_dir, plan, "train_conf", TRAIN_PHRASE_BOUNDS, log),
        scaled(MAX_ENGLISH_NEAR_MISSES, scale),
    )
    beni_name = _believable(work_dir, plan, "train_beni", TRAIN_SENTENCE_BOUNDS, log)
    sentences = _believable(work_dir, plan, "train_sent", TRAIN_SENTENCE_BOUNDS, log)
    calibration = _believable(work_dir, plan, "calib_sent", TRAIN_SENTENCE_BOUNDS, log)
    adversarial = [*near_misses, *beni_name]
    speech = sentences[: scaled(SPEECH_CLIPS, scale)]
    for name, rows in (
        ("positives", positives),
        ("near misses", adversarial),
        ("sentences", sentences),
        ("calibration sentences", calibration),
    ):
        if not rows:
            raise DatasetError(
                f"no clip is left for the {name}: look at the failures above, or run again"
            )

    root = work_dir / "dataset"
    shutil.rmtree(root, ignore_errors=True)
    _write_bench_dataset(work_dir, root / "natural", positives, adversarial, speech)
    pool_hours = _write_pool(work_dir, sentences, root / "speech", "train", SEED)
    calibration_hours = _write_pool(work_dir, calibration, root / "calibration", "calib", SEED)
    counts = DatasetCounts(
        positives=len(positives),
        adversarial=len(adversarial),
        speech=len(speech),
        pool_clips=len(sentences),
        pool_hours=pool_hours,
        calibration_clips=len(calibration),
        calibration_hours=calibration_hours,
    )
    log(
        f"dataset: {counts.positives} positives, {counts.adversarial} adversarial "
        f"({len(beni_name)} with Beni's name), {counts.speech} sentences; background speech "
        f"{counts.pool_clips} clips, {pool_hours:.2f} h; calibration {counts.calibration_clips} "
        f"clips, {calibration_hours:.2f} h"
    )
    return counts
