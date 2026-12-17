"""The voices and the sentences of this run, found on this Mac and in the downloads."""

from __future__ import annotations

import hashlib
import json
import multiprocessing
from collections.abc import Iterable
from pathlib import Path

from beni_wake_word.clips import SAMPLE_RATE, TRAIN_SENTENCE_BOUNDS, speech_is_plausible
from beni_wake_word.downloads import Downloaded, Log
from beni_wake_word.errors import RecipeError
from beni_wake_word.files import replacing
from beni_wake_word.languages import LANGUAGES, Lang
from beni_wake_word.plan import Part, PlanTexts, Roster, make_roster
from beni_wake_word.settings import Settings
from beni_wake_word.sources import Split
from beni_wake_word.synth import is_silent, speech_bounds, synthesize_say
from beni_wake_word.texts import load_sentences
from beni_wake_word.voices import SayVoice, list_say_voices, split_say_voices

# Each list of FLEURS sentences is shuffled with its own seed, so that the plan is always the same.
SENTENCE_SEEDS: dict[tuple[Lang, Split], int] = {
    ("fr", "train"): 1,
    ("en", "train"): 2,
    ("fr", "dev"): 3,
    ("en", "dev"): 4,
}

PROBE_TEXTS: dict[Lang, str] = {
    "fr": "Bonjour, je suis un assistant vocal.",
    "en": "Hello, I am a voice assistant.",
}
PROBE_TIMEOUT_SECONDS = 20


def _probe_say(voice: SayVoice, tmp_dir: Path) -> bool:
    """Whether the voice says a sentence of its language, and not silence or a chirp."""
    text = PROBE_TEXTS[voice.lang]
    try:
        samples = synthesize_say(voice.name, Part(text), tmp_dir, PROBE_TIMEOUT_SECONDS)
    except (RuntimeError, OSError):
        return False
    if is_silent(samples):
        return False
    first, last = speech_bounds(samples)
    return speech_is_plausible((last - first) / SAMPLE_RATE, text, TRAIN_SENTENCE_BOUNDS)


def probe_key(listing: str) -> str:
    """What the answer of the probe depends on: the listing of the voices and the probe's texts."""
    return hashlib.sha256((listing + json.dumps(PROBE_TEXTS)).encode("utf-8")).hexdigest()


def probe_say_voices(
    voices: Iterable[SayVoice], listing: str, work_root: Path, processes: int, log: Log
) -> list[SayVoice]:
    """The voices that say a sentence, among those that `say -v ?` lists.

    Some listed voices are not installed, or make silence. The answer is kept until the listing
    of voices changes, as probing the dozens of voices takes a minute.
    """
    voices = list(voices)
    tmp_dir = work_root / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    key = probe_key(listing)
    cache = work_root / "say-voices.json"
    if cache.is_file():
        saved = json.loads(cache.read_text(encoding="utf-8"))
        if saved.get("key") == key:
            return [voice for voice in voices if voice.name in set(saved["working"])]
    log(f"say: trying {len(voices)} voices")
    context = multiprocessing.get_context("spawn")
    with context.Pool(processes) as pool:
        verdicts = pool.starmap(_probe_say, [(voice, tmp_dir) for voice in voices])
    working = [voice for voice, ok in zip(voices, verdicts, strict=True) if ok]
    log(f"say: {len(working)} of {len(voices)} voices say a sentence")
    answer = {"key": key, "working": [voice.name for voice in working]}
    with replacing(cache) as partial:
        partial.write_text(json.dumps(answer, ensure_ascii=False), encoding="utf-8")
    return working


def build_roster(settings: Settings, downloaded: Downloaded, log: Log) -> Roster:
    """The `say` voices that work on this Mac, and the speakers of the Piper voices."""
    listing, listed = list_say_voices()
    working = probe_say_voices(listed, listing, settings.work_root, settings.jobs, log)
    train, test = split_say_voices(working)
    for lang in LANGUAGES:
        log(f"say, {lang}: {len(train[lang])} training voices, {len(test[lang])} test voices")
    if not any(train.values()):
        raise RecipeError(
            "no voice of say works: the recipe needs macOS voices in French or English"
        )
    configs = {
        name: files.config.read_text(encoding="utf-8") for name, files in downloaded.piper.items()
    }
    return make_roster(train, test, configs)


def load_plan_texts(downloaded: Downloaded) -> PlanTexts:
    """The ordinary sentences of FLEURS, which the clips of the background speech say."""
    return PlanTexts(
        sentences_train={
            lang: load_sentences(
                downloaded.fleurs[(lang, "train")], SENTENCE_SEEDS[(lang, "train")]
            )
            for lang in LANGUAGES
        },
        sentences_dev={
            lang: load_sentences(downloaded.fleurs[(lang, "dev")], SENTENCE_SEEDS[(lang, "dev")])
            for lang in LANGUAGES
        },
    )
