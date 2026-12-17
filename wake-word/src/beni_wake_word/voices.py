"""The voices of the recipe, and which of them only test.

Each voice is either a training voice or a test voice, never both, so that the measurement is made
on voices that the model never heard. A `say` voice is a test voice when it is one of a fixed few
by name, and a Piper speaker when its number is a multiple of the voice's `holdout_every`.
"""

from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal, get_args

from beni_wake_word.errors import RecipeError
from beni_wake_word.languages import LANGUAGES, Lang, language_of
from beni_wake_word.sources import PiperSpec

Engine = Literal["say", "piper"]
ENGINES: tuple[Engine, ...] = get_args(Engine)

# The `say` voices that make sounds rather than speech, which no one would ask Beni to speak with.
NOVELTY = frozenset(
    {
        "Bad News",
        "Bahh",
        "Bells",
        "Boing",
        "Bubbles",
        "Cellos",
        "Good News",
        "Jester",
        "Organ",
        "Superstar",
        "Trinoids",
        "Whisper",
        "Wobble",
        "Zarvox",
    }
)
# Held out of training: the measurement hears these `say` voices only. They are named without the
# language that the listing adds in parentheses, which depends on the language of the system.
SAY_TEST_VOICES: dict[Lang, tuple[str, ...]] = {
    "fr": ("Thomas", "Jacques", "Eddy", "Shelley"),
    "en": ("Samantha", "Daniel", "Karen", "Reed", "Tara"),
}
# A voice that speaks several languages keeps its timbre in all of them, so the test voices of a
# language are not training voices in another one either.
HELD_OUT_NAMES = frozenset(name for names in SAY_TEST_VOICES.values() for name in names)

SAY_TIMEOUT_SECONDS = 30

# A long name leaves one space before the locale: "Eddy (Français (France)) fr_FR    # Bonjour".
_LISTING_LINE = re.compile(r"^(?P<name>.+?)\s+(?P<locale>[a-z]{2,3}_[A-Za-z0-9]+)\s+#")
_LANGUAGE_SUFFIX = re.compile(r"\s*\(.*\)$")


class SayError(RecipeError):
    """`say` is missing or does not list its voices."""


@dataclass(frozen=True)
class SayVoice:
    """A voice that `say -v ?` lists."""

    name: str
    locale: str
    lang: Lang

    @property
    def base_name(self) -> str:
        return _LANGUAGE_SUFFIX.sub("", self.name)


@dataclass(frozen=True)
class Voice:
    """A voice of a plan: a `say` voice, or one speaker of a Piper voice."""

    engine: Engine
    lang: Lang
    name: str
    speaker: int | None = None

    @property
    def voice_id(self) -> str:
        return f"{self.engine}:{self.name}" + ("" if self.speaker is None else f":{self.speaker}")


def parse_say_voices(listing: str) -> list[SayVoice]:
    """The French and English voices that `say -v ?` lists, without the novelty voices.

    Names such as "Eddy (Français (France))" are kept whole: `say -v` takes them that way.
    """
    voices: dict[tuple[str, str], SayVoice] = {}
    for line in listing.splitlines():
        match = _LISTING_LINE.match(line)
        if not match:
            continue
        lang = language_of(match["locale"][:2])
        if lang is None:
            continue
        voice = SayVoice(match["name"].strip(), match["locale"], lang)
        if voice.base_name not in NOVELTY:
            voices.setdefault((voice.name, voice.locale), voice)
    return list(voices.values())


def list_say_voices() -> tuple[str, list[SayVoice]]:
    """What `say -v ?` printed, and the voices of the recipe that it lists."""
    try:
        done = subprocess.run(
            ["say", "-v", "?"],
            capture_output=True,
            text=True,
            check=True,
            timeout=SAY_TIMEOUT_SECONDS,
        )
    except FileNotFoundError:
        raise SayError("the say command is missing: the recipe needs macOS") from None
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise SayError(f"say -v ? failed: {error}") from error
    return done.stdout, parse_say_voices(done.stdout)


def split_say_voices(
    voices: list[SayVoice],
) -> tuple[dict[Lang, list[Voice]], dict[Lang, list[Voice]]]:
    """The training voices and the test voices of each language."""
    train: dict[Lang, list[Voice]] = {lang: [] for lang in LANGUAGES}
    test: dict[Lang, list[Voice]] = {lang: [] for lang in LANGUAGES}
    for voice in voices:
        if voice.base_name in SAY_TEST_VOICES[voice.lang]:
            test[voice.lang].append(Voice("say", voice.lang, voice.name))
        elif voice.base_name not in HELD_OUT_NAMES:
            train[voice.lang].append(Voice("say", voice.lang, voice.name))
    return train, test


def split_piper_speakers(spec: PiperSpec, config_text: str) -> tuple[list[Voice], list[Voice]]:
    """The speakers of a Piper voice that train and those that test, from its config.

    A voice with one speaker has the speaker None. The test speakers are every `holdout_every`th
    one, or all of them for a voice that only tests.
    """
    config = json.loads(config_text)
    count = int(config.get("num_speakers", 1))
    ids: list[int | None]
    if count <= 1:
        ids = [None]
    elif spec.speakers is None:
        ids = list(range(count))
    else:
        speaker_map: dict[str, int] = config["speaker_id_map"]
        ids = [*sorted(speaker_map[name] for name in spec.speakers)]

    def voices(speakers: Sequence[int | None]) -> list[Voice]:
        return [Voice("piper", spec.lang, spec.name, speaker) for speaker in speakers]

    if spec.test_only:
        return [], voices(ids)
    if spec.holdout_every is None:
        return voices(ids), []
    every = spec.holdout_every
    train = [i for i in ids if i is not None and i % every != 0]
    test = [i for i in ids if i is not None and i % every == 0]
    return voices(train), voices(test)
