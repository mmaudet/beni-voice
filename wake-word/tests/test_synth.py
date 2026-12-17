"""Synthesis: the clips are made of the parts, the gaps and the margins that the plan asks for."""

import subprocess
import tempfile
import unittest
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np
import soundfile as sf

from beni_wake_word.clips import SAMPLE_RATE, ClipRow, append_row, clip_path, read_manifest
from beni_wake_word.plan import Job, Part
from beni_wake_word.synth import (
    ClipFailed,
    ClipMade,
    Renderer,
    _make_clip,
    is_silent,
    join,
    say_rate,
    speech_bounds,
    synthesize_say,
    write_clips,
)
from beni_wake_word.voices import Voice

SAY = Voice("say", "fr", "Thomas (Français (France))")
PIPER = Voice("piper", "fr", "fr_FR-mls-medium", 3)


def tone(seconds: float, level: float = 0.2) -> np.ndarray:
    time = np.arange(int(seconds * SAMPLE_RATE)) / SAMPLE_RATE
    return (level * np.sin(2 * np.pi * 220 * time)).astype(np.float32)


def silence(seconds: float) -> np.ndarray:
    return np.zeros(int(seconds * SAMPLE_RATE), dtype=np.float32)


PAUSE_JOB = Job(
    id="test_pos_00000_aaaa1111",
    set_name="test_pos",
    voice=SAY,
    parts=(Part("Hé"), Part("Beni")),
    gaps_ms=(400,),
    phrase=(0, 1),
    phrase_text="Hé Beni",
    lead_ms=800,
    trail_ms=1500,
    text="Hé / Beni",
    pacing="pause",
)


def job(**changes: Any) -> Job:
    return replace(PAUSE_JOB, **changes)


class SpeechBoundsTest(unittest.TestCase):
    def test_finds_where_the_speech_starts_and_ends(self) -> None:
        samples = np.concatenate([silence(0.5), tone(1.0), silence(0.7)])

        first, last = speech_bounds(samples)

        self.assertAlmostEqual(first / SAMPLE_RATE, 0.5, delta=0.02)
        self.assertAlmostEqual(last / SAMPLE_RATE, 1.5, delta=0.02)

    def test_ignores_a_noise_floor_far_below_the_speech(self) -> None:
        noise = (np.random.default_rng(1).normal(0, 0.0005, SAMPLE_RATE)).astype(np.float32)
        samples = np.concatenate([noise, tone(1.0), noise])

        first, last = speech_bounds(samples)

        self.assertAlmostEqual(first / SAMPLE_RATE, 1.0, delta=0.02)
        self.assertAlmostEqual(last / SAMPLE_RATE, 2.0, delta=0.02)

    def test_silence_is_all_of_it_and_a_short_clip_does_not_fail(self) -> None:
        self.assertEqual(speech_bounds(silence(1.0)), (0, SAMPLE_RATE))
        self.assertEqual(speech_bounds(np.zeros(10, dtype=np.float32)), (0, 10))

    def test_what_has_no_peak_or_no_sample_is_silent(self) -> None:
        self.assertTrue(is_silent(silence(1.0)))
        self.assertTrue(is_silent(np.zeros(0, dtype=np.float32)))
        self.assertFalse(is_silent(tone(0.1)))


class JoinTest(unittest.TestCase):
    def test_puts_the_lead_the_pieces_with_their_gaps_and_the_trail_in_a_row(self) -> None:
        pieces = [tone(0.5), tone(0.25)]

        clip, starts, ends = join(pieces, lead_ms=800, gaps_ms=[400], trail_ms=1000)

        self.assertEqual(len(clip), int(SAMPLE_RATE * (0.8 + 0.5 + 0.4 + 0.25 + 1.0)))
        self.assertEqual(starts, [int(0.8 * SAMPLE_RATE), int(1.7 * SAMPLE_RATE)])
        self.assertEqual(ends, [int(1.3 * SAMPLE_RATE), int(1.95 * SAMPLE_RATE)])
        self.assertEqual(float(np.abs(clip[: starts[0]]).max()), 0.0)

    def test_a_piece_without_a_gap_after_it_is_followed_by_the_trail(self) -> None:
        clip, starts, ends = join([tone(0.5)], lead_ms=0, gaps_ms=[], trail_ms=500)

        self.assertEqual((starts, ends), ([0], [SAMPLE_RATE // 2]))
        self.assertEqual(len(clip), SAMPLE_RATE)


class RenderTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.renderer = Renderer({}, self.root, self.root / "tmp")

    def render(self, planned: Job, speech: list[np.ndarray]) -> tuple[ClipRow, np.ndarray]:
        with mock.patch.object(Renderer, "synthesize", side_effect=speech):
            made = self.renderer.render(planned)
        samples, rate = sf.read(clip_path(self.root, made), dtype="float32")
        self.assertEqual(rate, SAMPLE_RATE)
        return made, samples

    def test_joins_the_parts_with_the_lead_the_gaps_and_the_trail(self) -> None:
        speech = [
            np.concatenate([silence(0.3), tone(0.4), silence(0.3)]),
            np.concatenate([silence(0.2), tone(0.5), silence(0.2)]),
        ]

        made, samples = self.render(job(), speech)

        # lead 0.8 s, "Hé" with a margin of 30 ms each side, 0.4 s gap, "Beni", trail 1.5 s
        self.assertAlmostEqual(
            len(samples) / SAMPLE_RATE, 0.8 + 0.46 + 0.4 + 0.56 + 1.5, delta=0.03
        )
        self.assertAlmostEqual(made.phrase_start_s, 0.8, delta=0.001)
        self.assertAlmostEqual(made.phrase_end_s, 0.8 + 0.46 + 0.4 + 0.56, delta=0.03)
        self.assertAlmostEqual(float(np.abs(samples).max()), 0.5, delta=0.001)

    def test_the_phrase_may_be_the_first_part_only(self) -> None:
        speech = [
            np.concatenate([silence(0.2), tone(0.5), silence(0.2)]),
            np.concatenate([silence(0.2), tone(1.0), silence(0.2)]),
        ]
        planned = job(
            gaps_ms=(150,), phrase=(0, 0), parts=(Part("Hé Beni"), Part("Quelle heure ?"))
        )

        made, _ = self.render(planned, speech)

        self.assertAlmostEqual(made.phrase_end_s - made.phrase_start_s, 0.56, delta=0.03)

    def test_describes_the_clip_in_a_row_of_the_manifest(self) -> None:
        made, _ = self.render(job(), [tone(0.4), tone(0.5)])

        self.assertEqual(made.id, "test_pos_00000_aaaa1111")
        self.assertEqual(made.file, "test_pos/test_pos_00000_aaaa1111.wav")
        self.assertEqual(made.voice_id, "say:Thomas (Français (France))")
        self.assertEqual(made.phrase_text, "Hé Beni")

    def test_a_voice_that_makes_silence_is_a_failure_and_leaves_no_clip(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "silence"):
            self.render(job(), [silence(1.0), tone(0.5)])

        self.assertEqual(list((self.root / "clips").rglob("*.wav")), [])


class SayTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def fake_say(
        self, calls: list[tuple[list[str], bytes]]
    ) -> Callable[..., subprocess.CompletedProcess[bytes]]:
        def run(
            command: list[str], input: bytes, **_: object
        ) -> subprocess.CompletedProcess[bytes]:
            calls.append((command, input))
            sf.write(command[command.index("-o") + 1], tone(0.5), SAMPLE_RATE, format="WAV")
            return subprocess.CompletedProcess(command, 0)

        return run

    def test_asks_say_for_16_khz_speech_from_the_whole_name_of_the_voice(self) -> None:
        calls: list[tuple[list[str], bytes]] = []

        with mock.patch("subprocess.run", self.fake_say(calls)):
            samples = synthesize_say(SAY.name, Part("Hé Beni", pace=0.8), self.root, 5)

        command, text = calls[0]
        self.assertEqual(command[:5], ["say", "-v", "Thomas (Français (France))", "-r", "140"])
        self.assertIn("--data-format=LEI16@16000", command)
        self.assertEqual(text, "Hé Beni".encode())
        self.assertEqual(len(samples), SAMPLE_RATE // 2)

    def test_leaves_the_rate_alone_at_the_pace_of_the_voice(self) -> None:
        calls: list[tuple[list[str], bytes]] = []

        with mock.patch("subprocess.run", self.fake_say(calls)):
            synthesize_say(SAY.name, Part("Hé Beni"), self.root, 5)

        self.assertNotIn("-r", calls[0][0])

    def test_a_pace_is_a_multiple_of_the_default_rate_of_say(self) -> None:
        self.assertIsNone(say_rate(1.0))
        self.assertEqual(say_rate(0.7), 122)
        self.assertEqual(say_rate(1.4), 245)

    def test_says_which_voice_failed_and_why(self) -> None:
        failure = subprocess.CalledProcessError(1, ["say"], stderr=b"voice not found")

        with (
            mock.patch("subprocess.run", side_effect=failure),
            self.assertRaisesRegex(RuntimeError, "Thomas.*voice not found"),
        ):
            synthesize_say(SAY.name, Part("Hé Beni"), self.root, 5)

    def test_gives_up_on_a_say_that_does_not_finish(self) -> None:
        hang = subprocess.TimeoutExpired(["say"], 5)

        with (
            mock.patch("subprocess.run", side_effect=hang),
            self.assertRaisesRegex(RuntimeError, "did not finish"),
        ):
            synthesize_say(SAY.name, Part("Hé Beni"), self.root, 5)


@dataclass
class FakeChunk:
    audio_int16_bytes: bytes
    sample_rate: int


class FakePiperVoice:
    """Answers like a Piper voice, and keeps what it was asked."""

    def __init__(self, chunks: list[FakeChunk]) -> None:
        self.chunks = chunks
        self.asked: list[tuple[str, Any]] = []

    def synthesize(self, text: str, syn_config: Any) -> Iterator[FakeChunk]:
        self.asked.append((text, syn_config))
        return iter(self.chunks)


def chunk(seconds: float, rate: int) -> FakeChunk:
    time = np.arange(int(seconds * rate)) / rate
    samples = (0.2 * np.sin(2 * np.pi * 220 * time) * 32767).astype(np.int16)
    return FakeChunk(samples.tobytes(), rate)


class SynthesizeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.renderer = Renderer({}, self.root, self.root / "tmp")

    def synthesize_piper(self, part: Part, chunks: list[FakeChunk]) -> tuple[np.ndarray, Any]:
        piper = FakePiperVoice(chunks)
        with mock.patch.object(Renderer, "_piper_voice", return_value=piper):
            samples = self.renderer.synthesize(PIPER, part)
        text, config = piper.asked[0]
        self.assertEqual(text, part.text)
        return samples, config

    def test_a_say_voice_goes_to_say(self) -> None:
        with mock.patch("beni_wake_word.synth.synthesize_say", return_value=tone(0.5)) as say:
            self.renderer.synthesize(SAY, Part("Hé Beni", pace=1.4))

        say.assert_called_once()
        self.assertEqual(say.call_args.args[0], SAY.name)
        self.assertEqual(say.call_args.args[1], Part("Hé Beni", pace=1.4))

    def test_a_piper_voice_is_slowed_by_a_longer_length_and_made_to_vary_by_its_noise(self) -> None:
        part = Part("Hé Beni", pace=0.5, variation=1.0)

        samples, config = self.synthesize_piper(part, [chunk(0.5, 22050)])

        self.assertEqual(config.speaker_id, 3)
        self.assertAlmostEqual(config.length_scale, 2.0)
        self.assertAlmostEqual(config.noise_scale, 0.9)
        self.assertAlmostEqual(config.noise_w_scale, 1.0)
        self.assertEqual(len(samples), SAMPLE_RATE // 2)

    def test_a_steady_piper_voice_has_the_least_noise(self) -> None:
        _, config = self.synthesize_piper(Part("Hé", pace=2.0, variation=0.0), [chunk(0.5, 22050)])

        self.assertAlmostEqual(config.length_scale, 0.5)
        self.assertAlmostEqual(config.noise_scale, 0.5)
        self.assertAlmostEqual(config.noise_w_scale, 0.5)

    def test_the_chunks_of_a_piper_voice_come_out_as_one_piece_at_16_khz(self) -> None:
        samples, _ = self.synthesize_piper(Part("Hé"), [chunk(0.25, 22050), chunk(0.25, 22050)])

        self.assertAlmostEqual(len(samples), SAMPLE_RATE // 2, delta=2)

    def test_a_piper_voice_that_makes_no_audio_is_a_failure(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "no audio for piper:fr_FR-mls-medium:3"):
            self.synthesize_piper(Part("Hé"), [])


class FakePool:
    """A pool that works in this process, so that a test can see what the workers did."""

    def __init__(self, initializer: Callable[..., None], initargs: tuple[Any, ...]) -> None:
        initializer(*initargs)

    def __enter__(self) -> "FakePool":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def imap_unordered(
        self, function: Callable[[Job], Any], jobs: list[Job], _chunk: int
    ) -> Iterator[Any]:
        return map(function, jobs)


class FakeContext:
    def Pool(
        self, _processes: int, initializer: Callable[..., None], initargs: tuple[Any, ...]
    ) -> FakePool:
        return FakePool(initializer, initargs)


class WriteClipsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.messages: list[str] = []

    def write(self, jobs: list[Job]) -> Any:
        with mock.patch("multiprocessing.get_context", return_value=FakeContext()):
            return write_clips(jobs, self.work, {}, 2, self.messages.append)

    def test_writes_each_clip_and_its_row_and_counts_a_clip_that_failed(self) -> None:
        good = job()
        bad = job(id="test_pos_00001_bbbb2222", voice=Voice("say", "fr", "Broken"))

        def say(voice: Voice, part: Part) -> np.ndarray:
            if voice.name == "Broken":
                raise RuntimeError("say failed with Broken: voice not found")
            return tone(0.4)

        with mock.patch.object(Renderer, "synthesize", side_effect=say):
            stats = self.write([good, bad])

        self.assertEqual((stats.made, stats.failed, stats.skipped), (1, 1, 0))
        self.assertEqual(list(read_manifest(self.work / "manifest" / "test_pos.jsonl")), [good.id])
        self.assertTrue(
            any("bbbb2222 failed: RuntimeError" in message for message in self.messages)
        )

    def test_a_clip_that_is_in_the_manifest_is_not_made_again(self) -> None:
        planned = job()
        with mock.patch.object(Renderer, "synthesize", side_effect=[tone(0.4), tone(0.5)]):
            append_row(
                self.work / "manifest" / "test_pos.jsonl",
                Renderer({}, self.work, self.work / "tmp").render(planned),
            )

        with mock.patch("multiprocessing.get_context", side_effect=AssertionError("pool")):
            stats = write_clips([planned], self.work, {}, 2, self.messages.append)

        self.assertEqual((stats.made, stats.skipped, stats.failed), (0, 1, 0))

    def test_the_clips_of_say_are_written_before_those_of_piper(self) -> None:
        piper = job(id="test_pos_00001_bbbb2222", voice=PIPER)
        engines: list[str] = []

        def synthesize(voice: Voice, part: Part) -> np.ndarray:
            engines.append(voice.engine)
            return tone(0.4)

        with mock.patch.object(Renderer, "synthesize", side_effect=synthesize):
            stats = self.write([piper, job()])

        self.assertEqual(stats.made, 2)
        self.assertEqual(engines, ["say", "say", "piper", "piper"])

    def test_a_worker_that_did_not_start_fails_its_clip_and_does_not_stop(self) -> None:
        with mock.patch("beni_wake_word.synth._renderer", None):
            result = _make_clip(job())

        self.assertEqual(result, ClipFailed(job().id, "the worker did not start"))
        self.assertNotIsInstance(result, ClipMade)


if __name__ == "__main__":
    unittest.main()
