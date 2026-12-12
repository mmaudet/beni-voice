"""Warm periods: silent inferences that keep the model fast while the presenter speaks."""

import logging
import time
from collections.abc import Callable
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


class WarmPeriod:
    """Runs a silent inference about every half second while a warm period is open.

    Its owner calls run_due_inference between requests, on the thread that serves them, so that a
    silent inference never runs at the same time as a transcription.
    """

    def __init__(
        self,
        infer_silence: Callable[[float], None],
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._infer_silence = infer_silence
        self._clock = clock
        self._ends_at: float | None = None
        self._last_inference_at: float | None = None
        self._inferences = 0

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
        try:
            self._infer_silence(SILENCE_SECONDS)
        except Exception:
            # A silent inference only saves time: failing one must not stop the service.
            logger.exception("silent inference failed")
            self.end("a failed silent inference")
            return
        self._inferences += 1
