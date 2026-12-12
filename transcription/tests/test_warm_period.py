"""Warm periods, driven by a fake clock and a fake silent inference."""

import unittest

from beni_transcription.warm_period import (
    SILENCE_SECONDS,
    SILENT_INFERENCE_INTERVAL_SECONDS,
    WARM_PERIOD_SECONDS,
    WarmPeriod,
)

# How often the test polls the warm period, as the server does between requests. A power of two,
# so that the fake clock adds up without rounding errors.
POLL_STEP_SECONDS = 0.125


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class WarmPeriodTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.silences: list[float] = []
        self.attempts = 0
        self.failure: Exception | None = None
        self.warm_period = WarmPeriod(self._infer_silence, clock=self.clock)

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

    def _infer_silence(self, seconds: float) -> None:
        self.attempts += 1
        if self.failure is not None:
            raise self.failure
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
