"""The API over HTTP, on an engine that does nothing: what a transcription tells of the silent
inferences.

The server runs on a free port of the loopback interface, as the service does, and the tests are
its clients. They time what they send against the wall clock, which the service shares with them.
"""

import http.client
import json
import threading
import time
import unittest
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, cast
from unittest import mock

from parakeet_mlx import BaseParakeet

from beni_transcription import warm_period
from beni_transcription.engine import AudioError, Engine, Transcript
from beni_transcription.server import (
    FAILED_DESCRIPTION,
    HOST,
    POLL_SECONDS,
    SERVER_TIMING_HEADER,
    SILENT_INFERENCE_METRIC,
    TRANSCRIPTIONS_PATH,
    WARM_PATH,
    TranscriptionServer,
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
TRANSCRIPT = Transcript(text="bonjour", audio_seconds=1.0, decode_ms=1, inference_ms=1)


class SilentInferences:
    """What the engine's silent inferences do in a test, and the events that tell where they are."""

    def __init__(self) -> None:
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
        self.ended.set()
        if self.failure is not None:
            raise self.failure


@dataclass(frozen=True)
class Answer:
    status: int
    body: object
    server_timing: str | None


class SilentInferenceTellingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.silent_inferences = SilentInferences()
        engine = make_engine()
        self.transcribe = self._patch(engine, "transcribe", return_value=TRANSCRIPT)
        self.infer_silence = self._patch(
            engine, "infer_silence", side_effect=self.silent_inferences
        )
        self.server = TranscriptionServer(engine, 0)
        self.port: int = self.server.server_address[1]
        thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": POLL_SECONDS}
        )
        thread.start()
        self.addCleanup(self._stop_server, thread)

    def test_tells_of_no_silent_inference_to_a_request_that_none_preceded(self) -> None:
        answer = read_answer(self._send_transcription())

        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNone(answer.server_timing)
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

        self.assertIsNotNone(first.server_timing)
        self.assertIsNone(second.server_timing)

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
        self.assertIsNotNone(accepted.server_timing)
        # Only one ran, so what the second request is told of is the one that the first waited for.
        self.infer_silence.assert_called_once()

    def _patch(self, engine: Engine, method: str, **behavior: Any) -> mock.MagicMock:
        """Replaces a method of the engine until the end of the test, and returns the mock."""
        patch = mock.patch.object(engine, method, **behavior)
        self.addCleanup(patch.stop)
        return cast(mock.MagicMock, patch.start())

    def _stop_server(self, thread: threading.Thread) -> None:
        self.silent_inferences.may_end.set()
        self.server.shutdown()
        thread.join()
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
        """Sends a request while the server is busy with a silent inference that the test holds.

        Returns the time at which the request was sent, and its connection. The silent inference
        began before that time and goes on for a pause after it, and the test lets it end.
        """
        self.silent_inferences.hold = True
        self._open_warm_period()
        self.assertTrue(self.silent_inferences.began.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        # The server is busy with the silent inference, so the request waits to be taken.
        sent_at = time.time()
        connection = self._send_transcription()
        time.sleep(PAUSE_SECONDS)
        return sent_at, connection

    def _send_transcription(self) -> http.client.HTTPConnection:
        """Sends a request and returns its connection, which the answer comes back on."""
        connection = http.client.HTTPConnection(HOST, self.port, timeout=TIMEOUT_SECONDS)
        connection.request(
            "POST",
            TRANSCRIPTIONS_PATH,
            body=make_form(),
            headers={"Content-Type": f"multipart/form-data; boundary={BOUNDARY}"},
        )
        return connection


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


def read_answer(connection: http.client.HTTPConnection) -> Answer:
    response = connection.getresponse()
    body: object = json.loads(response.read())
    server_timing = response.getheader(SERVER_TIMING_HEADER)
    connection.close()
    return Answer(response.status, body, server_timing)


def read_silent_inference(server_timing: str | None) -> SilentInference | None:
    """What the header tells of a silent inference, or None when it tells of none.

    The header gives milliseconds, and the start since the epoch: this gives seconds, as the wall
    clock of Python does.
    """
    if server_timing is None:
        return None
    metric, *parameters = server_timing.split(";")
    if metric != SILENT_INFERENCE_METRIC:
        raise AssertionError(f"the header tells of {metric!r}, not of a silent inference")
    values = {name: value for name, _, value in (part.partition("=") for part in parameters)}
    return SilentInference(
        started_at=float(values["started-at"]) / 1000,
        seconds=float(values["dur"]) / 1000,
        failed=values.get("desc") == f'"{FAILED_DESCRIPTION}"',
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
