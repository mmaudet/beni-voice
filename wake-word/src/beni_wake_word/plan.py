"""The plan of the synthetic clips: which voice says which text, and how.

The plan is a pure function of the voices, the sentences and the share of the clips to make, so the
same inputs plan the same clips. The counts below are those of the full recipe, which plans about
12,000 clips; a smaller share scales them, keeps at least one clip in each group, and uses the
voices of a group about equally often.

The sets `train_*` and `calib_sent` feed the training and its calibration. The `test_*` sets are for
the final measurement, and use held-out voices and held-out texts only.

The plan does not know what a voice is made of. A piece of speech has a pace and a variation, which
are the same for every voice, and the synthesis turns them into the knobs of its engine.
"""

from __future__ import annotations

import hashlib
import json
import random
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, replace
from typing import Literal, get_args

from beni_wake_word import sources
from beni_wake_word import texts as bank
from beni_wake_word.languages import LANGUAGES, Lang
from beni_wake_word.voices import Voice, split_piper_speakers

SetName = Literal[
    "train_pos",
    "train_conf",
    "train_sent",
    "train_beni",
    "calib_sent",
    "test_pos",
    "test_conf",
    "test_sent",
    "test_own",
]
SETS: tuple[SetName, ...] = get_args(SetName)

SEED = 90

MLS = "fr_FR-mls-medium"
SIWIS = "fr_FR-siwis-medium"
UPMC = "fr_FR-upmc-medium"
GILLES = "fr_FR-gilles-low"
LIBRITTS = "en_US-libritts_r-medium"
VCTK = "en_GB-vctk-medium"
ARCTIC = "en_US-arctic-medium"


@dataclass(frozen=True)
class Group:
    """The training voices that share a number of clips.

    They are the `say` voices that speak `lang`, or, with `piper`, the speakers of that Piper voice.
    """

    lang: Lang
    piper: str | None = None


# Clips of the full recipe for all the voices of a group.
POSITIVES: dict[Group, int] = {
    Group("fr"): 840,
    Group("en"): 240,
    Group("fr", MLS): 1008,
    Group("fr", SIWIS): 200,
    Group("fr", UPMC): 240,
    Group("en", LIBRITTS): 600,
    Group("en", VCTK): 294,
    Group("en", ARCTIC): 105,
}
NEAR_MISSES: dict[Group, int] = {
    Group("fr"): 280,
    Group("en"): 192,
    Group("fr", MLS): 490,
    Group("fr", SIWIS): 80,
    Group("fr", UPMC): 80,
    Group("en", LIBRITTS): 360,
}
# Sentences of FLEURS train: the first 1,000 of each language train, the next ones calibrate. The
# French list holds 1,204 of them, so French calibration has 204, and English has 280 of its 1,355.
SENTENCES_PER_LANGUAGE = 1000
CALIBRATION_SENTENCES_PER_LANGUAGE = 280
# Voices that say each sentence with Beni's name in it, in each language: (say, Piper).
BENI_NAME_VOICES: dict[Lang, tuple[int, int]] = {"fr": (5, 3), "en": (4, 4)}
TEST_VOICES_PER_NEAR_MISS = 8
# Held-out sentences of each language, and the voices that say each: about 3.4 hours in all.
TEST_SENTENCES_PER_LANGUAGE = 110
TEST_VOICES_PER_SENTENCE = 8
# How many held-out speakers of a multi-speaker voice are test voices.
TEST_SPEAKERS = {MLS: 6, LIBRITTS: 4, VCTK: 4}
# The share of the sentences said by `say`, and of the others by the Piper voices that follow.
SENTENCE_SAY_SHARE = 0.35
SENTENCE_PIPER_SHARES: dict[Lang, tuple[tuple[str, float], ...]] = {
    "fr": ((MLS, 0.8), (SIWIS, 0.2)),
    "en": ((LIBRITTS, 0.5), (VCTK, 0.25), (ARCTIC, 0.25)),
}

# The pace of a voice, as a multiple of its own: 1 is as it speaks. A mixed pace is any of those
# between the slow and the fast one.
PACES = {"normal": 1.0, "slow": 0.7, "fast": 1.4}
MIXED_PACE = (PACES["slow"], PACES["fast"])

# What the held-out voices say, as (variant, pacing, phrase, gap in ms), in the order that a smaller
# share keeps them: a phrase at three paces, then a pause between the two words, then a question
# after the phrase, and so on.
PositiveKind = tuple[str, str, str, int]
POSITIVE_KINDS: tuple[PositiveKind, ...] = (
    ("phrase", "normal", bank.WAKE_TEST, 0),
    ("phrase", "slow", bank.WAKE_TEST, 0),
    ("phrase", "fast", bank.WAKE_TEST, 0),
    ("pause", "normal", bank.WAKE_TEST, 400),
    ("phrase+question", "normal", bank.WAKE_TEST, 150),
    ("hey", "normal", bank.WAKE_TEST_ENGLISH, 0),
    *(("phrase", "normal", phrase, 0) for phrase in bank.WAKE_TEST_PUNCTUATED),
    *(("phrase", "slow", phrase, 0) for phrase in bank.WAKE_TEST_PUNCTUATED),
    *(("phrase", "fast", phrase, 0) for phrase in bank.WAKE_TEST_PUNCTUATED),
    ("phrase+question", "normal", bank.WAKE_TEST, 60),
    ("phrase+question", "normal", bank.WAKE_TEST, 300),
)


@dataclass(frozen=True)
class Part:
    """One piece of speech of a clip, for any voice.

    `pace` is the speed as a multiple of the voice's own. `variation`, from 0 to 1, is how much the
    voice may vary its delivery from one clip to the next, for the voices that can: 0.5 is usual.
    """

    text: str
    pace: float = 1.0
    variation: float = 0.5


@dataclass(frozen=True)
class Job:
    """One clip: the pieces of speech, the silences between them, and where the phrase is."""

    id: str
    set_name: SetName
    voice: Voice
    parts: tuple[Part, ...]
    gaps_ms: tuple[int, ...]
    phrase: tuple[int, int]
    phrase_text: str
    lead_ms: int
    trail_ms: int
    text: str
    pacing: str
    variant: str = ""
    has_beni: bool = False


@dataclass(frozen=True)
class Roster:
    """The voices of the plan: `say` voices by language, Piper speakers by voice."""

    say_train: dict[Lang, list[Voice]]
    say_test: dict[Lang, list[Voice]]
    piper_train: dict[str, list[Voice]]
    piper_test: dict[str, list[Voice]]

    def test_voices(self, lang: Lang) -> list[Voice]:
        """The held-out voices that speak `lang`: those of `say` first, then those of Piper."""
        return [*self.say_test[lang], *_speaking(self.piper_test, lang)]

    def train_voices(self, group: Group) -> list[Voice]:
        """The training voices of a group."""
        if group.piper is None:
            return self.say_train[group.lang]
        return self.piper_train[group.piper]

    def train_piper_voices(self, lang: Lang) -> list[Voice]:
        """The training speakers of all the Piper voices that speak `lang`."""
        return _speaking(self.piper_train, lang)


def _speaking(by_voice: dict[str, list[Voice]], lang: Lang) -> list[Voice]:
    return [voice for group in by_voice.values() for voice in group if voice.lang == lang]


@dataclass(frozen=True)
class PlanTexts:
    sentences_train: dict[Lang, list[str]]
    sentences_dev: dict[Lang, list[str]]


def make_roster(
    say_train: dict[Lang, list[Voice]],
    say_test: dict[Lang, list[Voice]],
    piper_configs: dict[str, str],
) -> Roster:
    """The roster of the `say` voices that work and of the Piper voices, from their configs."""
    piper_train: dict[str, list[Voice]] = {}
    piper_test: dict[str, list[Voice]] = {}
    for spec in sources.PIPER_VOICES:
        train, test = split_piper_speakers(spec, piper_configs[spec.name])
        piper_train[spec.name] = train
        piper_test[spec.name] = test[: TEST_SPEAKERS.get(spec.name, len(test))]
    return Roster(say_train, say_test, piper_train, piper_test)


def scaled(count: int, scale: float) -> int:
    """`count` clips of the full recipe, for a share `scale` of it, and at least one."""
    return max(1, round(count * scale))


def spread(rng: random.Random, voices: Sequence[Voice], count: int) -> list[Voice]:
    """`count` voices, each of `voices` used about as often as the others, in a shuffled order."""
    chosen: list[Voice] = []
    while voices and len(chosen) < count:
        cycle = list(voices)
        rng.shuffle(cycle)
        chosen.extend(cycle)
    return chosen[:count]


def make_part(rng: random.Random, text: str, pacing: str) -> Part:
    """A piece of speech at a pace: normal, slow or fast; any other pacing is a random pace."""
    pace = PACES[pacing] if pacing in PACES else rng.uniform(*MIXED_PACE)
    return Part(text, pace, variation=rng.random())


class SetBuilder:
    """Collects the jobs of a set.

    The id of a job holds its rank in the set and a fingerprint of its content, so that a clip made
    for another plan is never taken for one of this plan.
    """

    def __init__(self, name: SetName) -> None:
        self.name = name
        self.rng = random.Random(f"{SEED}:{name}")
        self.jobs: list[Job] = []

    def add(
        self,
        voice: Voice,
        parts: Sequence[Part],
        *,
        text: str,
        pacing: str,
        lead_ms: int,
        trail_ms: int,
        gaps_ms: Sequence[int] = (),
        phrase: tuple[int, int] = (0, 0),
        phrase_text: str | None = None,
        variant: str = "",
        has_beni: bool = False,
    ) -> None:
        content = {
            "set": self.name,
            "voice": asdict(voice),
            "parts": [asdict(part) for part in parts],
            "gaps_ms": list(gaps_ms),
            "phrase": list(phrase),
            "lead_ms": lead_ms,
            "trail_ms": trail_ms,
            "text": text,
            "variant": variant,
        }
        fingerprint = hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()[:8]
        self.jobs.append(
            Job(
                id=f"{self.name}_{len(self.jobs):05d}_{fingerprint}",
                set_name=self.name,
                voice=voice,
                parts=tuple(parts),
                gaps_ms=tuple(gaps_ms),
                phrase=phrase,
                phrase_text=text if phrase_text is None else phrase_text,
                lead_ms=lead_ms,
                trail_ms=trail_ms,
                text=text,
                pacing=pacing,
                variant=variant,
                has_beni=has_beni,
            )
        )

    def add_clip(
        self,
        voice: Voice,
        text: str,
        *,
        pacing: str = "mix",
        lead_ms: int = 100,
        trail_ms: int = 100,
        has_beni: bool = False,
    ) -> None:
        """A clip of one piece of speech, with the whole text as its phrase."""
        part = make_part(self.rng, text, pacing)
        self.add(
            voice,
            [part],
            text=text,
            pacing=pacing,
            lead_ms=lead_ms,
            trail_ms=trail_ms,
            has_beni=has_beni,
        )


def _plan_group_clips(
    name: SetName,
    roster: Roster,
    totals: dict[Group, int],
    scale: float,
    texts_of: Callable[[Lang], Sequence[str]],
) -> list[Job]:
    builder = SetBuilder(name)
    for group, total in totals.items():
        voices = spread(builder.rng, roster.train_voices(group), scaled(total, scale))
        for voice in voices:
            builder.add_clip(voice, builder.rng.choice(texts_of(group.lang)))
    return builder.jobs


def _pick_voice(rng: random.Random, roster: Roster, lang: Lang) -> Voice | None:
    """A training voice for a sentence: `say` for a share of them, else a Piper voice."""
    pools: list[tuple[float, list[Voice]]] = [
        (SENTENCE_SAY_SHARE, roster.train_voices(Group(lang))),
        *(
            (share * (1 - SENTENCE_SAY_SHARE), roster.train_voices(Group(lang, name)))
            for name, share in SENTENCE_PIPER_SHARES[lang]
        ),
    ]
    pools = [(weight, voices) for weight, voices in pools if voices]
    if not pools:
        return None
    voices = rng.choices([v for _, v in pools], weights=[w for w, _ in pools])[0]
    return rng.choice(voices)


def _plan_sentences(
    name: SetName,
    roster: Roster,
    scale: float,
    sentences: dict[Lang, list[str]],
    start: int,
    count: int,
) -> list[Job]:
    builder = SetBuilder(name)
    for lang in LANGUAGES:
        for sentence in sentences[lang][start : start + scaled(count, scale)]:
            voice = _pick_voice(builder.rng, roster, lang)
            if voice is not None:
                builder.add_clip(voice, sentence)
    return builder.jobs


def plan_beni_name(roster: Roster, scale: float) -> list[Job]:
    """Sentences with Beni's name in them, said by training voices: negatives for the wake word."""
    builder = SetBuilder("train_beni")
    for lang in LANGUAGES:
        say_count, piper_count = BENI_NAME_VOICES[lang]
        say_voices = roster.train_voices(Group(lang))
        piper_voices = roster.train_piper_voices(lang)
        for sentence in bank.BENI_NAME_SENTENCES[lang]:
            for voice in spread(builder.rng, say_voices, scaled(say_count, scale)):
                builder.add_clip(voice, sentence)
            for voice in spread(builder.rng, piper_voices, scaled(piper_count, scale)):
                builder.add_clip(voice, sentence)
    return builder.jobs


def _add_positive(builder: SetBuilder, voice: Voice, kind: PositiveKind) -> None:
    variant, pacing, phrase, gap_ms = kind
    lead_ms, trail_ms = 800, 1500
    rng = builder.rng
    if variant == "pause":
        part = make_part(rng, "Hé", pacing)
        builder.add(
            voice,
            [part, replace(part, text="Beni")],
            text="Hé / Beni",
            pacing="pause",
            lead_ms=lead_ms,
            trail_ms=trail_ms,
            gaps_ms=[gap_ms],
            phrase=(0, 1),
            phrase_text=phrase,
            variant="phrase",
        )
    elif variant == "phrase+question":
        part = make_part(rng, phrase, pacing)
        question = rng.choice(bank.QUESTIONS[voice.lang])
        builder.add(
            voice,
            [part, replace(part, text=question)],
            text=f"{phrase} {question}",
            pacing="question",
            lead_ms=lead_ms,
            trail_ms=1000,
            gaps_ms=[gap_ms],
            phrase=(0, 0),
            phrase_text=phrase,
            variant=variant,
        )
    else:
        part = make_part(rng, phrase, pacing)
        builder.add(
            voice,
            [part],
            text=phrase,
            pacing=pacing,
            lead_ms=lead_ms,
            trail_ms=trail_ms,
            variant=variant,
        )


def plan_test_positives(roster: Roster, scale: float) -> list[Job]:
    builder = SetBuilder("test_pos")
    for lang in LANGUAGES:
        kinds = [kind for kind in POSITIVE_KINDS if lang == "en" or kind[0] != "hey"]
        for voice in roster.test_voices(lang):
            for kind in kinds[: scaled(len(kinds), scale)]:
                _add_positive(builder, voice, kind)
    return builder.jobs


def plan_test_near_misses(roster: Roster, scale: float) -> list[Job]:
    builder = SetBuilder("test_conf")
    for lang in LANGUAGES:
        voices = roster.test_voices(lang)
        for phrase in bank.NEAR_MISSES_TEST[lang]:
            chosen = builder.rng.sample(
                voices, min(len(voices), scaled(TEST_VOICES_PER_NEAR_MISS, scale))
            )
            for voice in chosen:
                builder.add_clip(voice, phrase, pacing="normal", lead_ms=800, trail_ms=1500)
    return builder.jobs


def plan_test_sentences(roster: Roster, plan_texts: PlanTexts, scale: float) -> list[Job]:
    builder = SetBuilder("test_sent")
    for lang in LANGUAGES:
        voices = roster.test_voices(lang)
        sentences = plan_texts.sentences_dev[lang]
        for sentence in sentences[: scaled(TEST_SENTENCES_PER_LANGUAGE, scale)]:
            count = min(len(voices), scaled(TEST_VOICES_PER_SENTENCE, scale))
            for voice in builder.rng.sample(voices, count):
                builder.add_clip(voice, sentence, pacing="normal", lead_ms=300, trail_ms=300)
    return builder.jobs


def plan_test_own_answers(roster: Roster, scale: float) -> list[Job]:
    """Beni's own typical answers, said by the held-out `say` voices, half of them with its name."""
    builder = SetBuilder("test_own")
    for lang in LANGUAGES:
        answers = bank.OWN_ANSWERS[lang]
        chosen = sorted(builder.rng.sample(range(len(answers)), scaled(len(answers), scale)))
        for voice in roster.say_test[lang]:
            for index in chosen:
                text, has_beni = answers[index]
                builder.add_clip(
                    voice, text, pacing="normal", lead_ms=300, trail_ms=500, has_beni=has_beni
                )
    return builder.jobs


def build_plan(roster: Roster, plan_texts: PlanTexts, scale: float) -> dict[SetName, list[Job]]:
    """Every set of clips for the share `scale` of the recipe."""
    return {
        "train_pos": _plan_group_clips(
            "train_pos", roster, POSITIVES, scale, lambda lang: bank.WAKE_TRAIN[lang]
        ),
        "train_conf": _plan_group_clips(
            "train_conf", roster, NEAR_MISSES, scale, lambda lang: bank.NEAR_MISSES_TRAIN[lang]
        ),
        "train_sent": _plan_sentences(
            "train_sent", roster, scale, plan_texts.sentences_train, 0, SENTENCES_PER_LANGUAGE
        ),
        "train_beni": plan_beni_name(roster, scale),
        "calib_sent": _plan_sentences(
            "calib_sent",
            roster,
            scale,
            plan_texts.sentences_train,
            SENTENCES_PER_LANGUAGE,
            CALIBRATION_SENTENCES_PER_LANGUAGE,
        ),
        "test_pos": plan_test_positives(roster, scale),
        "test_conf": plan_test_near_misses(roster, scale),
        "test_sent": plan_test_sentences(roster, plan_texts, scale),
        "test_own": plan_test_own_answers(roster, scale),
    }
