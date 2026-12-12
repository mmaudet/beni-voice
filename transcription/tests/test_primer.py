"""Tests of the primer: taking its words out of a transcript, and the voice it needs."""

import subprocess
import unittest
import wave
from collections.abc import Callable
from dataclasses import dataclass
from unittest import mock

import numpy as np

from beni_transcription.primer import Primer, render_primers

SAMPLE_RATE = 16_000


@dataclass(frozen=True)
class Token:
    text: str
    start: float


def make_tokens(*pairs: tuple[str, float]) -> list[Token]:
    return [Token(text, start) for text, start in pairs]


# "Bonjour." as say renders it with the voice Thomas, 0.91 s long.
FRENCH = Primer(np.zeros(round(0.91 * SAMPLE_RATE), dtype=np.int16), ("bonjour",), SAMPLE_RATE)


class PrimerTest(unittest.TestCase):
    # The tokens are those that the model gave for say's speech after the primer, or made from them.

    def test_puts_a_silence_between_the_primer_and_the_question_and_another_after_it(self) -> None:
        primer = Primer(np.ones(8, dtype=np.int16), ("bonjour",), sample_rate=10)

        audio = primer.precede(np.full(4, 2, dtype=np.int16))

        self.assertEqual(audio.tolist(), [1] * 8 + [0] * 3 + [2] * 4 + [0] * 5)

    def test_gives_nothing_for_no_tokens(self) -> None:
        self.assertEqual(FRENCH.strip([]), "")

    def test_takes_out_the_punctuation_that_starts_after_a_misheard_primer(self) -> None:
        tokens = make_tokens(
            (" B", 0.0), ("on", 0.16), ("soir", 0.4), (".", 0.95),
            (" Q", 1.04), ("ui", 1.12), (" es", 1.28), ("-", 1.44), ("tu", 1.68), (" ?", 2.0),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "Qui es-tu ?")

    def test_takes_the_primer_out_of_a_short_question(self) -> None:
        tokens = make_tokens(
            (" B", 0.0), ("on", 0.16), ("jo", 0.4), ("ur", 0.56), (".", 0.72),
            (" Q", 1.04), ("ui", 1.12), (" es", 1.28), ("-", 1.44), ("tu", 1.68), (" ", 1.92),
            ("?", 2.24),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "Qui es-tu ?")

    def test_keeps_a_question_that_starts_with_the_primer_word(self) -> None:
        tokens = make_tokens(
            (" B", 0.0), ("on", 0.16), ("jo", 0.4), ("ur", 0.56), (".", 0.8),
            (" B", 1.04), ("on", 1.2), ("jo", 1.36), ("ur", 1.44), (" b", 1.68), ("é", 1.84),
            ("ni", 2.0), (".", 2.48),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "Bonjour béni.")

    def test_keeps_the_first_word_of_a_question_when_the_primer_was_not_heard(self) -> None:
        tokens = make_tokens(
            (" B", 1.04), ("on", 1.2), ("jo", 1.36), ("ur", 1.44), (" b", 1.68), ("é", 1.84),
            ("ni", 2.0), (".", 2.48),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "Bonjour béni.")

    def test_takes_the_primer_out_when_a_comma_follows_it(self) -> None:
        tokens = make_tokens(
            (" B", 0.0), ("on", 0.16), ("jo", 0.4), ("ur", 0.56), (",", 0.72),
            (" qu", 1.04), ("i", 1.12), (" es", 1.28), ("-", 1.44), ("tu", 1.68), (" ?", 2.0),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "qui es-tu ?")

    def test_takes_out_the_punctuation_that_follows_the_primer(self) -> None:
        tokens = make_tokens(
            (" B", 0.0), ("on", 0.16), ("jo", 0.4), ("ur", 0.56), (" !", 0.72),
            (" Q", 1.04), ("ui", 1.12), (" es", 1.28), ("-", 1.44), ("tu", 1.68), (" ?", 2.0),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "Qui es-tu ?")

    def test_gives_nothing_when_only_the_primer_was_heard(self) -> None:
        tokens = make_tokens((" B", 0.0), ("on", 0.16), ("jo", 0.4), ("ur", 0.56), (".", 0.72))

        self.assertEqual(FRENCH.strip(tokens), "")

    def test_keeps_the_words_that_start_after_a_misheard_primer(self) -> None:
        tokens = make_tokens(
            (" B", 0.0), ("on", 0.16), ("soir", 0.4), (".", 0.72),
            (" Q", 1.04), ("ui", 1.12), (" es", 1.28), ("-", 1.44), ("tu", 1.68), (" ?", 2.0),
        )  # fmt: skip

        self.assertEqual(FRENCH.strip(tokens), "Qui es-tu ?")


def fake_say(voice_list: str, channels: int = 1) -> Callable[..., subprocess.CompletedProcess[str]]:
    """say with these voices, which renders half a second of silence for any text."""

    def run(command: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        if command[1:] != ["-v", "?"]:
            with wave.open(command[command.index("-o") + 1], "wb") as wav:
                wav.setnchannels(channels)
                wav.setsampwidth(2)
                wav.setframerate(SAMPLE_RATE)
                wav.writeframes(np.zeros(8000 * channels, dtype=np.int16).tobytes())
        return subprocess.CompletedProcess(command, 0, stdout=voice_list, stderr="")

    return run


# say lists the voices in the system's language.
FRENCH_VOICES = "Thomas (Français (France)) fr_FR    # Bonjour, je suis Thomas.\n"


class RenderPrimersTest(unittest.TestCase):
    def test_renders_the_french_primer_with_its_voice(self) -> None:
        with mock.patch("subprocess.run", side_effect=fake_say(FRENCH_VOICES)):
            primers = render_primers(SAMPLE_RATE)

        self.assertEqual(list(primers), ["fr"])
        self.assertEqual(primers["fr"].words, ("bonjour",))
        self.assertEqual(primers["fr"].seconds, 0.5)

    def test_renders_no_primer_whose_say_voice_is_missing(self) -> None:
        # say would speak with the default voice instead, whatever its language.
        voices = (
            "Amélie (Français (Canada)) fr_CA    # Bonjour\nSamantha            en_US    # Hello\n"
        )

        with (
            mock.patch("subprocess.run", side_effect=fake_say(voices)) as run,
            self.assertLogs("beni_transcription.primer", "WARNING"),
        ):
            primers = render_primers(SAMPLE_RATE)

        self.assertEqual(primers, {})
        self.assertEqual(run.call_count, 1)

    def test_refuses_a_primer_that_say_rendered_in_stereo(self) -> None:
        with (
            mock.patch("subprocess.run", side_effect=fake_say(FRENCH_VOICES, channels=2)),
            self.assertRaises(RuntimeError),
        ):
            render_primers(SAMPLE_RATE)


if __name__ == "__main__":
    unittest.main()
