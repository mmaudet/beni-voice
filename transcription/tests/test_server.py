"""The API over HTTP, on an engine that does nothing: what a transcription tells of the silent
inferences, those of a warm period and the idle ones, and of the memory that came back.

The server runs on a free port of the loopback interface, as the service does, and the tests are
its clients. They time what they send against the wall clock, which the service shares with them.
The memory counters are the test's: it moves them by what comes back while a silent inference runs
and while a request is taken, and by what other processes move meanwhile. The server's own clock,
which says when an idle inference is due, is the test's too: it sets it forward, rather than wait.
"""

import http.client
import json
import select
import threading
import time
import unittest
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, cast
from unittest import mock

from parakeet_mlx import BaseParakeet

from beni_transcription import server as server_module
from beni_transcription import warm_period
from beni_transcription.engine import AudioError, Engine, Transcript
from beni_transcription.memory import MemoryCounters
from beni_transcription.server import (
    FAILED_DESCRIPTION,
    HOST,
    POLL_SECONDS,
    SERVER_TIMING_HEADER,
    SILENT_INFERENCE_METRIC,
    TRANSCRIPTION_METRIC,
    TRANSCRIPTIONS_PATH,
    WARM_PATH,
    TranscriptionServer,
    serve,
)
from beni_transcription.warm_period import SilentInference

BOUNDARY = "beni-test-boundary"
# How long a test waits for the server, which it never does when all goes well.
TIMEOUT_SECONDS = 10
# How long a silent inference lasts, unless the test holds it.
INFERENCE_SECONDS = 0.02
# A pause that puts two moments of a test far enough apart for the time that the header gives, to a
# tenth of a millisecond, to tell which came first.
PAUSE_SECONDS = 0.05
# A warm period shorter than the interval between two silent inferences, which is 0.5 s: only one
# runs before the period ends at its time limit.
SHORT_WARM_PERIOD_SECONDS = 0.4
# How long the server's model may be left alone before it runs an idle inference, in the tests that
# ask for them, and how long a test waits to see that the server ran none: three polls.
IDLE_SECONDS = 30
THREE_POLLS_SECONDS = 3 * POLL_SECONDS
TRANSCRIPT = Transcript(text="bonjour", audio_seconds=1.0, decode_ms=1, inference_ms=1)
# What comes back to the process and to the Mac while a silent inference runs, and while a request
# is taken and transcribed: figures that differ, so that a figure given for the other stands out.
DURING_A_SILENT_INFERENCE = MemoryCounters(
    process_page_ins=2, process_minor_faults=300, host_swap_ins=5, host_decompressions=40
)
DURING_A_REQUEST = MemoryCounters(
    process_page_ins=0, process_minor_faults=11, host_swap_ins=0, host_decompressions=9
)
# What other processes move, outside both.
OTHERS_MOVE = MemoryCounters(
    process_page_ins=1_000,
    process_minor_faults=1_000,
    host_swap_ins=1_000,
    host_decompressions=1_000,
)
# The parameters of the header that tell of memory, and the counters that each tells of.
MEMORY_PARAMETERS = {
    "process-page-ins": "process_page_ins",
    "process-minor-faults": "process_minor_faults",
    "host-swap-ins": "host_swap_ins",
    "host-decompressions": "host_decompressions",
}
ALL_COUNTERS = frozenset(MEMORY_PARAMETERS.values())


class Memory:
    """The memory counters of a test: they only go up, and the system may not give some."""

    def __init__(self, gives: frozenset[str] = ALL_COUNTERS) -> None:
        self._lock = threading.Lock()
        self._figures = dict.fromkeys(ALL_COUNTERS, 0)
        self.gives = gives

    def bring_back(self, memory: MemoryCounters) -> None:
        with self._lock:
            for name, count in memory.given().items():
                self._figures[name] += count

    def __call__(self) -> MemoryCounters:
        with self._lock:
            return MemoryCounters(
                **{
                    name: self._figures[name] if name in self.gives else None
                    for name in self._figures
                }
            )


class SilentInferences:
    """What the engine's silent inferences do in a test, and the events that tell where they are."""

    def __init__(self, memory: Memory) -> None:
        self._memory = memory
        self.began = threading.Event()
        self.ended = threading.Event()
        # When set, a silent inference lasts until the test sets may_end.
        self.hold = False
        self.may_end = threading.Event()
        # When set, a silent inference fails once it is over.
        self.failure: Exception | None = None

    def __call__(self, seconds: float) -> None:
        self.began.set()
        if self.hold:
            self.may_end.wait(TIMEOUT_SECONDS)
        else:
            time.sleep(INFERENCE_SECONDS)
        self._memory.bring_back(DURING_A_SILENT_INFERENCE)
        self.ended.set()
        if self.failure is not None:
            raise self.failure


class JumpingClock:
    """The monotonic clock, which a test can set forward at once rather than wait for it."""

    def __init__(self) -> None:
        self._offset = 0.0

    def __call__(self) -> float:
        return time.monotonic() + self._offset

    def jump(self, seconds: float) -> None:
        self._offset += seconds


@dataclass(frozen=True)
class Answer:
    status: int
    body: object
    server_timing: str | None


class ServerTestCase(unittest.TestCase):
    """A server on a free port, over an engine that does nothing, and the helpers that ask of it.

    It holds no test of its own: the classes below build on it. The two methods of the engine that
    the server calls are mocks, which the tests can ask what they were called with. A class sets
    how long the model may be left alone before the server runs an idle inference, which is none
    by default, and the tests set the server's clock forward with self.clock.

    The loop that serves requests starts with each test, unless its class says that it does not.
    The server listens from the moment that it is made, so a test of such a class can queue a
    request first, and then start the loop with _start_serving.
    """

    idle_inference_seconds: float = 0
    serves_at_once = True

    def setUp(self) -> None:
        self.memory = Memory()
        self.silent_inferences = SilentInferences(self.memory)
        self.clock = JumpingClock()
        engine = make_engine()
        self.transcribe = self._patch(engine, "transcribe", side_effect=self._transcribe)
        self.infer_silence = self._patch(
            engine, "infer_silence", side_effect=self.silent_inferences
        )
        self.server = TranscriptionServer(
            engine,
            0,
            read_memory=self.memory,
            idle_inference_seconds=self.idle_inference_seconds,
            clock=self.clock,
        )
        self.port: int = self.server.server_address[1]
        self._serving: threading.Thread | None = None
        self.addCleanup(self._stop_server)
        if self.serves_at_once:
            self._start_serving()

    def _start_serving(self) -> None:
        """Starts the loop that takes the requests that wait in the queue, and the later ones."""
        self._serving = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": POLL_SECONDS}
        )
        self._serving.start()

    def _transcribe(self, audio: bytes, language: str | None) -> Transcript:
        """What the engine does with a request: memory comes back, and the transcript is told."""
        self.memory.bring_back(DURING_A_REQUEST)
        return TRANSCRIPT

    def _patch(self, engine: Engine, method: str, **behavior: Any) -> mock.MagicMock:
        """Replaces a method of the engine until the end of the test, and returns the mock."""
        patch = mock.patch.object(engine, method, **behavior)
        self.addCleanup(patch.stop)
        return cast(mock.MagicMock, patch.start())

    def _stop_server(self) -> None:
        self.silent_inferences.may_end.set()
        # shutdown waits for the loop to end, and would wait forever for one that never began.
        if self._serving is not None:
            self.server.shutdown()
            self._serving.join()
        self.server.server_close()

    def _open_warm_period(self) -> None:
        connection = http.client.HTTPConnection(HOST, self.port, timeout=TIMEOUT_SECONDS)
        connection.request("POST", WARM_PATH)
        response = connection.getresponse()
        response.read()
        connection.close()
        self.assertEqual(response.status, 200)

    def _send_while_a_silent_inference_is_held(
        self,
    ) -> tuple[float, http.client.HTTPConnection]:
        """Sends a request while the server is busy with a silent inference of a warm period.

        The test opens the warm period and holds its first silent inference, and what
        _send_once_a_silent_inference_is_held says of the request holds.
        """
        self.silent_inferences.hold = True
        self._open_warm_period()
        return self._send_once_a_silent_inference_is_held()

    def _send_once_a_silent_inference_is_held(
        self,
    ) -> tuple[float, http.client.HTTPConnection]:
        """Sends a request while the server is busy with a silent inference that the test holds.

        Returns the time at which the request was sent, and its connection. The silent inference
        began before that time and goes on for a pause after it, and the test lets it end.
        """
        self.assertTrue(self.silent_inferences.began.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        # The server is busy with the silent inference, so the request waits to be taken.
        sent_at = time.time()
        connection = self._send_transcription()
        time.sleep(PAUSE_SECONDS)
        return sent_at, connection

    def _send_transcription(self, form: bytes | None = None) -> http.client.HTTPConnection:
        """Sends a request with the form of the test, or the usual one, and returns its connection.

        The answer comes back on the connection.
        """
        connection = http.client.HTTPConnection(HOST, self.port, timeout=TIMEOUT_SECONDS)
        connection.request(
            "POST",
            TRANSCRIPTIONS_PATH,
            body=make_form() if form is None else form,
            headers={"Content-Type": f"multipart/form-data; boundary={BOUNDARY}"},
        )
        return connection


class SilentInferenceTellingTest(ServerTestCase):
    def test_tells_of_no_silent_inference_to_a_request_that_none_preceded(self) -> None:
        answer = read_answer(self._send_transcription())

        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNone(read_silent_inference(answer.server_timing))
        self.infer_silence.assert_not_called()

    def test_tells_the_silent_inference_that_a_request_came_during(self) -> None:
        sent_at, connection = self._send_while_a_silent_inference_is_held()
        self.silent_inferences.may_end.set()

        answer = read_answer(connection)

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(inference)
        assert inference is not None
        self.assertFalse(inference.failed)
        self.assertEqual(inference.memory, DURING_A_SILENT_INFERENCE)
        # It began before the request was sent, and the test held it for the two pauses at least,
        # the second of them after the request.
        self.assertLessEqual(inference.started_at, sent_at)
        self.assertGreaterEqual(ended_at(inference), sent_at + PAUSE_SECONDS / 2)
        self.assertGreaterEqual(inference.seconds, 2 * PAUSE_SECONDS - 0.01)

    def test_tells_that_the_silent_inference_that_a_request_came_during_failed(self) -> None:
        self.silent_inferences.failure = RuntimeError("the GPU failed")
        sent_at, connection = self._send_while_a_silent_inference_is_held()

        # The silent inference fails once the test lets it end, and the service goes on.
        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self.silent_inferences.may_end.set()
            answer = read_answer(connection)

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(answer.server_timing)
        assert answer.server_timing is not None
        self.assertIn(f'desc="{FAILED_DESCRIPTION}"', answer.server_timing)
        assert inference is not None
        self.assertTrue(inference.failed)
        # What came back until it failed is told with it.
        self.assertEqual(inference.memory, DURING_A_SILENT_INFERENCE)
        # The time until it failed is the time that the request waited behind it, and more.
        self.assertLessEqual(inference.started_at, sent_at)
        self.assertGreaterEqual(ended_at(inference), sent_at + PAUSE_SECONDS / 2)
        self.assertGreaterEqual(inference.seconds, 2 * PAUSE_SECONDS - 0.01)

    def test_tells_the_silent_inference_that_a_request_came_after(self) -> None:
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        sent_at = time.time()

        answer = read_answer(self._send_transcription())

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(inference)
        assert inference is not None
        self.assertEqual(inference.memory, DURING_A_SILENT_INFERENCE)
        self.assertLessEqual(ended_at(inference), sent_at)
        # In seconds: the header gives milliseconds.
        self.assertGreaterEqual(inference.seconds, INFERENCE_SECONDS)
        self.assertLess(inference.seconds, TIMEOUT_SECONDS)

    def test_tells_the_last_silent_inference_to_a_request_that_came_after_the_period_ended_by_time(
        self,
    ) -> None:
        with (
            mock.patch.object(warm_period, "WARM_PERIOD_SECONDS", SHORT_WARM_PERIOD_SECONDS),
            self.assertLogs("beni_transcription.warm_period", level="INFO") as logs,
        ):
            self._open_warm_period()
            self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
            wait_for_log(logs, "ended by its time limit")
            sent_at = time.time()

            answer = read_answer(self._send_transcription())

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertIsNotNone(inference)
        assert inference is not None
        self.assertFalse(inference.failed)
        # It is the one that ran before the period ended, and was over long before the request,
        # which waited for no silent inference.
        self.assertLessEqual(ended_at(inference), sent_at - PAUSE_SECONDS / 2)
        self.infer_silence.assert_called_once()

    def test_tells_of_none_to_the_next_request_once_a_transcription_took_the_silent_inference(
        self,
    ) -> None:
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)

        first = read_answer(self._send_transcription())
        second = read_answer(self._send_transcription())

        self.assertIsNotNone(read_silent_inference(first.server_timing))
        self.assertIsNone(read_silent_inference(second.server_timing))

    def test_a_request_that_is_refused_leaves_the_silent_inference_for_the_next_one(self) -> None:
        # The first request ends the warm period, and the engine refuses its audio.
        self.transcribe.side_effect = [AudioError("not audio"), TRANSCRIPT]
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)

        refused = read_answer(self._send_transcription())
        accepted = read_answer(self._send_transcription())

        self.assertEqual(refused.status, 400)
        self.assertIsNone(refused.server_timing)
        self.assertEqual(accepted.status, 200)
        self.assertIsNotNone(read_silent_inference(accepted.server_timing))
        # Only one ran, so what the second request is told of is the one that the first waited for.
        self.infer_silence.assert_called_once()

    def test_tells_the_memory_that_came_back_during_the_silent_inference_and_the_request(
        self,
    ) -> None:
        self.memory.bring_back(OTHERS_MOVE)
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        self.memory.bring_back(OTHERS_MOVE)

        answer = read_answer(self._send_transcription())

        # What others moved, before the silent inference and between it and the request, is in
        # neither figure, and each is that of its own.
        metrics = read_metrics(answer.server_timing)
        self.assertEqual(
            memory_parameters(metrics[SILENT_INFERENCE_METRIC]),
            figures_of(DURING_A_SILENT_INFERENCE),
        )
        self.assertEqual(
            memory_parameters(metrics[TRANSCRIPTION_METRIC]), figures_of(DURING_A_REQUEST)
        )
        # The names, and their order, are what the client reads.
        assert answer.server_timing is not None
        self.assertIn(
            "transcription;process-page-ins=0;process-minor-faults=11;host-swap-ins=0"
            ";host-decompressions=9",
            answer.server_timing,
        )

    def test_does_not_count_the_memory_of_a_silent_inference_that_a_request_waited_for_as_its_own(
        self,
    ) -> None:
        _, connection = self._send_while_a_silent_inference_is_held()
        self.silent_inferences.may_end.set()

        answer = read_answer(connection)

        # The request is taken once the silent inference is over: what came back during that
        # silent inference came back before the service took the request.
        metrics = read_metrics(answer.server_timing)
        self.assertEqual(
            memory_parameters(metrics[SILENT_INFERENCE_METRIC]),
            figures_of(DURING_A_SILENT_INFERENCE),
        )
        self.assertEqual(
            memory_parameters(metrics[TRANSCRIPTION_METRIC]), figures_of(DURING_A_REQUEST)
        )

    def test_leaves_out_the_figures_that_the_system_does_not_give(self) -> None:
        self.memory.gives = frozenset({"process_page_ins", "process_minor_faults"})
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)

        with self.assertLogs("beni_transcription.server", level="INFO") as logs:
            answer = read_answer(self._send_transcription())

        metrics = read_metrics(answer.server_timing)
        for metric in (SILENT_INFERENCE_METRIC, TRANSCRIPTION_METRIC):
            self.assertEqual(
                set(memory_parameters(metrics[metric])),
                {"process-page-ins", "process-minor-faults"},
            )
        self.assertIn(
            "transcribed audio_s=1.00 decode_ms=1 inference_ms=1 process_page_ins=0"
            " process_minor_faults=11",
            [record.getMessage() for record in logs.records],
        )

    def test_tells_of_no_transcription_metric_when_the_system_gives_no_figure(self) -> None:
        self.memory.gives = frozenset()
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)

        after_a_silent_inference = read_answer(self._send_transcription())
        after_none = read_answer(self._send_transcription())

        # The silent inference is told of with its start and its duration, and with no figure.
        metrics = read_metrics(after_a_silent_inference.server_timing)
        self.assertEqual(set(metrics), {SILENT_INFERENCE_METRIC})
        self.assertEqual(memory_parameters(metrics[SILENT_INFERENCE_METRIC]), {})
        self.assertIsNone(after_none.server_timing)

    def test_logs_what_came_back_while_the_request_was_taken(self) -> None:
        with self.assertLogs("beni_transcription.server", level="INFO") as logs:
            read_answer(self._send_transcription())

        self.assertIn(
            "transcribed audio_s=1.00 decode_ms=1 inference_ms=1 process_page_ins=0"
            " process_minor_faults=11 host_swap_ins=0 host_decompressions=9",
            [record.getMessage() for record in logs.records],
        )

    def test_runs_none_outside_a_warm_period_however_long_the_model_idles(self) -> None:
        # The server runs idle inferences only when it is asked to, and this one was not.
        self.clock.jump(24 * 60 * 60)
        time.sleep(THREE_POLLS_SECONDS)

        self.infer_silence.assert_not_called()


class IdleInferenceTellingTest(ServerTestCase):
    """The silent inferences that the server runs outside a warm period when it is asked to."""

    idle_inference_seconds = IDLE_SECONDS

    def test_runs_one_between_requests_once_the_model_has_idled_that_long(self) -> None:
        self.clock.jump(IDLE_SECONDS / 2)
        time.sleep(THREE_POLLS_SECONDS)
        self.infer_silence.assert_not_called()

        self.clock.jump(IDLE_SECONDS / 2)

        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        self.infer_silence.assert_called_once_with(warm_period.SILENCE_SECONDS)

    def test_tells_the_idle_inference_that_a_request_came_during(self) -> None:
        self.silent_inferences.hold = True
        self.clock.jump(IDLE_SECONDS)
        sent_at, connection = self._send_once_a_silent_inference_is_held()
        self.silent_inferences.may_end.set()

        answer = read_answer(connection)

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(inference)
        assert inference is not None
        self.assertFalse(inference.failed)
        self.assertEqual(inference.memory, DURING_A_SILENT_INFERENCE)
        self.assertLessEqual(inference.started_at, sent_at)
        self.assertGreaterEqual(ended_at(inference), sent_at + PAUSE_SECONDS / 2)
        self.assertGreaterEqual(inference.seconds, 2 * PAUSE_SECONDS - 0.01)

    def test_tells_that_the_idle_inference_that_a_request_came_during_failed(self) -> None:
        self.silent_inferences.failure = RuntimeError("the GPU failed")
        self.silent_inferences.hold = True
        self.clock.jump(IDLE_SECONDS)
        sent_at, connection = self._send_once_a_silent_inference_is_held()

        # The idle inference fails once the test lets it end, and the service goes on.
        with self.assertLogs("beni_transcription.warm_period", level="ERROR"):
            self.silent_inferences.may_end.set()
            answer = read_answer(connection)
        next_answer = read_answer(self._send_transcription())

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        assert answer.server_timing is not None
        self.assertIn(f'desc="{FAILED_DESCRIPTION}"', answer.server_timing)
        assert inference is not None
        self.assertTrue(inference.failed)
        self.assertEqual(inference.memory, DURING_A_SILENT_INFERENCE)
        self.assertLessEqual(inference.started_at, sent_at)
        self.assertGreaterEqual(ended_at(inference), sent_at + PAUSE_SECONDS / 2)
        self.assertEqual(next_answer.status, 200)
        self.assertIsNone(read_silent_inference(next_answer.server_timing))

    def test_tells_the_idle_inference_to_a_request_that_came_after(self) -> None:
        self.clock.jump(IDLE_SECONDS)
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        sent_at = time.time()

        answer = read_answer(self._send_transcription())

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(inference)
        assert inference is not None
        self.assertEqual(inference.memory, DURING_A_SILENT_INFERENCE)
        # It was over before the request was sent, which waited for no silent inference.
        self.assertLessEqual(ended_at(inference), sent_at)
        self.assertGreaterEqual(inference.seconds, INFERENCE_SECONDS)

    def test_counts_a_request_that_it_served_as_a_touch_of_the_model(self) -> None:
        self.clock.jump(IDLE_SECONDS / 2)
        read_answer(self._send_transcription())

        # The model has idled since the server started for as long as it takes, but only for half
        # of that since the request.
        self.clock.jump(IDLE_SECONDS / 2)
        time.sleep(THREE_POLLS_SECONDS)
        self.infer_silence.assert_not_called()

        self.clock.jump(IDLE_SECONDS / 2)

        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))

    def test_counts_a_request_that_the_engine_refused_as_a_touch_of_the_model(self) -> None:
        self.transcribe.side_effect = AudioError("not audio")
        self.clock.jump(IDLE_SECONDS / 2)
        refused = read_answer(self._send_transcription())

        self.clock.jump(IDLE_SECONDS / 2)
        time.sleep(THREE_POLLS_SECONDS)

        self.assertEqual(refused.status, 400)
        self.infer_silence.assert_not_called()

    def test_does_not_count_a_request_that_was_refused_before_it_reached_the_engine(self) -> None:
        self.clock.jump(IDLE_SECONDS / 2)
        refused = read_answer(self._send_transcription(make_form_without_a_file()))

        # The model has not been touched since the server started, so it is due at the end.
        self.clock.jump(IDLE_SECONDS / 2)

        self.assertEqual(refused.status, 400)
        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        self.transcribe.assert_not_called()


class IdleInferenceDueWhenARequestWaitsTest(ServerTestCase):
    """A request that is already waiting in the server's queue when an idle inference is due.

    serve_forever handles a request that is ready before it calls service_actions, which is where
    the idle inference runs, so the request is taken first. The loop starts only once the request
    is queued, which makes that order the only one that the loop can take.
    """

    idle_inference_seconds = IDLE_SECONDS
    serves_at_once = False

    def test_serves_a_request_that_waits_before_an_idle_inference_that_is_due(self) -> None:
        order = mock.Mock()
        order.attach_mock(self.transcribe, "transcribe")
        order.attach_mock(self.infer_silence, "infer_silence")
        self.clock.jump(IDLE_SECONDS)
        connection = self._send_transcription()
        # The connection is in the queue once the server's socket is readable, which is what the
        # first poll of the loop will see.
        readable, _, _ = select.select([self.server], [], [], TIMEOUT_SECONDS)
        self.assertEqual(readable, [self.server])

        self._start_serving()
        answer = read_answer(connection)

        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        # No idle inference ran before it: it would have been the last that ran, and the response
        # would tell of it.
        self.assertIsNone(read_silent_inference(answer.server_timing))
        # The request touched the model, so the one that was due comes N seconds after the request.
        time.sleep(THREE_POLLS_SECONDS)
        self.infer_silence.assert_not_called()

        self.clock.jump(IDLE_SECONDS)

        self.assertTrue(self.silent_inferences.ended.wait(TIMEOUT_SECONDS))
        self.assertEqual([call[0] for call in order.mock_calls], ["transcribe", "infer_silence"])


class IdleInferenceLogTest(unittest.TestCase):
    """What the server says at its start of the idle inferences that it will run."""

    def test_says_how_often_it_runs_them_when_asked_to(self) -> None:
        with self.assertLogs("beni_transcription.server", level="INFO") as logs:
            transcription_server = TranscriptionServer(
                make_engine(), 0, idle_inference_seconds=IDLE_SECONDS
            )
        self.addCleanup(transcription_server.server_close)

        self.assertEqual(
            [record.getMessage() for record in logs.records],
            ["idle inference about every 30 s outside a warm period"],
        )

    def test_says_nothing_of_them_when_not_asked_to(self) -> None:
        with self.assertNoLogs("beni_transcription.server", level="INFO"):
            transcription_server = TranscriptionServer(make_engine(), 0)
        self.addCleanup(transcription_server.server_close)


class ServeTest(unittest.TestCase):
    def test_gives_the_server_the_time_after_which_it_runs_an_idle_inference(self) -> None:
        engine = make_engine()
        with (
            mock.patch.object(server_module, "TranscriptionServer") as transcription_server,
            self.assertLogs("beni_transcription.server", level="INFO") as logs,
        ):
            # The loop is interrupted as it begins, as it is by the presenter's Ctrl-C.
            serving = transcription_server.return_value.__enter__.return_value
            serving.serve_forever.side_effect = KeyboardInterrupt

            serve(engine, 0, IDLE_SECONDS)

        transcription_server.assert_called_once_with(engine, 0, idle_inference_seconds=IDLE_SECONDS)
        self.assertEqual(logs.records[-1].getMessage(), "stopped")


def make_engine() -> Engine:
    """A real engine around a stand-in for the model, as test_load_engine.py has one.

    The tests replace the two methods that the server calls, so that nothing asks the stand-in for
    more than the sample rate that the engine reads as it is made.
    """
    model = SimpleNamespace(preprocessor_config=SimpleNamespace(sample_rate=16_000))
    return Engine(cast(BaseParakeet, model), {})


def make_form() -> bytes:
    """A form with a file that the engine, which does nothing, does not read."""
    return (
        f"--{BOUNDARY}\r\n"
        'Content-Disposition: form-data; name="file"; filename="question.wav"\r\n'
        "Content-Type: audio/wav\r\n"
        "\r\n"
        "not read\r\n"
        f"--{BOUNDARY}--\r\n"
    ).encode()


def make_form_without_a_file() -> bytes:
    """A form that the service refuses before it reaches the engine: it has no file."""
    return (
        f"--{BOUNDARY}\r\n"
        'Content-Disposition: form-data; name="language"\r\n'
        "\r\n"
        "fr\r\n"
        f"--{BOUNDARY}--\r\n"
    ).encode()


def read_answer(connection: http.client.HTTPConnection) -> Answer:
    response = connection.getresponse()
    body: object = json.loads(response.read())
    server_timing = response.getheader(SERVER_TIMING_HEADER)
    connection.close()
    return Answer(response.status, body, server_timing)


def read_metrics(server_timing: str | None) -> dict[str, dict[str, str]]:
    """The metrics that the header tells of, each with its parameters, by name."""
    if server_timing is None:
        return {}
    metrics: dict[str, dict[str, str]] = {}
    for metric in server_timing.split(", "):
        name, *parameters = metric.split(";")
        metrics[name] = {
            key: value for key, _, value in (part.partition("=") for part in parameters)
        }
    return metrics


def memory_parameters(parameters: dict[str, str]) -> dict[str, str]:
    """The parameters of a metric that tell of memory."""
    return {name: value for name, value in parameters.items() if name in MEMORY_PARAMETERS}


def figures_of(memory: MemoryCounters) -> dict[str, str]:
    """The parameters that tell of the memory, as the header writes them."""
    return {
        parameter: str(getattr(memory, counter)) for parameter, counter in MEMORY_PARAMETERS.items()
    }


def read_silent_inference(server_timing: str | None) -> SilentInference | None:
    """What the header tells of a silent inference, or None when it tells of none.

    The header gives milliseconds, and the start since the epoch: this gives seconds, as the wall
    clock of Python does.
    """
    parameters = read_metrics(server_timing).get(SILENT_INFERENCE_METRIC)
    if parameters is None:
        return None
    return SilentInference(
        started_at=float(parameters["started-at"]) / 1000,
        seconds=float(parameters["dur"]) / 1000,
        failed=parameters.get("desc") == f'"{FAILED_DESCRIPTION}"',
        memory=MemoryCounters(
            **{
                counter: int(parameters[parameter]) if parameter in parameters else None
                for parameter, counter in MEMORY_PARAMETERS.items()
            }
        ),
    )


def ended_at(inference: SilentInference) -> float:
    return inference.started_at + inference.seconds


def wait_for_log(logs: Any, text: str) -> None:
    """Waits until the server has logged a line that holds the text, which assertLogs collects."""
    deadline = time.monotonic() + TIMEOUT_SECONDS
    while not any(text in line for line in logs.output):
        if time.monotonic() > deadline:
            raise AssertionError(f"the server did not log {text!r}: {logs.output!r}")
        time.sleep(0.01)


if __name__ == "__main__":
    unittest.main()
