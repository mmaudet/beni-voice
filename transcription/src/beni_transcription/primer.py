"""The primer: a word in the session's language, heard before the question.

The model detects the spoken language by itself, and heard short French questions, such as "Qui
es-tu ?" spoken by say, as English. Heard after a French word, they stay French. The primer's words
are then taken out of the transcript.
"""

import logging
import re
import subprocess
import tempfile
import unicodedata
import wave
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np
import numpy.typing as npt

# The say voice and the words of each language's primer. English questions, short ones included,
# were heard in English without one.
PRIMER_SPEECH = {"fr": ("Thomas", "Bonjour.")}
# The silences between the primer and the question, and after the question. The figures in the
# README were measured with these. The gap must stay longer than the model's early placement of a
# word, about 0.2 s, for strip to tell the question from the primer by time.
GAP_SECONDS = 0.3
TRAILING_SILENCE_SECONDS = 0.5

logger = logging.getLogger(__name__)


class TimedToken(Protocol):
    """A token of a transcript, as parakeet-mlx aligns it: a word starts with a space."""

    @property
    def text(self) -> str: ...

    @property
    def start(self) -> float: ...


@dataclass(frozen=True)
class Primer:
    samples: npt.NDArray[np.int16]
    words: tuple[str, ...]
    sample_rate: int

    @property
    def seconds(self) -> float:
        return self.samples.size / self.sample_rate

    def precede(self, question: npt.NDArray[np.int16]) -> npt.NDArray[np.int16]:
        """The audio for the model: the primer, a silence, the question, and another silence."""
        gap = self._silence(GAP_SECONDS)
        return np.concatenate(
            [self.samples, gap, question, self._silence(TRAILING_SILENCE_SECONDS)]
        )

    def strip(self, tokens: Sequence[TimedToken]) -> str:
        """The question's transcript, from the tokens of the audio that precede gave.

        The model places a token's start up to about 0.2 s early, so the primer is found by its
        words. When the model heard other words, or none, during the primer, the tokens that start
        after it are kept.
        """
        question = list(self._question_tokens(tokens))
        while question and not _words(question[0].text):
            question.pop(0)
        return "".join(token.text for token in question).strip()

    def _question_tokens(self, tokens: Sequence[TimedToken]) -> Sequence[TimedToken]:
        if tokens and tokens[0].start < self.seconds:
            for end in range(1, len(tokens) + 1):
                heard = _words("".join(token.text for token in tokens[:end]))
                if len(heard) > len(self.words):
                    break
                if heard != list(self.words):
                    continue
                next_word = next((token for token in tokens[end:] if _words(token.text)), None)
                if next_word is None or next_word.text.startswith(" "):
                    return tokens[end:]
        return [token for token in tokens if token.start >= self.seconds]

    def _silence(self, seconds: float) -> npt.NDArray[np.int16]:
        return np.zeros(round(self.sample_rate * seconds), dtype=np.int16)


def render_primers(sample_rate: int) -> dict[str, Primer]:
    """Renders each language's primer with say. A language whose voice is missing gets none.

    Raises CalledProcessError when say fails, and RuntimeError when it renders another layout.
    """
    listed = subprocess.run(["say", "-v", "?"], capture_output=True, text=True, check=True)
    primers = {}
    with tempfile.TemporaryDirectory() as directory:
        for language, (voice, text) in PRIMER_SPEECH.items():
            # say speaks with the default voice, whatever its language, when the voice is missing.
            if not _has_voice(listed.stdout, voice, language):
                logger.warning(
                    "no %s primer: add the say voice %s in System Settings > Accessibility > "
                    "Spoken Content > System voice > Manage Voices, then restart the service",
                    language,
                    voice,
                )
                continue
            path = Path(directory) / f"{language}.wav"
            command = ["say", "-v", voice, f"--data-format=LEI16@{sample_rate}", "-o", str(path)]
            subprocess.run([*command, text], capture_output=True, check=True)
            with wave.open(str(path)) as wav:
                layout = (wav.getnchannels(), wav.getsampwidth(), wav.getframerate())
                if layout != (1, 2, sample_rate):
                    raise RuntimeError(f"say rendered the {language} primer as {layout}")
                samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16)
            primers[language] = Primer(samples, tuple(_words(text)), sample_rate)
    return primers


def _has_voice(voice_list: str, voice: str, language: str) -> bool:
    """Whether say's list of voices has this voice, for this language.

    The list follows the system's language, as "Thomas (Français (France))  fr_FR  # Bonjour…" on
    a French Mac, where say still takes "Thomas" as the voice's name.
    """
    pattern = re.compile(rf"{re.escape(voice)}(\s+\(.*\))?\s+{language}_")
    return any(pattern.match(line) for line in voice_list.splitlines())


def _words(text: str) -> list[str]:
    plain = unicodedata.normalize("NFKD", text.lower()).encode("ascii", "ignore").decode()
    return re.findall(r"[a-z0-9]+", plain)
