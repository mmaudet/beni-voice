"""Warm periods, driven by a fake clock and a fake silent inference."""

import unittest

from beni_transcription.warm_period import (
    SILENCE_SECONDS,
    SILENT_INFERENCE_INTERVAL_SECONDS,
    WARM_PERIOD_SECONDS,
    SilentInference,
    WarmPeriod,
)

# How often the test polls the warm period, as the server does between requests. A power of two,
# so that the fake clock adds up without rounding errors.
POLL_STEP_SECONDS = 0.125
# How long a fake silent inference takes, when a test gives it time. A power of two as well.
INFERENCE_SECONDS = 0.0625
# The wall clock reads the fake clock plus this, so that a time taken from the wrong one is far off.
WALL_CLOCK_OFFSET = 1_700_000_000.0


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class WarmPeriodTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.silences: list[float] = []
        # What the wall clock read as each silent inference began.
        self.wall_clock_starts: list[float] = []
        self.inference_seconds = 0.0
        self.attempts = 0
        self.failure: Exception | None = None
        self.warm_period = WarmPeriod(
            self._infer_silence, clock=self.clock, wall_clock=self._read_wall_clock
        )

    def test_runs_no_silent_inference_outside_a_warm_period(self) -> None:
        self.assertEqual(self._poll_for(5), 0)

    def test_runs_a_short_silent_inference_every_half_second_while_open(self) -> None:
        self.warm_period.open()

        self.assertEqual(self._poll_for(5), 5 / SILENT_INFERENCE_INTERVAL_SECONDS)
        self.assertEqual(set(self.silences), {SILENCE_SECONDS})

    def test_ends_with_a_transcription_request(self) -> None:
        self.warm_period.open()
        self._poll_for(1)

        self.warm_period.end("a transcription request")

        self.assertEqual(self._poll_for(5), 0)

    def test_ends_at_its_time_limit(self) -> None:
        self.warm_period.open()

        self.assertEqual(
            self._poll_for(WARM_PERIOD_SECONDS + 5),
            WARM_PERIOD_SECONDS / SILENT_INFERENCE_INTERVAL_SECONDS,
        )
        self.assertEqual(self._poll_for(5), 0)

    def test_opening_again_gives_the_open_period_its_full_time_limit_again(self) -> None:
        self.warm_period.open()
        self._poll_for(WARM_PERIOD_SECONDS - 10)

        self.warm_period.open()

        self._poll_for(WARM_PERIOD_SECONDS - 5)
        self.assertEqual(self._poll_for(1), 1 / SILENT_INFERENCE_INTERVAL_SECONDS)

    def test_a_failed_silent_inference_ends_the_period_and_the_service_goes_on(self) -> None:
        self.failure = RuntimeError("the GPU failed")
        self.warm_period.open()

        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self._poll_for(1)
        self._poll_for(5)

        self.assertEqual(self.attempts, 1)

    def test_tells_of_no_silent_inference_when_none_ran_in_the_period_it_ends(self) -> None:
        self.assertIsNone(self.warm_period.end("a transcription request"))

        self.warm_period.open()

        self.assertIsNone(self.warm_period.end("a transcription request"))

    def test_tells_of_the_last_silent_inference_of_the_period_it_ends(self) -> None:
        self.inference_seconds = INFERENCE_SECONDS
        self.warm_period.open()
        self._poll_for(2)

        last_inference = self.warm_period.end("a transcription request")

        # More than one ran, so this is the last: its start is read on the wall clock, and its
        # duration on the clock that does not jump.
        self.assertGreater(len(self.wall_clock_starts), 1)
        self.assertEqual(
            last_inference, SilentInference(self.wall_clock_starts[-1], INFERENCE_SECONDS)
        )

    def test_tells_of_a_silent_inference_once(self) -> None:
        self.warm_period.open()
        self._poll_for(1)
        self.assertIsNotNone(self.warm_period.end("a transcription request"))

        self.assertIsNone(self.warm_period.end("a transcription request"))

        self.warm_period.open()
        self.assertIsNone(self.warm_period.end("a transcription request"))

    def test_tells_of_none_once_the_period_has_ended_at_its_time_limit(self) -> None:
        self.warm_period.open()
        self._poll_for(WARM_PERIOD_SECONDS + 5)

        self.assertIsNone(self.warm_period.end("a transcription request"))

    def test_tells_of_none_once_a_silent_inference_has_failed(self) -> None:
        self.warm_period.open()
        self._poll_for(1)
        self.failure = RuntimeError("the GPU failed")
        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self._poll_for(1)

        self.assertIsNone(self.warm_period.end("a transcription request"))

    def _read_wall_clock(self) -> float:
        return WALL_CLOCK_OFFSET + self.clock.now

    def _infer_silence(self, seconds: float) -> None:
        self.attempts += 1
        if self.failure is not None:
            raise self.failure
        self.wall_clock_starts.append(self._read_wall_clock())
        self.clock.now += self.inference_seconds
        self.silences.append(seconds)

    def _poll_for(self, seconds: float) -> int:
        """Polls as the server does between requests; returns how many silent inferences ran."""
        before = len(self.silences)
        for _ in range(round(seconds / POLL_STEP_SECONDS)):
            self.clock.now += POLL_STEP_SECONDS
            self.warm_period.run_due_inference()
        return len(self.silences) - before


if __name__ == "__main__":
    unittest.main()
