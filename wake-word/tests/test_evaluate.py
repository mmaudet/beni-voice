"""The measurement: wake-ups counted as beni-voice will count them, on clips that are known.

The model here is a stand-in with one rule: its score is twice the loudest sample of the last 80 ms.
A loud tone is a "Hé Beni" that wakes it, and a quiet noise is a sentence that does not. The
stand-in is made with onnx, which the trainer's extras bring in because the trainer exports with it.
"""

import random
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import onnx
import soundfile as sf
from onnx import TensorProto, helper

from beni_wake_word.clips import (
    SAMPLE_RATE,
    ClipError,
    ClipRow,
    append_row,
    clip_path,
    manifest_path,
)
from beni_wake_word.evaluate import (
    FRAME,
    Measurement,
    ModelRunner,
    Tally,
    format_measurement,
    group_streams,
    join_clips,
    measure,
    read_int16,
    wake_events,
)
from beni_wake_word.plan import SETS, Job, Part, SetName
from beni_wake_word.voices import Voice

VOICE = Voice("say", "fr", "Thomas")


def write_loudness_model(path: Path) -> None:
    chunk = helper.make_tensor_value_info("chunk", TensorProto.FLOAT, [1, FRAME])
    score = helper.make_tensor_value_info("score", TensorProto.FLOAT, [1, 1])
    two = helper.make_tensor("two", TensorProto.FLOAT, [1], [2.0])
    graph = helper.make_graph(
        [
            helper.make_node("Abs", ["chunk"], ["magnitude"]),
            helper.make_node("ReduceMax", ["magnitude"], ["peak"], axes=[1], keepdims=1),
            helper.make_node("Mul", ["peak", "two"], ["score"]),
        ],
        "loudness",
        [chunk],
        [score],
        initializer=[two],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    onnx.save(model, path)


def noise(seconds: float, level: float = 0.02, seed: int = 0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return rng.uniform(-level, level, int(seconds * SAMPLE_RATE)).astype(np.float32)


def speech(seconds: float, burst_at: float | None = None) -> np.ndarray:
    """Quiet noise, with a loud tone of half a second at `burst_at` seconds when asked."""
    samples = noise(seconds)
    if burst_at is not None:
        start = int(burst_at * SAMPLE_RATE)
        time = np.arange(SAMPLE_RATE // 2) / SAMPLE_RATE
        samples[start : start + SAMPLE_RATE // 2] = 0.5 * np.sin(2 * np.pi * 300 * time)
    return samples


class World:
    """Clips and manifests of the four test sets, in a work folder."""

    def __init__(self, work: Path) -> None:
        self.work = work
        self.plan: dict[SetName, list[Job]] = {name: [] for name in SETS}

    def add(
        self,
        name: SetName,
        samples: np.ndarray,
        *,
        phrase: tuple[float, float] = (0.0, 0.0),
        text: str = "Hé Beni",
        has_beni: bool = False,
    ) -> None:
        job = Job(
            id=f"{name}_{len(self.plan[name]):05d}_00000000",
            set_name=name,
            voice=VOICE,
            parts=(Part(text),),
            gaps_ms=(),
            phrase=(0, 0),
            phrase_text=text,
            lead_ms=0,
            trail_ms=0,
            text=text,
            pacing="normal",
            variant="phrase",
            has_beni=has_beni,
        )
        row = ClipRow.of(job, len(samples) / SAMPLE_RATE, phrase[0], phrase[1])
        target = clip_path(self.work, row)
        target.parent.mkdir(parents=True, exist_ok=True)
        sf.write(target, samples, SAMPLE_RATE, subtype="PCM_16")
        append_row(manifest_path(self.work, name), row)
        self.plan[name].append(job)


class WakeEventsTest(unittest.TestCase):
    def test_counts_the_first_score_at_the_threshold_and_ignores_the_next_two_seconds(self) -> None:
        times = np.arange(1, 101) * 0.08
        scores = np.zeros(100)
        scores[[10, 11, 12, 40, 80]] = 0.9

        events = wake_events(times, scores)

        # 0.88 s, then 3.28 s (more than 2 s later), then 6.48 s
        self.assertEqual([round(e, 2) for e in events], [0.88, 3.28, 6.48])

    def test_a_score_just_under_the_threshold_wakes_nothing(self) -> None:
        self.assertEqual(wake_events(np.array([0.08]), np.array([0.499])), [])

    def test_a_score_at_the_threshold_wakes_it(self) -> None:
        self.assertEqual(wake_events(np.array([0.08]), np.array([0.5])), [0.08])


class StreamsTest(unittest.TestCase):
    def test_joins_clips_with_a_silence_before_each_and_says_where_each_is(self) -> None:
        clips = [np.ones(1600, dtype=np.int16), np.ones(3200, dtype=np.int16)]

        audio, spans = join_clips(clips, random.Random(1), (0.5, 0.5))

        self.assertEqual(spans, [(0.5, 0.6), (1.1, 1.3)])
        self.assertEqual(len(audio), int(1.3 * SAMPLE_RATE))
        self.assertEqual(int(audio[: int(0.5 * SAMPLE_RATE)].max()), 0)

    def test_joins_no_clip_into_no_audio(self) -> None:
        audio, spans = join_clips([], random.Random(1), (0.5, 0.5))

        self.assertEqual((len(audio), spans), (0, []))

    def test_cuts_the_clips_into_streams_of_about_a_quarter_of_an_hour(self) -> None:
        clips = [np.zeros(SAMPLE_RATE * 60, dtype=np.int16) for _ in range(40)]

        groups = group_streams(clips)

        self.assertEqual(sum(len(g) for g in groups), 40)
        self.assertEqual([len(g) for g in groups], [15, 15, 10])


class ReadInt16Test(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.world = World(Path(self.tmp.name))

    def test_gives_the_samples_of_a_made_clip_as_16_bit_integers(self) -> None:
        self.world.add("test_pos", np.array([0.0, 0.5, -0.5, 1.0], dtype=np.float32))
        (job,) = self.world.plan["test_pos"]
        row = ClipRow.of(job, 0.0, 0.0, 0.0)

        samples = read_int16(self.world.work, row)

        self.assertEqual(samples.dtype, np.int16)
        np.testing.assert_allclose(samples, [0, 16384, -16384, 32767], atol=2)

    def test_a_clip_at_another_rate_is_an_error_of_the_recipe(self) -> None:
        self.world.add("test_pos", np.zeros(800, dtype=np.float32))
        (job,) = self.world.plan["test_pos"]
        row = ClipRow.of(job, 0.0, 0.0, 0.0)
        sf.write(clip_path(self.world.work, row), np.zeros(800, dtype=np.float32), 8000)

        with self.assertRaisesRegex(ClipError, "is at 8000 Hz"):
            read_int16(self.world.work, row)


class ModelRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.model = Path(self.tmp.name) / "loudness.onnx"
        write_loudness_model(self.model)

    def test_scores_every_80_ms_and_names_the_model_after_its_file(self) -> None:
        runner = ModelRunner(self.model)
        audio = (speech(1.0, burst_at=0.4) * 32767).astype(np.int16)

        times, scores = runner.run(audio)

        self.assertEqual(runner.name, "loudness")
        self.assertEqual(len(scores), SAMPLE_RATE // FRAME)
        self.assertAlmostEqual(float(times[0]), 0.08)
        self.assertEqual([int(i) for i in np.flatnonzero(scores >= 0.5)], [5, 6, 7, 8, 9, 10, 11])

    def test_a_clip_is_heard_alone_with_a_second_of_silence_after_it(self) -> None:
        runner = ModelRunner(self.model)
        audio = np.zeros(SAMPLE_RATE, dtype=np.int16)

        times, _ = runner.run_clip(audio)

        self.assertAlmostEqual(float(times[-1]), 2.0, delta=FRAME / SAMPLE_RATE)


class MeasureTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name) / "work"
        self.model = Path(self.tmp.name) / "loudness.onnx"
        write_loudness_model(self.model)
        self.world = World(self.work)
        self.messages: list[str] = []

    def measure(self) -> Measurement:
        return measure(self.model, self.work, self.world.plan, self.messages.append)

    def test_counts_what_wakes_the_model_and_what_it_should_not(self) -> None:
        world = self.world
        for burst in (1.0, 1.2, 0.8):  # three "Hé Beni" that the model hears, one that it misses
            world.add("test_pos", speech(3.0, burst), phrase=(burst, burst + 0.5))
        world.add("test_pos", speech(3.0), phrase=(1.0, 1.5))
        world.add("test_conf", speech(3.0, 1.0), phrase=(1.0, 1.5), text="Hé Benoît")
        world.add("test_conf", speech(3.0), phrase=(1.0, 1.5), text="Hé Bruno")
        world.add("test_sent", speech(60.0, 20.0), phrase=(0.0, 55.0), text="x" * 400)
        world.add("test_sent", speech(60.0), phrase=(0.0, 55.0), text="x" * 400)
        world.add("test_own", speech(4.0, 1.0), phrase=(0.5, 3.5), text="x" * 100, has_beni=True)
        world.add("test_own", speech(4.0), phrase=(0.5, 3.5), text="x" * 100, has_beni=True)
        world.add("test_own", speech(4.0, 2.0), phrase=(0.5, 3.5), text="x" * 100)
        world.add("test_own", speech(4.0), phrase=(0.5, 3.5), text="x" * 100)

        result = self.measure()

        self.assertEqual(result.phrases, Tally(total=4, woken=3))
        self.assertEqual(result.near_misses, Tally(total=2, woken=1))
        self.assertEqual((result.sentences, result.false_wakeups), (2, 1))
        self.assertAlmostEqual(result.sentence_hours, 120 / 3600, delta=0.004)
        self.assertEqual(result.own_with_beni, Tally(total=2, woken=1))
        self.assertEqual(result.own_without_beni, Tally(total=2, woken=1))
        # The stand-in wakes on the first loud frame, which comes before the end of the phrase.
        self.assertAlmostEqual(result.median_delay_s, -0.42, delta=0.05)

    def test_a_wake_up_after_the_phrase_is_not_a_detection(self) -> None:
        self.world.add("test_pos", speech(5.0, 3.0), phrase=(0.5, 1.0))
        for name in ("test_conf", "test_sent", "test_own"):
            self.world.add(name, speech(3.0), phrase=(0.5, 2.5), text="x" * 100)

        result = self.measure()

        self.assertEqual(result.phrases, Tally(total=1, woken=0))
        self.assertEqual(result.median_delay_s, 0.0)

    def test_leaves_out_the_clips_that_do_not_say_their_text(self) -> None:
        self.world.add("test_pos", speech(5.0, 1.0), phrase=(1.0, 1.5))
        self.world.add("test_pos", speech(5.0, 1.0), phrase=(0.0, 4.5))  # a babble on 6 letters
        for name in ("test_conf", "test_sent", "test_own"):
            self.world.add(name, speech(3.0), phrase=(0.5, 2.5), text="x" * 100)

        result = self.measure()

        self.assertEqual(result.phrases.total, 1)

    def test_counts_only_the_clips_that_were_made(self) -> None:
        self.world.add("test_pos", speech(3.0, 1.0), phrase=(1.0, 1.5))
        extra = replace(self.world.plan["test_pos"][0], id="test_pos_never_made")
        self.world.plan["test_pos"].append(extra)

        result = self.measure()

        self.assertEqual(result.phrases.total, 1)

    def test_a_run_without_any_clip_measures_nothing_and_does_not_fail(self) -> None:
        result = self.measure()

        self.assertEqual(result.phrases, Tally(0, 0))
        self.assertEqual((result.sentences, result.sentence_hours, result.false_wakeups), (0, 0, 0))
        self.assertEqual(result.own_with_beni, Tally(0, 0))
        self.assertEqual(result.own_without_beni, Tally(0, 0))

    def test_says_what_it_found_as_it_goes(self) -> None:
        self.world.add("test_pos", speech(3.0, 1.0), phrase=(1.0, 1.5))
        for name in ("test_conf", "test_sent", "test_own"):
            self.world.add(name, speech(3.0), phrase=(0.5, 2.5), text="x" * 100)

        self.measure()

        self.assertEqual(
            self.messages,
            [
                "measure: 1 of 1 held-out clips of the phrase woke the model",
                "measure: 0 false wake-ups in 0.00 h of sentences",
            ],
        )


class TallyTest(unittest.TestCase):
    def test_the_share_is_the_woken_clips_of_the_total(self) -> None:
        self.assertEqual(Tally(total=200, woken=150).share, 0.75)

    def test_no_clip_is_not_a_division_by_zero(self) -> None:
        self.assertEqual(Tally(total=0, woken=0).share, 0.0)


class FormatMeasurementTest(unittest.TestCase):
    def measurement(self, **changes: Any) -> Measurement:
        base = Measurement(
            phrases=Tally(total=200, woken=186),
            median_delay_s=0.31,
            near_misses=Tally(total=190, woken=4),
            sentences=1760,
            sentence_hours=3.4,
            false_wakeups=3,
            own_with_beni=Tally(total=150, woken=12),
            own_without_beni=Tally(total=200, woken=0),
            seconds=100.0,
        )
        return replace(base, **changes)

    def test_false_wake_ups_are_counted_by_the_hour(self) -> None:
        self.assertAlmostEqual(self.measurement().false_wakeups_per_hour, 3 / 3.4)

    def test_says_the_numbers_that_matter_in_plain_words(self) -> None:
        text = "\n".join(format_measurement(self.measurement()))

        self.assertIn("at the threshold 0.5:", text)
        self.assertIn('"Hé Beni" wakes it on 186 of 200 clips (93 %)', text)
        self.assertIn("3 in 3.40 h of sentences (1760 clips), 0.88 per hour", text)
        self.assertIn("4 of 190 wake it", text)
        self.assertIn("12 of 150 that say Beni wake it, 0 of 200 that do not", text)
        self.assertIn("synthetic voices only", text)

    def test_leaves_out_the_comparison_with_anything_else(self) -> None:
        text = "\n".join(format_measurement(self.measurement()))

        self.assertNotIn("#90", text)
        self.assertNotIn("prototype", text)

    def test_a_wake_up_before_the_end_of_the_phrase_is_said_so(self) -> None:
        early = self.measurement(median_delay_s=-0.42)

        self.assertIn("0.42 s before the end of the phrase", "\n".join(format_measurement(early)))
        self.assertIn("0.31 s after the end", "\n".join(format_measurement(self.measurement())))

    def test_says_nothing_of_the_delay_when_nothing_woke_it(self) -> None:
        silent = self.measurement(phrases=Tally(total=200, woken=0), median_delay_s=0.0)

        text = "\n".join(format_measurement(silent))

        self.assertIn("wakes it on 0 of 200 clips (0 %)", text)
        self.assertNotIn("median wake-up", text)

    def test_no_clip_is_not_a_division_by_zero(self) -> None:
        empty = self.measurement(phrases=Tally(0, 0), sentences=0, sentence_hours=0.0)

        self.assertEqual(empty.false_wakeups_per_hour, 0.0)
        self.assertIn("no clip", "\n".join(format_measurement(empty)))


if __name__ == "__main__":
    unittest.main()
