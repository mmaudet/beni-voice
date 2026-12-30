"""Warm periods, driven by a fake clock, a fake silent inference and fake memory counters."""

import unittest
from itertools import pairwise

from beni_transcription.memory import MemoryCounters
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
# What comes back to the process and to the Mac while each fake silent inference runs, and what
# other processes move in each step of a poll, which is no part of a silent inference.
COMES_BACK = MemoryCounters(
    process_page_ins=2, process_minor_faults=300, host_swap_ins=5, host_decompressions=40
)
OTHERS_MOVE = 1_000
# How long the model may be left alone before an idle inference runs, in the tests that ask for
# them. A power of two as well.
IDLE_SECONDS = 8


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class FakeMemory:
    """Memory counters that only go up, as the test moves them, and that the system may not give."""

    def __init__(self) -> None:
        self.page_ins = 0
        self.minor_faults = 0
        self.swap_ins = 0
        self.decompressions = 0
        self.gives_the_hosts_counters = True

    def bring_back(self, memory: MemoryCounters) -> None:
        self.page_ins += memory.process_page_ins or 0
        self.minor_faults += memory.process_minor_faults or 0
        self.swap_ins += memory.host_swap_ins or 0
        self.decompressions += memory.host_decompressions or 0

    def __call__(self) -> MemoryCounters:
        return MemoryCounters(
            process_page_ins=self.page_ins,
            process_minor_faults=self.minor_faults,
            host_swap_ins=self.swap_ins if self.gives_the_hosts_counters else None,
            host_decompressions=self.decompressions if self.gives_the_hosts_counters else None,
        )


class WarmPeriodTestCase(unittest.TestCase):
    """A warm period on a fake clock, with a fake silent inference and fake memory counters.

    It holds no test of its own: the classes below build on it, and poll the warm period as the
    server does between requests. A class sets how long the model may be left alone before an idle
    inference runs, which is none by default.
    """

    idle_inference_seconds: float = 0

    def setUp(self) -> None:
        self.clock = FakeClock()
        self.started_at = self.clock.now
        self.memory = FakeMemory()
        self.silences: list[float] = []
        # What the wall clock read as each silent inference began.
        self.wall_clock_starts: list[float] = []
        self.inference_seconds = 0.0
        self.attempts = 0
        self.failure: Exception | None = None
        self.warm_period = WarmPeriod(
            self._infer_silence,
            clock=self.clock,
            wall_clock=self._read_wall_clock,
            read_memory=self.memory,
            idle_inference_seconds=self.idle_inference_seconds,
        )

    def _read_wall_clock(self) -> float:
        return WALL_CLOCK_OFFSET + self.clock.now

    def _infer_silence(self, seconds: float) -> None:
        self.attempts += 1
        self.wall_clock_starts.append(self._read_wall_clock())
        self.clock.now += self.inference_seconds
        self.memory.bring_back(COMES_BACK)
        if self.failure is not None:
            raise self.failure
        self.silences.append(seconds)

    def _poll_for(self, seconds: float) -> int:
        """Polls as the server does between requests; returns how many silent inferences ran."""
        before = len(self.silences)
        for _ in range(round(seconds / POLL_STEP_SECONDS)):
            self.clock.now += POLL_STEP_SECONDS
            # Other processes swap pages in, in every step, with or without a silent inference.
            self.memory.bring_back(
                MemoryCounters(OTHERS_MOVE, OTHERS_MOVE, OTHERS_MOVE, OTHERS_MOVE)
            )
            self.warm_period.run_due_inference()
        return len(self.silences) - before


class WarmPeriodTest(WarmPeriodTestCase):
    def test_runs_no_silent_inference_outside_a_warm_period(self) -> None:
        self.assertEqual(self._poll_for(5), 0)

    def test_runs_none_outside_a_warm_period_however_long_the_model_idles(self) -> None:
        # Idle inferences are off unless a service asks for them: the model idles for ten minutes,
        # a request touches it, and it idles ten minutes more.
        self.assertEqual(self._poll_for(600), 0)
        self.warm_period.note_transcription()
        self.assertEqual(self._poll_for(600), 0)

    def test_is_not_asked_for_idle_inferences_unless_it_is_given_a_time(self) -> None:
        self.warm_period = WarmPeriod(
            self._infer_silence,
            clock=self.clock,
            wall_clock=self._read_wall_clock,
            read_memory=self.memory,
        )

        self.assertEqual(self._poll_for(600), 0)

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

    def test_hands_over_none_when_no_silent_inference_ran(self) -> None:
        self.assertIsNone(self.warm_period.take_last_inference())

        self.warm_period.open()

        self.assertIsNone(self.warm_period.take_last_inference())

    def test_hands_over_the_last_silent_inference_that_ran(self) -> None:
        self.inference_seconds = INFERENCE_SECONDS
        self.warm_period.open()
        self._poll_for(2)

        last_inference = self.warm_period.take_last_inference()

        # More than one ran, so this is the last: its start is read on the wall clock, and its
        # duration on the clock that does not jump.
        self.assertGreater(len(self.wall_clock_starts), 1)
        self.assertEqual(
            last_inference,
            SilentInference(
                self.wall_clock_starts[-1], INFERENCE_SECONDS, failed=False, memory=COMES_BACK
            ),
        )

    def test_hands_over_a_silent_inference_once(self) -> None:
        self.warm_period.open()
        self._poll_for(1)
        self.assertIsNotNone(self.warm_period.take_last_inference())

        self.assertIsNone(self.warm_period.take_last_inference())

    def test_ending_the_period_with_a_request_leaves_the_last_silent_inference_to_be_taken(
        self,
    ) -> None:
        self.warm_period.open()
        self._poll_for(1)

        self.warm_period.end("a transcription request")

        self.assertIsNotNone(self.warm_period.take_last_inference())

    def test_hands_over_the_last_silent_inference_once_the_period_has_ended_at_its_time_limit(
        self,
    ) -> None:
        self.inference_seconds = INFERENCE_SECONDS
        self.warm_period.open()
        self._poll_for(WARM_PERIOD_SECONDS + 5)

        last_inference = self.warm_period.take_last_inference()

        self.assertEqual(
            last_inference,
            SilentInference(
                self.wall_clock_starts[-1], INFERENCE_SECONDS, failed=False, memory=COMES_BACK
            ),
        )

    def test_hands_over_a_silent_inference_that_failed_rather_than_the_one_before_it(self) -> None:
        self.inference_seconds = INFERENCE_SECONDS
        self.warm_period.open()
        self._poll_for(1)
        self.failure = RuntimeError("the GPU failed")
        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self._poll_for(1)

        failed_inference = self.warm_period.take_last_inference()

        # Its duration is the time until it failed, and what came back is what came back until
        # then. Its period has ended.
        self.assertEqual(
            failed_inference,
            SilentInference(
                self.wall_clock_starts[-1], INFERENCE_SECONDS, failed=True, memory=COMES_BACK
            ),
        )
        self.assertEqual(self._poll_for(5), 0)

    def test_hands_over_a_later_silent_inference_that_succeeded_rather_than_a_failed_one(
        self,
    ) -> None:
        self.failure = RuntimeError("the GPU failed")
        self.warm_period.open()
        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self._poll_for(1)
        self.failure = None
        self.warm_period.open()
        self._poll_for(1)

        last_inference = self.warm_period.take_last_inference()

        self.assertIsNotNone(last_inference)
        assert last_inference is not None
        self.assertFalse(last_inference.failed)

    def test_counts_only_what_came_back_while_the_silent_inference_ran(self) -> None:
        self.warm_period.open()
        # Other processes swap in pages in every step, before and after each silent inference.
        self._poll_for(2)

        last_inference = self.warm_period.take_last_inference()

        assert last_inference is not None
        self.assertEqual(last_inference.memory, COMES_BACK)

    def test_leaves_out_the_counters_that_the_system_does_not_give(self) -> None:
        self.memory.gives_the_hosts_counters = False
        self.warm_period.open()
        self._poll_for(1)

        last_inference = self.warm_period.take_last_inference()

        assert last_inference is not None
        self.assertEqual(
            last_inference.memory,
            MemoryCounters(
                process_page_ins=2,
                process_minor_faults=300,
                host_swap_ins=None,
                host_decompressions=None,
            ),
        )

    def test_logs_what_came_back_while_each_silent_inference_ran(self) -> None:
        self.inference_seconds = 0.125
        self.warm_period.open()

        with self.assertLogs("beni_transcription.warm_period", level="INFO") as logs:
            inferences = self._poll_for(1)

        lines = [record.getMessage() for record in logs.records]
        self.assertGreater(inferences, 1)
        self.assertEqual(
            lines.count(
                "silent inference lasted_ms=125 process_page_ins=2 process_minor_faults=300"
                " host_swap_ins=5 host_decompressions=40"
            ),
            inferences,
        )

    def test_logs_what_came_back_until_a_silent_inference_failed(self) -> None:
        self.inference_seconds = 0.125
        self.failure = RuntimeError("the GPU failed")
        self.warm_period.open()

        with self.assertLogs("beni_transcription.warm_period", level="ERROR") as logs:
            self._poll_for(1)

        self.assertEqual(
            [record.getMessage() for record in logs.records],
            [
                "silent inference failed lasted_ms=125 process_page_ins=2"
                " process_minor_faults=300 host_swap_ins=5 host_decompressions=40"
            ],
        )


class IdleInferenceTest(WarmPeriodTestCase):
    """The silent inferences that a service asks for outside a warm period: idle inferences."""

    idle_inference_seconds = IDLE_SECONDS

    def test_runs_a_short_silent_inference_once_the_model_has_idled_that_long(self) -> None:
        # The count starts as the service does, with the model just warmed up.
        self.assertEqual(self._poll_for(IDLE_SECONDS - POLL_STEP_SECONDS), 0)

        self.assertEqual(self._poll_for(POLL_STEP_SECONDS), 1)
        self.assertEqual(self.silences, [SILENCE_SECONDS])

    def test_runs_one_every_n_seconds_while_nothing_touches_the_model(self) -> None:
        self.assertEqual(self._poll_for(5 * IDLE_SECONDS), 5)

        self.assertEqual(self._begins(), [8.0, 16.0, 24.0, 32.0, 40.0])

    def test_counts_the_time_from_the_end_of_the_last_silent_inference(self) -> None:
        self.inference_seconds = 2

        self._poll_for(30)

        # Each begins 8 s after the one before ended, which took 2 s, and not 8 s after it began.
        self.assertEqual(self._begins(), [8.0, 18.0, 28.0])

    def test_adds_none_to_a_warm_period_whose_silent_inferences_come_every_half_second(
        self,
    ) -> None:
        self.warm_period.open()

        self.assertEqual(
            self._poll_for(WARM_PERIOD_SECONDS),
            WARM_PERIOD_SECONDS / SILENT_INFERENCE_INTERVAL_SECONDS,
        )

        begins = self._begins()
        self.assertEqual(
            {later - earlier for earlier, later in pairwise(begins)},
            {SILENT_INFERENCE_INTERVAL_SECONDS},
        )

    def test_resumes_from_the_last_silent_inference_once_the_period_ends_at_its_time_limit(
        self,
    ) -> None:
        self.warm_period.open()
        self._poll_for(WARM_PERIOD_SECONDS)
        last_warm_inference = self._begins()[-1]

        self.assertEqual(self._poll_for(IDLE_SECONDS - SILENT_INFERENCE_INTERVAL_SECONDS), 0)
        self.assertEqual(self._poll_for(POLL_STEP_SECONDS), 1)

        self.assertEqual(self._begins()[-1], last_warm_inference + IDLE_SECONDS)

    def test_resumes_from_the_end_of_the_request_that_ends_the_period(self) -> None:
        self.warm_period.open()
        self._poll_for(1)
        # A request takes half a second, ends the period as it is taken, and is served.
        self.warm_period.end("a transcription request")
        self.clock.now += 0.5
        self.warm_period.note_transcription()
        served_at = self.clock.now - self.started_at

        self.assertEqual(self._poll_for(IDLE_SECONDS - POLL_STEP_SECONDS), 0)
        self.assertEqual(self._poll_for(POLL_STEP_SECONDS), 1)

        self.assertEqual(self._begins()[-1], served_at + IDLE_SECONDS)

    def test_counts_the_time_from_a_request_that_comes_between_two_idle_inferences(self) -> None:
        self._poll_for(IDLE_SECONDS)
        self._poll_for(IDLE_SECONDS / 2)

        self.warm_period.note_transcription()
        self._poll_for(IDLE_SECONDS)

        # Without the request, the second would have come at 16.
        self.assertEqual(self._begins(), [8.0, 20.0])

    def test_leaves_an_idle_inference_that_is_due_when_a_request_comes_for_after_the_request(
        self,
    ) -> None:
        self._poll_for(IDLE_SECONDS - POLL_STEP_SECONDS)
        # The idle inference is due at the next poll, but the server takes a request that waits
        # before it polls, and serves it.
        self.clock.now += POLL_STEP_SECONDS
        self.warm_period.note_transcription()
        served_at = self.clock.now - self.started_at

        self.assertEqual(self._poll_for(IDLE_SECONDS - POLL_STEP_SECONDS), 0)
        self.assertEqual(self._poll_for(POLL_STEP_SECONDS), 1)

        self.assertEqual(self._begins(), [served_at + IDLE_SECONDS])

    def test_leaves_the_first_silent_inference_of_a_warm_period_to_come_at_once(self) -> None:
        self._poll_for(IDLE_SECONDS)

        self.warm_period.open()

        # An idle inference that has just run does not hold it back, as one of a period would.
        self.assertEqual(self._poll_for(POLL_STEP_SECONDS), 1)

    def test_counts_only_the_silent_inferences_of_a_warm_period_as_its_own(self) -> None:
        self._poll_for(IDLE_SECONDS)
        self.warm_period.open()
        self._poll_for(1)

        with self.assertLogs("beni_transcription.warm_period", level="INFO") as logs:
            self.warm_period.end("a transcription request")

        self.assertEqual(
            [record.getMessage() for record in logs.records],
            ["warm period ended by a transcription request after 2 silent inferences"],
        )

    def test_hands_over_the_last_idle_inference_as_it_does_a_warm_periods(self) -> None:
        self.inference_seconds = INFERENCE_SECONDS
        self._poll_for(2 * IDLE_SECONDS)

        last_inference = self.warm_period.take_last_inference()

        self.assertGreater(len(self.wall_clock_starts), 1)
        self.assertEqual(
            last_inference,
            SilentInference(
                self.wall_clock_starts[-1], INFERENCE_SECONDS, failed=False, memory=COMES_BACK
            ),
        )
        self.assertIsNone(self.warm_period.take_last_inference())

    def test_hands_over_the_idle_inference_that_ran_after_a_warm_period_rather_than_its_last(
        self,
    ) -> None:
        self.warm_period.open()
        self._poll_for(1)
        self.warm_period.end("a transcription request")
        self.warm_period.note_transcription()
        self._poll_for(IDLE_SECONDS)

        last_inference = self.warm_period.take_last_inference()

        self.assertGreater(len(self.wall_clock_starts), 2)
        assert last_inference is not None
        self.assertEqual(last_inference.started_at, self.wall_clock_starts[-1])

    def test_a_failed_idle_inference_ends_nothing_and_the_next_comes_after_as_long(self) -> None:
        self.failure = RuntimeError("the GPU failed")
        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self._poll_for(IDLE_SECONDS)
        failed_inference = self.warm_period.take_last_inference()
        self.failure = None

        # The next comes once the model has idled for as long again, which a request does not wait.
        self.assertEqual(self._poll_for(IDLE_SECONDS - POLL_STEP_SECONDS), 0)
        self.assertEqual(self._poll_for(POLL_STEP_SECONDS), 1)

        self.assertEqual(self.attempts, 2)
        self.assertEqual(
            failed_inference,
            SilentInference(self.wall_clock_starts[0], 0.0, failed=True, memory=COMES_BACK),
        )

    def test_logs_each_idle_inference_apart_from_a_warm_periods(self) -> None:
        self.inference_seconds = 0.125

        with self.assertLogs("beni_transcription.warm_period", level="INFO") as logs:
            inferences = self._poll_for(3 * IDLE_SECONDS)

        self.assertGreater(inferences, 1)
        self.assertEqual(
            [record.getMessage() for record in logs.records],
            [
                "idle inference lasted_ms=125 process_page_ins=2 process_minor_faults=300"
                " host_swap_ins=5 host_decompressions=40"
            ]
            * inferences,
        )

    def test_logs_what_came_back_until_an_idle_inference_failed(self) -> None:
        self.inference_seconds = 0.125
        self.failure = RuntimeError("the GPU failed")

        with self.assertLogs("beni_transcription.warm_period", level="ERROR") as logs:
            self._poll_for(IDLE_SECONDS)

        self.assertEqual(
            [record.getMessage() for record in logs.records],
            [
                "idle inference failed lasted_ms=125 process_page_ins=2"
                " process_minor_faults=300 host_swap_ins=5 host_decompressions=40"
            ],
        )

    def _begins(self) -> list[float]:
        """When each silent inference began, in seconds after the warm period was made."""
        return [start - WALL_CLOCK_OFFSET - self.started_at for start in self.wall_clock_starts]


if __name__ == "__main__":
    unittest.main()
