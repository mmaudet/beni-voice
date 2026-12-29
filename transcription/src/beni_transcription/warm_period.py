"""Warm periods: silent inferences that keep the model fast while the presenter speaks."""

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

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
    """A silent inference that ran: when it began, and how long it lasted."""

    # Seconds since the epoch, on the wall clock: the one reading of time that this process shares
    # with the clients of the service, which run on the same Mac.
    started_at: float
    # Measured on the monotonic clock, which does not jump as the wall clock may.
    seconds: float


class WarmPeriod:
    """Runs a silent inference about every half second while a warm period is open.

    Its owner calls run_due_inference between requests, on the thread that serves them, so that a
    silent inference never runs at the same time as a transcription, and a request that comes
    during one is taken once it is over.
    """

    def __init__(
        self,
        infer_silence: Callable[[float], None],
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
    ) -> None:
        self._infer_silence = infer_silence
        self._clock = clock
        self._wall_clock = wall_clock
        self._ends_at: float | None = None
        self._last_inference_at: float | None = None
        self._last_inference: SilentInference | None = None
        self._inferences = 0

    def open(self) -> None:
        """Opens a warm period, or gives the open one its full time limit again."""
        if self._ends_at is None:
            logger.info("warm period opened for %d s", WARM_PERIOD_SECONDS)
        self._ends_at = self._clock() + WARM_PERIOD_SECONDS

    def end(self, reason: EndReason) -> SilentInference | None:
        """Ends the open warm period, if there is one, and returns the last silent inference of it.

        Returns None when no period was open, or when none ran in it. The last silent inference is
        handed over once, with the period that it belongs to: the next request is told of none. A
        silent inference that fails ends its period without being kept, so a request that was
        waiting for it is told of none either.
        """
        last_inference = self._last_inference
        if self._ends_at is not None:
            logger.info(
                "warm period ended by %s after %d silent inferences", reason, self._inferences
            )
        self._ends_at = None
        self._inferences = 0
        self._last_inference = None
        return last_inference

    def run_due_inference(self) -> None:
        """Runs a silent inference when one is due, and ends the period at its time limit."""
        if self._ends_at is None:
            return
        now = self._clock()
        if now >= self._ends_at:
            self.end("its time limit")
            return
        last = self._last_inference_at
        if last is not None and now - last < SILENT_INFERENCE_INTERVAL_SECONDS:
            return
        self._last_inference_at = now
        started_at = self._wall_clock()
        try:
            self._infer_silence(SILENCE_SECONDS)
        except Exception:
            # A silent inference only saves time: failing one must not stop the service.
            logger.exception("silent inference failed")
            self.end("a failed silent inference")
            return
        self._last_inference = SilentInference(started_at, self._clock() - now)
        self._inferences += 1
