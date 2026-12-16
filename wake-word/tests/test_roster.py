"""The roster: the voices and the sentences that a run finds on this Mac and in its downloads."""

import json
import tempfile
import unittest
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np

from beni_wake_word.clips import SAMPLE_RATE
from beni_wake_word.downloads import Downloaded
from beni_wake_word.errors import RecipeError
from beni_wake_word.languages import LANGUAGES
from beni_wake_word.roster import (
    build_roster,
    load_plan_texts,
    probe_key,
    probe_say_voices,
)
from beni_wake_word.settings import read_settings
from beni_wake_word.sources import Split
from beni_wake_word.voices import SayVoice


def write_transcripts(path: Path, sentences: list[str]) -> Path:
    rows = (
        f"{i}\tfile{i}.wav\t{text}\t{text.lower()}\t100\tFEMALE" for i, text in enumerate(sentences)
    )
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")
    return path


class LoadPlanTextsTest(unittest.TestCase):
    def downloaded(self, folder: Path) -> Downloaded:
        sentences = [
            f"Une phrase très ordinaire numéro {i}, que l'on dit en une fois." for i in range(30)
        ]
        splits: tuple[Split, ...] = ("train", "dev")
        fleurs = {
            (lang, split): write_transcripts(folder / f"{lang}-{split}.tsv", sentences)
            for lang in LANGUAGES
            for split in splits
        }
        return Downloaded(
            encoders=folder,
            fleurs=fleurs,
            piper={},
            musan=folder,
            dns=folder,
            sim_rir=folder,
            silero_vad=folder,
            audioset_segments=folder,
        )

    def test_reads_the_train_and_dev_sentences_of_each_language(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            texts = load_plan_texts(self.downloaded(Path(folder)))

        for lang in LANGUAGES:
            self.assertEqual(len(texts.sentences_train[lang]), 30)
            self.assertEqual(len(texts.sentences_dev[lang]), 30)

    def test_each_list_has_its_own_order_and_always_the_same(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            downloaded = self.downloaded(Path(folder))
            first, second = load_plan_texts(downloaded), load_plan_texts(downloaded)

        self.assertEqual(first, second)
        self.assertNotEqual(first.sentences_train["fr"], first.sentences_train["en"])
        self.assertNotEqual(first.sentences_train["fr"], first.sentences_dev["fr"])


class FakePool:
    """A pool that works in this process."""

    def __enter__(self) -> "FakePool":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def starmap(
        self, function: Callable[..., bool], arguments: Iterable[tuple[Any, ...]]
    ) -> list[bool]:
        return [function(*args) for args in arguments]


class FakeContext:
    def Pool(self, _processes: int) -> FakePool:
        return FakePool()


def speech(seconds: float) -> np.ndarray:
    time = np.arange(int(seconds * SAMPLE_RATE)) / SAMPLE_RATE
    return (0.2 * np.sin(2 * np.pi * 220 * time)).astype(np.float32)


class ProbeSayVoicesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.messages: list[str] = []

    def test_a_saved_answer_for_the_same_listing_is_used_without_probing(self) -> None:
        voices = [SayVoice("Thomas", "fr_FR", "fr"), SayVoice("Broken", "fr_FR", "fr")]
        saved = {"key": probe_key("the listing"), "working": ["Thomas"]}
        (self.work / "say-voices.json").write_text(json.dumps(saved), encoding="utf-8")

        with mock.patch("multiprocessing.get_context", side_effect=AssertionError("pool")):
            working = probe_say_voices(voices, "the listing", self.work, 2, self.messages.append)

        self.assertEqual(working, [voices[0]])

    def test_another_listing_is_probed_again(self) -> None:
        self.assertNotEqual(probe_key("one listing"), probe_key("another listing"))

    def probe(self, results: dict[str, Any], voices: list[SayVoice]) -> list[SayVoice]:
        def say(name: str, *_: object) -> np.ndarray:
            result = results[name]
            if isinstance(result, Exception):
                raise result
            return np.asarray(result)

        with (
            mock.patch("multiprocessing.get_context", return_value=FakeContext()),
            mock.patch("beni_wake_word.roster.synthesize_say", side_effect=say),
        ):
            return probe_say_voices(voices, "listing", self.work, 2, self.messages.append)

    def test_keeps_the_voices_that_say_a_sentence_and_leaves_out_silence_chirps_and_failures(
        self,
    ) -> None:
        voices = [
            SayVoice("Thomas", "fr_FR", "fr"),
            SayVoice("Silent", "fr_FR", "fr"),
            SayVoice("Chirp", "fr_FR", "fr"),
            SayVoice("Babble", "en_US", "en"),
            SayVoice("Missing", "en_US", "en"),
            SayVoice("Samantha", "en_US", "en"),
        ]
        results = {
            "Thomas": speech(2.2),
            "Silent": np.zeros(SAMPLE_RATE, dtype=np.float32),
            "Chirp": speech(0.2),
            "Babble": speech(9.0),
            "Missing": RuntimeError("say failed with Missing: voice not found"),
            "Samantha": speech(1.8),
        }

        working = self.probe(results, voices)

        self.assertEqual([voice.name for voice in working], ["Thomas", "Samantha"])
        self.assertIn("2 of 6 voices", self.messages[-1])

    def test_the_answer_is_kept_for_the_next_run(self) -> None:
        voices = [SayVoice("Thomas", "fr_FR", "fr")]
        self.probe({"Thomas": speech(2.2)}, voices)

        with mock.patch("multiprocessing.get_context", side_effect=AssertionError("pool")):
            again = probe_say_voices(voices, "listing", self.work, 2, self.messages.append)

        self.assertEqual(again, voices)
        self.assertEqual(list(self.work.glob("*.partial")), [])


class BuildRosterTest(unittest.TestCase):
    def test_stops_when_no_voice_of_say_works(self) -> None:
        listed: list[SayVoice] = []
        with tempfile.TemporaryDirectory() as folder:
            settings = read_settings({"BENI_WAKE_WORD_HOME": folder}, Path(folder))
            root = Path(folder)
            downloaded = Downloaded(root, {}, {}, root, root, root, root, root)
            with (
                mock.patch("beni_wake_word.roster.list_say_voices", return_value=("", listed)),
                mock.patch("beni_wake_word.roster.probe_say_voices", return_value=[]),
                self.assertRaisesRegex(RecipeError, "no voice of say works"),
            ):
                build_roster(settings, downloaded, lambda _: None)


if __name__ == "__main__":
    unittest.main()
