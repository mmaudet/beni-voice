"""Silent inferences that keep the model fast: in warm periods, and, when asked, between them."""

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

from beni_transcription.memory import MemoryCounters, read_memory_counters

# A warm period ends with the next transcription request, or after this time limit.
WARM_PERIOD_SECONDS = 60
# After a few idle seconds the GPU slows down: on an M4 Pro the next inference takes about 0.8 s
# instead of 0.1 s. A silent inference this often keeps it fast.
SILENT_INFERENCE_INTERVAL_SECONDS = 0.5
# The silence each silent inference transcribes: enough to run the whole model, in about 60 ms on
# an M4 Pro.
SILENCE_SECONDS = 0.25

# How a warm period ends, as its log line tells.
EndReason = Literal["a transcription request", "its time limit", "a failed silent inference"]

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SilentInference:
    """A silent inference that ran, or failed, with its start, its duration and its memory."""

    # Seconds since the epoch, on the wall clock: the one reading of time that this process shares
    # with the clients of the service, which run on the same Mac.
    started_at: float
    # Measured on the monotonic clock, which does not jump as the wall clock may. For a silent
    # inference that failed, the time until it did.
    seconds: float
    failed: bool
    # The pages that came back to the process and to the Mac between its start and its end, or its
    # failure. The Mac's counters are every process's, so they hold what others swapped in as well.
    memory: MemoryCounters

    def describe(self) -> str:
        """The fields of the log line that tells of it: how long it lasted, then what came back."""
        return " ".join([f"lasted_ms={round(self.seconds * 1000)}", *self.memory.log_fields()])


class WarmPeriod:
    """Runs a silent inference about every half second while a warm period is open.

    When it is asked to, it also runs one while none is open, an idle inference, once the model has
    been left alone for the time that it is given. The model is touched by a silent inference of
    either kind and by a transcription request, each until it ends, so the idle inferences count
    that time from the last of them, and resume from there once a warm period ends.

    Its owner calls run_due_inference between requests, on the thread that serves them, so that a
    silent inference never runs at the same time as a transcription, and a request that comes
    during one is taken once it is over. The last silent inference that ran, of either kind, waits
    for the next request to take it, with take_last_inference, whether it ran in a warm period,
    however that ended, or outside one.
    """

    def __init__(
        self,
        infer_silence: Callable[[float], None],
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
        read_memory: Callable[[], MemoryCounters] = read_memory_counters,
        idle_inference_seconds: float = 0,
    ) -> None:
        """idle_inference_seconds is how long the model may be left alone before an idle inference
        runs. 0 asks for none, and nothing then runs outside a warm period.
        """
        self._infer_silence = infer_silence
        self._clock = clock
        self._wall_clock = wall_clock
        self._read_memory = read_memory
        self._idle_inference_seconds = idle_inference_seconds
        self._ends_at: float | None = None
        self._last_inference_at: float | None = None
        self._last_inference: SilentInference | None = None
        self._inferences = 0
        # The model has just been loaded and warmed up when the service starts, so that is the
        # first touch, and the first idle inference comes that long after it.
        self._last_touched_at = clock()

    def open(self) -> None:
        """Opens a warm period, or gives the open one its full time limit again."""
        if self._ends_at is None:
            logger.info("warm period opened for %d s", WARM_PERIOD_SECONDS)
        self._ends_at = self._clock() + WARM_PERIOD_SECONDS

    def end(self, reason: EndReason) -> None:
        """Ends the open warm period, if there is one."""
        if self._ends_at is not None:
            logger.info(
                "warm period ended by %s after %d silent inferences", reason, self._inferences
            )
        self._ends_at = None
        self._inferences = 0

    def take_last_inference(self) -> SilentInference | None:
        """Hands over the last silent inference that ran, once, or None when none ran since.

        A request tells of it, as it may have waited for it. It stays whether it succeeded or
        failed, and whether its period ended with a request, with its time limit or with that
        failure: a request that comes after a period that ended at its time limit takes it all the
        same, and its start and duration show that the request did not wait for it. An idle
        inference has no period, and is handed over in the same way.
        """
        last_inference = self._last_inference
        self._last_inference = None
        return last_inference

    def note_transcription(self) -> None:
        """Notes that a transcription request has just been served, which touched the model."""
        self._last_touched_at = self._clock()

    def run_due_inference(self) -> None:
        """Runs a silent inference when one is due, and ends the period at its time limit.

        While a warm period is open, one is due about every half second. While none is, one is due
        when idle inferences are asked for and the model has been left alone for that long.
        """
        now = self._clock()
        if self._ends_at is None:
            if self._idle_inference_is_due(now):
                self._run_silent_inference(now, idle=True)
            return
        if now >= self._ends_at:
            self.end("its time limit")
            return
        last = self._last_inference_at
        if last is not None and now - last < SILENT_INFERENCE_INTERVAL_SECONDS:
            return
        self._last_inference_at = now
        self._run_silent_inference(now, idle=False)

    def _idle_inference_is_due(self, now: float) -> bool:
        return (
            self._idle_inference_seconds > 0
            and now - self._last_touched_at >= self._idle_inference_seconds
        )

    def _run_silent_inference(self, now: float, *, idle: bool) -> None:
        """Runs a silent inference that begins at now, on the monotonic clock, and logs it.

        An idle inference is told apart in the log. One that fails ends the warm period that it ran
        in, and an idle one has none to end: the next comes once the model has been left alone for
        as long as before.
        """
        label = "idle inference" if idle else "silent inference"
        started_at = self._wall_clock()
        memory_before = self._read_memory()
        try:
            self._infer_silence(SILENCE_SECONDS)
        except Exception:
            # A silent inference only saves time: failing one must not stop the service.
            inference = self._record_inference(started_at, now, memory_before, failed=True)
            logger.exception("%s failed %s", label, inference.describe())
            if not idle:
                self.end("a failed silent inference")
            return
        inference = self._record_inference(started_at, now, memory_before, failed=False)
        logger.info("%s %s", label, inference.describe())
        if not idle:
            self._inferences += 1

    def _record_inference(
        self,
        started_at: float,
        started_at_monotonic: float,
        memory_before: MemoryCounters,
        *,
        failed: bool,
    ) -> SilentInference:
        """Records the silent inference that has just ended, or failed, and returns it.

        It is the last one that ran, for the next request to be told of, and it touched the model
        until it ended. It began at one moment, read on two clocks: the wall clock's is what the
        clients are told, and the monotonic clock's measures how long it lasted.
        """
        ended_at = self._clock()
        inference = SilentInference(
            started_at,
            ended_at - started_at_monotonic,
            failed,
            self._read_memory().since(memory_before),
        )
        self._last_inference = inference
        self._last_touched_at = ended_at
        return inference
