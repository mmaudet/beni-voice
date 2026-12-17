"""The made clips: where they are, their rows in the manifest, and whether they say their text.

Under the working folder of a run, `clips/<set>/<id>.wav` is a clip and `manifest/<set>.jsonl` has
one row for each clip of the set that was made.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import soundfile as sf

from beni_wake_word.errors import RecipeError
from beni_wake_word.languages import Lang
from beni_wake_word.plan import Job, SetName
from beni_wake_word.voices import Engine

SAMPLE_RATE = 16000

Bounds = tuple[float, float]

_LETTER = re.compile(r"[^\W\d_]", re.UNICODE)

# Seconds of speech per letter of the phrase, in which a clip is believed to say its text. A fast
# voice says about 14 letters per second. Training sets are stricter than the test sets, which keep
# the clips that a model may fail to hear.
TRAIN_PHRASE_BOUNDS: Bounds = (0.035, 0.17)
TRAIN_SENTENCE_BOUNDS: Bounds = (0.03, 0.14)
TEST_PHRASE_BOUNDS: Bounds = (0.03, 0.25)
TEST_SENTENCE_BOUNDS: Bounds = (0.03, 0.14)


@dataclass(frozen=True)
class ClipRow:
    """A made clip, as the manifest has it. Times are in seconds from the start of the clip."""

    id: str
    set_name: SetName
    file: str
    voice_id: str
    engine: Engine
    lang: Lang
    text: str
    phrase_text: str
    pacing: str
    variant: str
    has_beni: bool
    duration_s: float
    phrase_start_s: float
    phrase_end_s: float

    @classmethod
    def of(cls, job: Job, duration_s: float, phrase_start_s: float, phrase_end_s: float) -> ClipRow:
        """The row of the clip that was made for `job`, from what was measured on the clip."""
        return cls(
            id=job.id,
            set_name=job.set_name,
            file=f"{job.set_name}/{job.id}.wav",
            voice_id=job.voice.voice_id,
            engine=job.voice.engine,
            lang=job.voice.lang,
            text=job.text,
            phrase_text=job.phrase_text,
            pacing=job.pacing,
            variant=job.variant,
            has_beni=job.has_beni,
            duration_s=duration_s,
            phrase_start_s=phrase_start_s,
            phrase_end_s=phrase_end_s,
        )


def clip_path(work_dir: Path, row: ClipRow) -> Path:
    return work_dir / "clips" / row.file


class ClipError(RecipeError):
    """A made clip is not what the recipe makes."""


def read_clip(work_dir: Path, row: ClipRow) -> np.ndarray:
    """The samples of a made clip, as floats between -1 and 1."""
    samples, rate = sf.read(clip_path(work_dir, row), dtype="float32")
    if rate != SAMPLE_RATE:
        raise ClipError(f"{row.file} is at {rate} Hz, not {SAMPLE_RATE} Hz")
    return np.asarray(samples, dtype=np.float32)


def manifest_path(work_dir: Path, set_name: SetName) -> Path:
    return work_dir / "manifest" / f"{set_name}.jsonl"


def count_letters(text: str) -> int:
    return len(_LETTER.findall(text))


def speech_is_plausible(seconds: float, text: str, bounds: Bounds) -> bool:
    """Whether `seconds` of speech last about as long as `text` takes to say.

    Some Piper voices babble on very short texts, and a voice that is not installed may make
    silence: such clips do not say their text, and no set keeps them.
    """
    low, high = bounds
    return low <= seconds / max(count_letters(text), 1) <= high


def is_plausible(row: ClipRow, bounds: Bounds) -> bool:
    """Whether the phrase of the clip lasts about as long as it should take to say."""
    return speech_is_plausible(row.phrase_end_s - row.phrase_start_s, row.phrase_text, bounds)


def keep_plausible(rows: Iterable[ClipRow], bounds: Bounds) -> list[ClipRow]:
    return [row for row in rows if is_plausible(row, bounds)]


def append_row(manifest: Path, row: ClipRow) -> None:
    manifest.parent.mkdir(parents=True, exist_ok=True)
    with manifest.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(asdict(row), ensure_ascii=False) + "\n")


def read_manifest(manifest: Path) -> dict[str, ClipRow]:
    """The rows of a manifest by clip id. A clip made twice counts once, with its last row.

    A line that is not a row of this format, such as the half-written last line of a run that was
    stopped, is left out: its clip is made again.
    """
    rows: dict[str, ClipRow] = {}
    if not manifest.is_file():
        return rows
    with manifest.open(encoding="utf-8") as handle:
        for line in handle:
            try:
                row = ClipRow(**json.loads(line))
            except (ValueError, TypeError):
                continue
            rows[row.id] = row
    return rows


def made_rows(work_dir: Path, set_name: SetName, jobs: Sequence[Job]) -> list[ClipRow]:
    """The made clips of a set that the plan asks for, in the order of the plan."""
    manifest = read_manifest(manifest_path(work_dir, set_name))
    return [manifest[job.id] for job in jobs if job.id in manifest]
