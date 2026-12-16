"""The recipe's settings, read from the environment."""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from beni_wake_word.errors import RecipeError

MODEL_NAME = "he_beni"
DEFAULT_CLIPS = 1.0
DEFAULT_STEPS = 3000
DEFAULT_JOBS = 4


class SettingsError(RecipeError):
    """A setting that cannot be used; the message names it and says what it may be."""


@dataclass(frozen=True)
class Settings:
    home: Path
    models_dir: Path
    clips: float
    steps: int
    jobs: int

    @property
    def is_reduced(self) -> bool:
        """Whether the run trains on less than the full recipe, to check the pipeline quickly."""
        return self.clips < DEFAULT_CLIPS or self.steps < DEFAULT_STEPS

    @property
    def model_path(self) -> Path:
        """Where the model goes: a reduced run never takes the place of a full one."""
        stem = MODEL_NAME
        if self.is_reduced:
            stem = f"{MODEL_NAME}-clips{self.clips:g}-steps{self.steps}"
        return self.models_dir / f"{stem}.onnx"

    @property
    def work_root(self) -> Path:
        """What a run keeps whatever the share of the clips: the voices that work, the noise."""
        return self.home / "work"

    @property
    def work_dir(self) -> Path:
        """The clips and datasets of one share of the clips."""
        return self.work_root / f"clips-{self.clips:g}"

    @property
    def downloads_dir(self) -> Path:
        return self.home / "downloads"

    @property
    def trainer_home(self) -> Path:
        """The folder that stands for the home of the trainer, which caches under ~/.cache."""
        return self.home / "trainer-home"

    @property
    def trainer_cache(self) -> Path:
        """Where the trainer keeps the pools and the sources that it builds, under its home."""
        return self.trainer_home / ".cache" / "livekit-wakeword"

    @property
    def noise_filter_path(self) -> Path:
        """The list of the noise that the trainer must leave out, and the scan that made it."""
        return self.work_root / "noise-filter.json"


def _read_number(environ: Mapping[str, str], name: str, default: float) -> float:
    raw = environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise SettingsError(f"{name} must be a number, not {raw!r}") from None
    if not math.isfinite(value):
        raise SettingsError(f"{name} must be a number, not {raw!r}")
    return value


def _read_count(environ: Mapping[str, str], name: str, default: int) -> int:
    value = _read_number(environ, name, default)
    if value < 1 or not value.is_integer():
        raise SettingsError(f"{name} must be a whole number of at least 1, not {value:g}")
    return int(value)


def read_settings(environ: Mapping[str, str], repo_root: Path) -> Settings:
    home_text = environ.get("BENI_WAKE_WORD_HOME", "").strip()
    home = Path(home_text).expanduser() if home_text else Path.home() / ".cache/beni-voice"
    if not home_text:
        home = home / "wake-word"
    if not home.is_absolute():
        raise SettingsError(f"BENI_WAKE_WORD_HOME must be an absolute path, not {home_text!r}")
    clips = _read_number(environ, "BENI_WAKE_WORD_CLIPS", DEFAULT_CLIPS)
    if not 0 < clips <= DEFAULT_CLIPS:
        raise SettingsError(f"BENI_WAKE_WORD_CLIPS must be above 0 and at most 1, not {clips:g}")
    return Settings(
        home=home,
        models_dir=repo_root / "models",
        clips=clips,
        steps=_read_count(environ, "BENI_WAKE_WORD_STEPS", DEFAULT_STEPS),
        jobs=_read_count(environ, "BENI_WAKE_WORD_JOBS", DEFAULT_JOBS),
    )
