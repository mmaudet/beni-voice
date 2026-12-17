"""The measurement: how the model hears held-out voices that it never trained on.

It counts the share of "Hé Beni" that wakes the model, and the false wake-ups per hour on sentences
that nobody said to it. Everything is synthetic and held out: voices and speakers, near misses,
sentences and Beni's own answers are never in the training sets. It says nothing of real voices,
rooms or microphones.

The model is run as it will run in beni-voice: one stateful ONNX file, 80 ms of audio at a step,
with the state reset between independent clips and never inside a long stream. A wake-up is the
first score at the threshold, and the next one counts after 2 s.
"""

from __future__ import annotations

import random
import statistics
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from livekit.wakeword import WakeWordModel
from onnxruntime import SessionOptions

from beni_wake_word.clips import (
    SAMPLE_RATE,
    TEST_PHRASE_BOUNDS,
    TEST_SENTENCE_BOUNDS,
    Bounds,
    ClipRow,
    keep_plausible,
    made_rows,
    read_clip,
)
from beni_wake_word.downloads import Log
from beni_wake_word.plan import Job, SetName

THRESHOLD = 0.5
FRAME = 1280  # 80 ms, the model's step
DEBOUNCE_SECONDS = 2.0
# A wake-up counts for a clip when it comes between the start of the phrase and a second after it.
WINDOW_AFTER_SECONDS = 1.0
# A wake-up in a stream belongs to the answer that it comes within, with a little slack before it.
WINDOW_BEFORE_ANSWER_SECONDS = 0.2
TAIL_SECONDS = 1.0
STREAM_SECONDS = 900.0
STREAM_GAPS = (0.3, 1.2)
OWN_GAPS = (0.8, 1.6)
SEED = 21
# ONNX Runtime threads for the model. The recipe keeps its load on the Mac low.
THREADS = 1


@dataclass(frozen=True)
class Tally:
    """How many clips there were, and how many of them woke the model."""

    total: int
    woken: int

    @property
    def share(self) -> float:
        return self.woken / self.total if self.total else 0.0


@dataclass(frozen=True)
class Measurement:
    phrases: Tally
    median_delay_s: float
    near_misses: Tally
    sentences: int
    sentence_hours: float
    false_wakeups: int
    own_with_beni: Tally
    own_without_beni: Tally
    seconds: float

    @property
    def false_wakeups_per_hour(self) -> float:
        return self.false_wakeups / self.sentence_hours if self.sentence_hours else 0.0


def wake_events(times: np.ndarray, scores: np.ndarray) -> list[float]:
    """The times of the wake-ups: a score at the threshold, then none counted for a debounce."""
    events: list[float] = []
    last = -np.inf
    for index in np.flatnonzero(scores >= THRESHOLD):
        if times[index] - last >= DEBOUNCE_SECONDS:
            events.append(float(times[index]))
            last = float(times[index])
    return events


def join_clips(
    clips: Sequence[np.ndarray], rng: random.Random, gaps: tuple[float, float]
) -> tuple[np.ndarray, list[tuple[float, float]]]:
    """The clips one after another, each after a silence of a random length in `gaps` seconds.

    Returns the audio and the span of each clip in it, in seconds.
    """
    parts: list[np.ndarray] = []
    spans: list[tuple[float, float]] = []
    position = 0
    for clip in clips:
        gap = np.zeros(int(rng.uniform(*gaps) * SAMPLE_RATE), dtype=np.int16)
        parts += [gap, clip]
        position += len(gap)
        spans.append((position / SAMPLE_RATE, (position + len(clip)) / SAMPLE_RATE))
        position += len(clip)
    if not parts:
        return np.zeros(0, dtype=np.int16), spans
    return np.concatenate(parts), spans


def group_streams(clips: Sequence[np.ndarray]) -> list[list[int]]:
    """Indexes of the clips, in groups that make streams of about a quarter of an hour each."""
    groups: list[list[int]] = []
    current: list[int] = []
    length = 0.0
    for index, clip in enumerate(clips):
        current.append(index)
        length += len(clip) / SAMPLE_RATE + STREAM_GAPS[1]
        if length >= STREAM_SECONDS:
            groups.append(current)
            current, length = [], 0.0
    if current:
        groups.append(current)
    return groups


def read_int16(work_dir: Path, row: ClipRow) -> np.ndarray:
    """The samples of a made clip as the model takes them: 16-bit integers."""
    audio: np.ndarray = np.clip(read_clip(work_dir, row) * 32767, -32768, 32767).astype(np.int16)
    return audio


class ModelRunner:
    """The model, run in 80 ms steps as beni-voice will run it."""

    def __init__(self, path: Path) -> None:
        options = SessionOptions()
        options.intra_op_num_threads = THREADS
        options.inter_op_num_threads = THREADS
        self.model = WakeWordModel(models=[path], sess_options=options)
        self.name = self.model.model_names[0]

    def reset(self) -> None:
        self.model.reset()

    def run(self, audio: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """The time at the end of each step and its score, without resetting the model's state."""
        steps = len(audio) // FRAME
        scores = np.empty(steps, dtype=np.float32)
        for step in range(steps):
            frame = audio[step * FRAME : (step + 1) * FRAME]
            scores[step] = self.model.predict(frame)[self.name]
        times = np.arange(1, steps + 1) * FRAME / SAMPLE_RATE
        return times.astype(np.float32), scores

    def run_clip(self, audio: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """A clip heard alone, from the state of silence, with a second of silence after it."""
        self.reset()
        tail = np.zeros(int(TAIL_SECONDS * SAMPLE_RATE), dtype=np.int16)
        return self.run(np.concatenate([audio, tail]))


def _held_out(
    work_dir: Path, plan: dict[SetName, list[Job]], set_name: SetName, bounds: Bounds
) -> list[ClipRow]:
    """The clips of a held-out set that were made, and say their text."""
    return keep_plausible(made_rows(work_dir, set_name, plan[set_name]), bounds)


def _wakeups_alone(runner: ModelRunner, work_dir: Path, row: ClipRow) -> list[float]:
    times, scores = runner.run_clip(read_int16(work_dir, row))
    return wake_events(times, scores)


def _measure_phrases(
    runner: ModelRunner, work_dir: Path, rows: list[ClipRow]
) -> tuple[Tally, list[float]]:
    """The clips of the phrase that wake the model, and how long after the phrase it wakes."""
    woken = 0
    delays: list[float] = []
    for row in rows:
        inside = [
            event
            for event in _wakeups_alone(runner, work_dir, row)
            if row.phrase_start_s <= event <= row.phrase_end_s + WINDOW_AFTER_SECONDS
        ]
        if inside:
            woken += 1
            delays.append(inside[0] - row.phrase_end_s)
    return Tally(len(rows), woken), delays


def _measure_near_misses(runner: ModelRunner, work_dir: Path, rows: list[ClipRow]) -> Tally:
    woken = sum(bool(_wakeups_alone(runner, work_dir, row)) for row in rows)
    return Tally(len(rows), woken)


def _measure_streams(
    runner: ModelRunner, clips: list[np.ndarray], rng: random.Random
) -> tuple[int, float]:
    """False wake-ups in streams made of clips of sentences, and the hours of audio they make."""
    events = 0
    samples = 0
    for group in group_streams(clips):
        stream, _ = join_clips([clips[i] for i in group], rng, STREAM_GAPS)
        runner.reset()
        times, scores = runner.run(stream)
        events += len(wake_events(times, scores))
        samples += len(stream)
    return events, samples / SAMPLE_RATE / 3600


def _measure_own_answers(
    runner: ModelRunner, work_dir: Path, rows: list[ClipRow], rng: random.Random
) -> tuple[Tally, Tally]:
    """Beni's own answers, said one after another: which of them wake the model.

    Returns the tally of the answers that say Beni, then of those that do not.
    """
    shuffled = list(rows)
    rng.shuffle(shuffled)
    woken_ids: set[str] = set()
    if shuffled:
        stream, spans = join_clips([read_int16(work_dir, row) for row in shuffled], rng, OWN_GAPS)
        runner.reset()
        times, scores = runner.run(stream)
        for event in wake_events(times, scores):
            for (start, end), row in zip(spans, shuffled, strict=True):
                if start - WINDOW_BEFORE_ANSWER_SECONDS <= event <= end + WINDOW_AFTER_SECONDS:
                    woken_ids.add(row.id)
                    break
    with_beni = [row for row in shuffled if row.has_beni]
    without_beni = [row for row in shuffled if not row.has_beni]
    return (
        Tally(len(with_beni), sum(row.id in woken_ids for row in with_beni)),
        Tally(len(without_beni), sum(row.id in woken_ids for row in without_beni)),
    )


def measure(model: Path, work_dir: Path, plan: dict[SetName, list[Job]], log: Log) -> Measurement:
    """Run the model on the held-out clips of the plan."""
    started = time.monotonic()
    rng = random.Random(SEED)
    runner = ModelRunner(model)
    phrase_rows = _held_out(work_dir, plan, "test_pos", TEST_PHRASE_BOUNDS)
    phrases, delays = _measure_phrases(runner, work_dir, phrase_rows)
    log(f"measure: {phrases.woken} of {phrases.total} held-out clips of the phrase woke the model")
    near_rows = _held_out(work_dir, plan, "test_conf", TEST_PHRASE_BOUNDS)
    near_misses = _measure_near_misses(runner, work_dir, near_rows)
    sentences = _held_out(work_dir, plan, "test_sent", TEST_SENTENCE_BOUNDS)
    rng.shuffle(sentences)
    clips = [read_int16(work_dir, row) for row in sentences]
    false_wakeups, hours = _measure_streams(runner, clips, rng)
    log(f"measure: {false_wakeups} false wake-ups in {hours:.2f} h of sentences")
    own_rows = _held_out(work_dir, plan, "test_own", TEST_SENTENCE_BOUNDS)
    own_with_beni, own_without_beni = _measure_own_answers(runner, work_dir, own_rows, rng)
    return Measurement(
        phrases=phrases,
        median_delay_s=statistics.median(delays) if delays else 0.0,
        near_misses=near_misses,
        sentences=len(sentences),
        sentence_hours=hours,
        false_wakeups=false_wakeups,
        own_with_beni=own_with_beni,
        own_without_beni=own_without_beni,
        seconds=time.monotonic() - started,
    )


def format_measurement(m: Measurement) -> list[str]:
    """The lines that the command ends with."""
    share = f"{100 * m.phrases.share:.0f} %" if m.phrases.total else "no clip"
    side = "after" if m.median_delay_s >= 0 else "before"
    delay = (
        f"; the median wake-up comes {abs(m.median_delay_s):.2f} s {side} the end of the phrase"
        if m.phrases.woken
        else ""
    )
    return [
        f"Measured on clips of voices that training never heard, at the threshold {THRESHOLD:g}:",
        f'  "Hé Beni" wakes it on {m.phrases.woken} of {m.phrases.total} clips ({share}){delay}',
        f"  False wake-ups: {m.false_wakeups} in {m.sentence_hours:.2f} h of sentences "
        f"({m.sentences} clips), {m.false_wakeups_per_hour:.2f} per hour",
        f"  Near misses (names that sound close): {m.near_misses.woken} of {m.near_misses.total} "
        "wake it",
        f"  Beni's own answers: {m.own_with_beni.woken} of {m.own_with_beni.total} that say Beni "
        f"wake it, {m.own_without_beni.woken} of {m.own_without_beni.total} that do not",
        "These are synthetic voices only: they say nothing of real voices and rooms.",
    ]
