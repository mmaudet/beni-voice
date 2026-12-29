"""The API over HTTP, with a fake engine: what a transcription tells of the silent inferences.

The server runs on a free port of the loopback interface, as the service does, and the tests are
its clients. They time what they send against the wall clock, which the service shares with them.
"""

import http.client
import json
import threading
import time
import unittest
from dataclasses import dataclass

from beni_transcription.engine import Engine, Transcript
from beni_transcription.server import (
    HOST,
    POLL_SECONDS,
    SERVER_TIMING_HEADER,
    TRANSCRIPTIONS_PATH,
    WARM_PATH,
    TranscriptionServer,
)

BOUNDARY = "beni-test-boundary"
# How long a test waits for the server, which it never does when all goes well.
TIMEOUT_SECONDS = 10
# How long a fake silent inference lasts, unless the test holds it.
INFERENCE_SECONDS = 0.02
# A pause that puts two moments of a test far enough apart for the time that the header gives, to a
# tenth of a millisecond, to tell which came first.
PAUSE_SECONDS = 0.05


class FakeEngine(Engine):
    """Transcribes "bonjour", whatever it hears. Its silent inferences are told apart by events."""

    def __init__(self) -> None:
        # The real engine loads a model here.
        self.inferences = 0
        self.inference_began = threading.Event()
        self.inference_ended = threading.Event()
        # When set, a silent inference lasts until the test sets inference_may_end.
        self.hold_inferences = False
        self.inference_may_end = threading.Event()

    def transcribe(self, audio: bytes, language: str | None) -> Transcript:
        return Transcript(text="bonjour", audio_seconds=1.0, decode_ms=1, inference_ms=1)

    def infer_silence(self, seconds: float) -> None:
        self.inferences += 1
        self.inference_began.set()
        if self.hold_inferences:
            self.inference_may_end.wait(TIMEOUT_SECONDS)
        else:
            time.sleep(INFERENCE_SECONDS)
        self.inference_ended.set()


@dataclass(frozen=True)
class Answer:
    status: int
    body: object
    server_timing: str | None


@dataclass(frozen=True)
class TimedInference:
    """A silent inference as a response tells of it, in seconds."""

    started_at: float
    seconds: float

    @property
    def ended_at(self) -> float:
        return self.started_at + self.seconds


class SilentInferenceTellingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = FakeEngine()
        self.server = TranscriptionServer(self.engine, 0)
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
        self.assertEqual(self.engine.inferences, 0)

    def test_tells_the_silent_inference_that_a_request_came_during(self) -> None:
        self.engine.hold_inferences = True
        self._open_warm_period()
        self.assertTrue(self.engine.inference_began.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        # The server is busy with the silent inference, so the request waits to be taken.
        sent_at = time.time()
        connection = self._send_transcription()
        time.sleep(PAUSE_SECONDS)
        self.engine.inference_may_end.set()

        answer = read_answer(connection)

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(inference)
        assert inference is not None
        # It began before the request was sent, and the test held it for the two pauses at least,
        # the second of them after the request.
        self.assertLessEqual(inference.started_at, sent_at)
        self.assertGreaterEqual(inference.ended_at, sent_at + PAUSE_SECONDS / 2)
        self.assertGreaterEqual(inference.seconds, 2 * PAUSE_SECONDS - 0.01)

    def test_tells_the_silent_inference_that_a_request_came_after(self) -> None:
        self._open_warm_period()
        self.assertTrue(self.engine.inference_ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)
        sent_at = time.time()

        answer = read_answer(self._send_transcription())

        inference = read_silent_inference(answer.server_timing)
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.body, {"text": "bonjour"})
        self.assertIsNotNone(inference)
        assert inference is not None
        self.assertLessEqual(inference.ended_at, sent_at)
        # In seconds: the header gives milliseconds.
        self.assertGreaterEqual(inference.seconds, INFERENCE_SECONDS)
        self.assertLess(inference.seconds, TIMEOUT_SECONDS)

    def test_tells_of_none_to_the_next_request_once_a_transcription_ended_the_warm_period(
        self,
    ) -> None:
        self._open_warm_period()
        self.assertTrue(self.engine.inference_ended.wait(TIMEOUT_SECONDS))
        time.sleep(PAUSE_SECONDS)

        first = read_answer(self._send_transcription())
        second = read_answer(self._send_transcription())

        self.assertIsNotNone(first.server_timing)
        self.assertIsNone(second.server_timing)

    def _stop_server(self, thread: threading.Thread) -> None:
        self.engine.inference_may_end.set()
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


def make_form() -> bytes:
    """A form with a file that the fake engine does not read."""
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


def read_silent_inference(server_timing: str | None) -> TimedInference | None:
    """What the header tells of a silent inference, or None when it tells of none.

    The header gives milliseconds, and the start since the epoch: this gives seconds, as the wall
    clock of Python does.
    """
    if server_timing is None:
        return None
    metric, *parameters = server_timing.split(";")
    if metric != "silent-inference":
        raise AssertionError(f"the header tells of {metric!r}, not of a silent inference")
    values = {name: value for name, _, value in (part.partition("=") for part in parameters)}
    return TimedInference(
        started_at=float(values["started-at"]) / 1000, seconds=float(values["dur"]) / 1000
    )


if __name__ == "__main__":
    unittest.main()
