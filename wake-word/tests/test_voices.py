"""The voices: which `say` voices the recipe finds, and which of them only test."""

import subprocess
import unittest
from unittest import mock

from beni_wake_word.voices import (
    SayError,
    Voice,
    list_say_voices,
    parse_say_voices,
    split_say_voices,
)

LISTING = """\
Albert              en_US    # Hello! My name is Albert.
Amélie (Français (Canada)) fr_CA    # Bonjour! Je m'appelle Amélie.
Amélie (Français (Canada)) fr_CA    # Bonjour! Je m'appelle Amélie.
Anna (Allemand (Allemagne)) de_DE    # Hallo! Ich heiße Anna.
Bad News            en_US    # Hello! My name is Bad News.
Eddy (Anglais (R.-U.)) en_GB    # Hello! My name is Eddy.
Eddy (Français (France)) fr_FR    # Bonjour, je m'appelle Eddy.
Jacques             fr_FR    # Bonjour, je m'appelle Jacques.
Reed (Français (Canada)) fr_CA    # Bonjour! Je m'appelle Reed.
Reed (Anglais (É.-U.)) en_US    # Hello! My name is Reed.
Samantha (Anglais (É.-U.)) en_US    # Hello! My name is Samantha.
Rocko (Anglais (R.-U.)) en_GB    # Hello! My name is Rocko.
Zarvox              en_US    # Hello! My name is Zarvox.
"""


class ParseSayVoicesTest(unittest.TestCase):
    def test_finds_the_french_and_english_voices_with_their_whole_names(self) -> None:
        names = [voice.name for voice in parse_say_voices(LISTING)]

        self.assertEqual(
            names,
            [
                "Albert",
                "Amélie (Français (Canada))",
                "Eddy (Anglais (R.-U.))",
                "Eddy (Français (France))",
                "Jacques",
                "Reed (Français (Canada))",
                "Reed (Anglais (É.-U.))",
                "Samantha (Anglais (É.-U.))",
                "Rocko (Anglais (R.-U.))",
            ],
        )

    def test_a_voice_is_named_without_its_language_for_the_split(self) -> None:
        voices = {voice.name: voice for voice in parse_say_voices(LISTING)}

        eddy = voices["Eddy (Français (France))"]
        self.assertEqual((eddy.base_name, eddy.lang), ("Eddy", "fr"))
        self.assertEqual(voices["Jacques"].base_name, "Jacques")

    def test_leaves_out_the_voices_that_make_noises_and_the_other_languages(self) -> None:
        names = {voice.name for voice in parse_say_voices(LISTING)}

        self.assertFalse({"Bad News", "Zarvox", "Anna (Allemand (Allemagne))"} & names)


class ListSayVoicesTest(unittest.TestCase):
    def test_gives_the_listing_and_the_voices_of_the_recipe_that_it_holds(self) -> None:
        done = subprocess.CompletedProcess(["say", "-v", "?"], 0, stdout=LISTING)

        with mock.patch("beni_wake_word.voices.subprocess.run", return_value=done):
            listing, voices = list_say_voices()

        self.assertEqual(listing, LISTING)
        self.assertEqual(len(voices), 9)

    def test_says_that_the_recipe_needs_macos_when_say_is_missing(self) -> None:
        with (
            mock.patch("beni_wake_word.voices.subprocess.run", side_effect=FileNotFoundError),
            self.assertRaisesRegex(SayError, "needs macOS"),
        ):
            list_say_voices()

    def test_says_that_say_failed_when_it_does_not_list(self) -> None:
        failure = subprocess.CalledProcessError(1, ["say", "-v", "?"])

        with (
            mock.patch("beni_wake_word.voices.subprocess.run", side_effect=failure),
            self.assertRaisesRegex(SayError, "failed"),
        ):
            list_say_voices()


class SplitSayVoicesTest(unittest.TestCase):
    def test_test_voices_are_held_out_of_the_training_of_every_language(self) -> None:
        train, test = split_say_voices(parse_say_voices(LISTING))

        self.assertEqual(
            sorted(v.name for v in test["fr"]), ["Eddy (Français (France))", "Jacques"]
        )
        self.assertEqual(
            sorted(v.name for v in test["en"]),
            ["Reed (Anglais (É.-U.))", "Samantha (Anglais (É.-U.))"],
        )
        # Eddy and Reed keep their timbre in another language: no training voice is theirs.
        self.assertEqual(
            sorted(v.name for v in train["fr"]) + sorted(v.name for v in train["en"]),
            ["Amélie (Français (Canada))", "Albert", "Rocko (Anglais (R.-U.))"],
        )

    def test_a_voice_is_never_both_a_training_and_a_test_voice(self) -> None:
        train, test = split_say_voices(parse_say_voices(LISTING))
        trained = {v.voice_id for group in train.values() for v in group}
        tested = {v.voice_id for group in test.values() for v in group}

        self.assertFalse(trained & tested)


class VoiceTest(unittest.TestCase):
    def test_a_voice_is_named_by_its_engine_its_name_and_its_speaker(self) -> None:
        self.assertEqual(Voice("say", "fr", "Jacques").voice_id, "say:Jacques")
        self.assertEqual(
            Voice("piper", "fr", "fr_FR-mls-medium", 3).voice_id, "piper:fr_FR-mls-medium:3"
        )


if __name__ == "__main__":
    unittest.main()
