"""The plan: the same clips for the same inputs, and no voice or text shared by train and test."""

import json
import random
import unittest

from beni_wake_word import sources
from beni_wake_word import texts as bank
from beni_wake_word.languages import LANGUAGES, Lang
from beni_wake_word.plan import (
    MIXED_PACE,
    NEAR_MISSES,
    POSITIVES,
    SETS,
    Group,
    Job,
    PlanTexts,
    Roster,
    SetName,
    build_plan,
    make_part,
    make_roster,
    scaled,
    spread,
)
from beni_wake_word.voices import Voice

SAY_TRAIN: dict[Lang, list[Voice]] = {
    "fr": [Voice("say", "fr", f"Voix {i} (Français)") for i in range(5)],
    "en": [Voice("say", "en", f"Voice {i}") for i in range(6)],
}
SAY_TEST: dict[Lang, list[Voice]] = {
    "fr": [Voice("say", "fr", "Thomas"), Voice("say", "fr", "Jacques")],
    "en": [Voice("say", "en", "Samantha"), Voice("say", "en", "Daniel")],
}


def piper_config(count: int, names: dict[str, int] | None = None) -> str:
    config: dict[str, object] = {"num_speakers": count}
    if names is not None:
        config["speaker_id_map"] = names
    return json.dumps(config)


def piper_configs() -> dict[str, str]:
    arctic = {name: i for i, name in enumerate(["aew", "ahw", "aup", "awb", "axb", "bdl", "clb"])}
    arctic.update({"fem": 7, "gka": 8, "jmk": 9, "ksp": 10, "ljm": 11, "rms": 12, "rxr": 13})
    arctic.update({"slp": 14, "slt": 15})
    configs = {spec.name: piper_config(1) for spec in sources.PIPER_VOICES}
    configs["fr_FR-mls-medium"] = piper_config(60)
    configs["en_US-libritts_r-medium"] = piper_config(120)
    configs["en_GB-vctk-medium"] = piper_config(50)
    configs["en_US-arctic-medium"] = piper_config(len(arctic), arctic)
    return configs


def fake_texts() -> PlanTexts:
    def sentences(prefix: str, count: int) -> list[str]:
        return [f"{prefix} phrase ordinaire numéro {i} pour les essais." for i in range(count)]

    return PlanTexts(
        sentences_train={"fr": sentences("train fr", 1300), "en": sentences("train en", 1400)},
        sentences_dev={"fr": sentences("dev fr", 110), "en": sentences("dev en", 140)},
    )


def fake_roster() -> Roster:
    return make_roster(SAY_TRAIN, SAY_TEST, piper_configs())


class HelpersTest(unittest.TestCase):
    def test_a_share_of_a_count_keeps_at_least_one_clip(self) -> None:
        self.assertEqual(scaled(1000, 1.0), 1000)
        self.assertEqual(scaled(1000, 0.25), 250)
        self.assertEqual(scaled(5, 0.03), 1)

    def test_spread_uses_every_voice_about_as_often_in_a_shuffled_order(self) -> None:
        voices = SAY_TRAIN["en"][:3]

        chosen = spread(random.Random(1), voices, 10)

        self.assertEqual(len(chosen), 10)
        counts = [chosen.count(voice) for voice in voices]
        self.assertLessEqual(max(counts) - min(counts), 1)

    def test_spread_of_no_voice_is_no_clip(self) -> None:
        self.assertEqual(spread(random.Random(1), [], 5), [])

    def test_a_named_pace_is_the_same_each_time_and_a_mixed_one_is_between_the_extremes(
        self,
    ) -> None:
        rng = random.Random(1)

        self.assertEqual(
            [make_part(rng, "x", pacing).pace for pacing in ("normal", "slow", "fast")],
            [1.0, 0.7, 1.4],
        )
        low, high = MIXED_PACE
        for _ in range(50):
            part = make_part(rng, "x", "mix")
            self.assertTrue(low <= part.pace <= high, part)
            self.assertTrue(0 <= part.variation <= 1, part)


class RosterTest(unittest.TestCase):
    def test_held_out_speakers_are_the_multiples_and_never_train(self) -> None:
        roster = fake_roster()

        for name, every in (
            ("fr_FR-mls-medium", 10),
            ("en_US-libritts_r-medium", 15),
            ("en_GB-vctk-medium", 10),
        ):
            train = {voice.speaker for voice in roster.piper_train[name]}
            test = {voice.speaker for voice in roster.piper_test[name]}
            self.assertTrue(test, name)
            self.assertFalse(train & test, name)
            self.assertTrue(all(s is not None and s % every == 0 for s in test), name)
            self.assertTrue(all(s is not None and s % every != 0 for s in train), name)

    def test_at_most_a_few_speakers_of_a_voice_are_test_voices(self) -> None:
        roster = fake_roster()

        self.assertEqual(len(roster.piper_test["fr_FR-mls-medium"]), 6)
        self.assertEqual(len(roster.piper_test["en_US-libritts_r-medium"]), 4)
        self.assertEqual(len(roster.piper_test["en_GB-vctk-medium"]), 4)

    def test_the_voice_that_only_tests_never_trains(self) -> None:
        roster = fake_roster()

        self.assertEqual(roster.piper_train["fr_FR-gilles-low"], [])
        self.assertEqual(len(roster.piper_test["fr_FR-gilles-low"]), 1)

    def test_arctic_trains_with_the_licensed_speakers_only(self) -> None:
        roster = fake_roster()
        speakers = {voice.speaker for voice in roster.piper_train["en_US-arctic-medium"]}

        self.assertEqual(speakers, {3, 5, 6, 9, 10, 12, 15})

    def test_a_group_is_the_say_voices_of_a_language_or_the_speakers_of_a_piper_voice(self) -> None:
        roster = fake_roster()

        self.assertEqual(roster.train_voices(Group("fr")), SAY_TRAIN["fr"])
        self.assertEqual(
            roster.train_voices(Group("fr", "fr_FR-mls-medium")),
            roster.piper_train["fr_FR-mls-medium"],
        )

    def test_the_test_voices_of_a_language_are_those_of_say_then_those_of_piper(self) -> None:
        roster = fake_roster()

        for lang in LANGUAGES:
            voices = roster.test_voices(lang)
            self.assertEqual(voices[: len(SAY_TEST[lang])], SAY_TEST[lang])
            self.assertTrue(all(voice.lang == lang for voice in voices))
            self.assertTrue(any(voice.engine == "piper" for voice in voices))

    def test_every_group_of_the_plan_is_a_voice_of_its_own_language(self) -> None:
        names = {spec.name: spec.lang for spec in sources.PIPER_VOICES}

        for group in [*POSITIVES, *NEAR_MISSES]:
            if group.piper is not None:
                self.assertEqual(names[group.piper], group.lang, group)


class PlanTest(unittest.TestCase):
    def setUp(self) -> None:
        self.roster = fake_roster()
        self.texts = fake_texts()
        self.plan = build_plan(self.roster, self.texts, 1.0)

    def jobs(self, *names: SetName) -> list[Job]:
        return [job for name in names for job in self.plan[name]]

    def test_the_same_inputs_plan_the_same_clips(self) -> None:
        again = build_plan(fake_roster(), fake_texts(), 1.0)

        self.assertEqual(self.plan, again)

    def test_a_smaller_share_plans_fewer_clips_and_keeps_every_set(self) -> None:
        small = build_plan(self.roster, self.texts, 0.03)

        self.assertEqual(sorted(small), sorted(SETS))
        for name in SETS:
            with self.subTest(name=name):
                self.assertGreater(len(small[name]), 0)
                self.assertLess(len(small[name]), len(self.plan[name]))

    def test_the_full_recipe_plans_about_twelve_thousand_clips(self) -> None:
        total = sum(len(jobs) for jobs in self.plan.values())

        self.assertTrue(10_000 < total < 14_000, total)

    def test_every_clip_has_an_id_of_its_own(self) -> None:
        ids = [job.id for jobs in self.plan.values() for job in jobs]

        self.assertEqual(len(ids), len(set(ids)))

    def test_every_clip_knows_the_set_that_it_belongs_to(self) -> None:
        for name, jobs in self.plan.items():
            for job in jobs:
                self.assertEqual(job.set_name, name, job.id)
                self.assertTrue(job.id.startswith(f"{name}_"), job.id)

    def test_training_clips_use_training_voices_and_test_clips_use_test_voices(self) -> None:
        train = {
            voice.voice_id
            for group in [*self.roster.say_train.values(), *self.roster.piper_train.values()]
            for voice in group
        }
        test = {
            voice.voice_id
            for group in [*self.roster.say_test.values(), *self.roster.piper_test.values()]
            for voice in group
        }
        self.assertFalse(train & test)

        for job in self.jobs("train_pos", "train_conf", "train_sent", "train_beni", "calib_sent"):
            self.assertIn(job.voice.voice_id, train, job.id)
        for job in self.jobs("test_pos", "test_conf", "test_sent", "test_own"):
            self.assertIn(job.voice.voice_id, test, job.id)

    def test_no_text_of_the_tests_is_in_the_training(self) -> None:
        train = {job.text.lower() for job in self.jobs("train_pos", "train_conf", "train_beni")}
        train |= {job.text for job in self.jobs("train_sent", "calib_sent")}
        test = {job.text.lower() for job in self.jobs("test_conf", "test_own")}
        test |= {job.text for job in self.jobs("test_sent")}

        self.assertFalse(train & test)

    def test_sentences_with_beni_in_them_never_say_the_wake_phrase(self) -> None:
        jobs = self.jobs("train_beni")

        self.assertGreater(len(jobs), 300)
        for job in jobs:
            self.assertIn("beni", job.text.lower())
            self.assertNotRegex(job.text.lower(), r"\b(h[ée]|hey)[ ,.!]*beni")

    def test_near_misses_never_say_the_wake_phrase(self) -> None:
        for job in self.jobs("train_conf", "test_conf"):
            self.assertNotRegex(job.text.lower(), r"\bbeni\b", job.text)

    def test_the_phrase_is_always_one_of_the_parts(self) -> None:
        for jobs in self.plan.values():
            for job in jobs:
                first, last = job.phrase
                self.assertTrue(0 <= first <= last < len(job.parts), job.id)
                self.assertEqual(len(job.gaps_ms), len(job.parts) - 1, job.id)

    def test_every_voice_is_asked_for_a_pace_and_a_variation_that_it_can_follow(self) -> None:
        low, high = MIXED_PACE
        for jobs in self.plan.values():
            for job in jobs:
                for part in job.parts:
                    self.assertTrue(low <= part.pace <= high, job.id)
                    self.assertTrue(0 <= part.variation <= 1, job.id)

    def test_held_out_positives_say_the_wake_phrase_in_all_the_paces(self) -> None:
        positives = self.jobs("test_pos")
        paces = {job.pacing for job in positives}
        phrases = {job.phrase_text for job in positives}

        self.assertTrue({"normal", "slow", "fast", "pause", "question"} <= paces)
        self.assertIn(bank.WAKE_TEST, phrases)
        self.assertTrue(all("beni" in phrase.lower() for phrase in phrases))

    def test_the_two_pieces_of_a_phrase_with_a_question_are_said_at_one_pace(self) -> None:
        for job in self.jobs("test_pos"):
            if len(job.parts) == 2:
                first, second = job.parts
                self.assertEqual((first.pace, first.variation), (second.pace, second.variation))
                self.assertNotEqual(first.text, second.text)

    def test_own_answers_are_said_by_the_held_out_voices_of_say_and_say_who_they_name(self) -> None:
        jobs = self.jobs("test_own")

        self.assertEqual({job.voice.engine for job in jobs}, {"say"})
        self.assertTrue(any(job.has_beni for job in jobs))
        self.assertTrue(any(not job.has_beni for job in jobs))
        for job in jobs:
            self.assertEqual(job.has_beni, "beni" in job.text.lower(), job.text)


if __name__ == "__main__":
    unittest.main()
