"""HTTP API of the transcription service, bound to the loopback interface only."""

import json
import logging
import socket
from collections.abc import Mapping
from functools import partial
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import BaseServer
from urllib.parse import urlsplit

from beni_transcription.engine import MODEL_ID, AudioError, Engine, Transcript
from beni_transcription.form import FormError, parse_multipart_form
from beni_transcription.warm_period import WARM_PERIOD_SECONDS, SilentInference, WarmPeriod

HOST = "127.0.0.1"
HEALTH_PATH = "/health"
TRANSCRIPTIONS_PATH = "/v1/audio/transcriptions"
WARM_PATH = "/warm"
# How long the server waits for a request before it checks whether a silent inference is due.
POLL_SECONDS = 0.1
# What a transcription tells of the silent inference that it may have waited for. The service takes
# one request at a time and runs its silent inferences between requests, so a request that comes
# during one is taken only once it is over, and the service cannot see when the request came. The
# client knows when it sent it. So a response tells of the last silent inference that ran before
# the request, when it began and how long it lasted, and the client works out how much of it came
# after the request was sent. That is the whole of it when the request waited for it, and none of it
# when it was over before the request was sent, as it is for one that ran in a warm period that
# ended at its time limit, so the figures need no case for that.
#
# A silent inference that failed is told of too, with desc="failed", whichever way its period ended:
# it is the slow ones that matter, and a silent inference that is slow may well fail in the end. A
# response tells of each silent inference once, and of none when none ran since the last one told.
#
# The start is a time of the wall clock, in milliseconds since the epoch, as the service and its
# client run on one Mac and share that clock to the millisecond, where the monotonic clocks of two
# processes have no common origin. The duration is measured on the monotonic clock. Server-Timing
# is the header for what a server spent on a request, so any other client ignores it, and its
# grammar leaves room for a parameter of our own, started-at. The body stays what OpenAI's API
# answers.
SERVER_TIMING_HEADER = "Server-Timing"
SILENT_INFERENCE_METRIC = "silent-inference"
FAILED_DESCRIPTION = "failed"
# The upload limit of OpenAI's transcription API, far above any spoken question.
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
# The 25 languages of parakeet-tdt-0.6b-v3, from its model card. The model detects the spoken
# language by itself: a requested language is checked against this list, and steers the model
# only through the primer of that language, if it has one.
SUPPORTED_LANGUAGES = frozenset(
    {"bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "hr", "hu", "it"}
    | {"lt", "lv", "mt", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "uk"}
)

logger = logging.getLogger(__name__)


class RequestError(Exception):
    """A request the service refuses, with the HTTP status and the message sent back."""

    def __init__(self, status: HTTPStatus, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def format_silent_inference(inference: SilentInference) -> str:
    """The Server-Timing metric of a silent inference, in milliseconds to a tenth."""
    metric = (
        f"{SILENT_INFERENCE_METRIC};dur={inference.seconds * 1000:.1f}"
        f";started-at={inference.started_at * 1000:.1f}"
    )
    return f'{metric};desc="{FAILED_DESCRIPTION}"' if inference.failed else metric


class TranscriptionHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "beni-transcription"
    # A client that stalls mid-request must not hold the single-threaded server for long.
    timeout = 30

    def __init__(
        self,
        request: socket.socket,
        client_address: tuple[str, int],
        server: BaseServer,
        *,
        engine: Engine,
        warm_period: WarmPeriod,
    ) -> None:
        self._engine = engine
        self._warm_period = warm_period
        super().__init__(request, client_address, server)

    def do_GET(self) -> None:
        if self._route() == HEALTH_PATH:
            self._send_json(HTTPStatus.OK, {"status": "ok", "model": MODEL_ID})
        else:
            self._send_json_error(HTTPStatus.NOT_FOUND, "not found")

    def do_POST(self) -> None:
        if self._route() == WARM_PATH:
            self._warm_period.open()
            self._send_json(HTTPStatus.OK, {"status": "warm", "seconds": WARM_PERIOD_SECONDS})
            return
        if self._route() != TRANSCRIPTIONS_PATH:
            self._send_json_error(HTTPStatus.NOT_FOUND, "not found")
            return
        try:
            transcript = self._transcribe(self._read_form())
        except RequestError as error:
            logger.info("rejected status=%d reason=%s", error.status, error.message)
            self._send_json_error(error.status, error.message)
            return
        except Exception:
            logger.exception("transcription failed")
            self._send_json_error(HTTPStatus.INTERNAL_SERVER_ERROR, "transcription failed")
            return
        logger.info(
            "transcribed audio_s=%.2f decode_ms=%d inference_ms=%d",
            transcript.audio_seconds,
            transcript.decode_ms,
            transcript.inference_ms,
        )
        # Only a response that carries a transcript takes it: a request that is refused leaves it
        # for the next one.
        silent_inference = self._warm_period.take_last_inference()
        timing = (
            {}
            if silent_inference is None
            else {SERVER_TIMING_HEADER: format_silent_inference(silent_inference)}
        )
        self._send_json(HTTPStatus.OK, {"text": transcript.text}, timing)

    def log_message(self, format: str, *args: object) -> None:
        logger.info("%s %s", self.address_string(), format % args)

    def _read_form(self) -> dict[str, bytes]:
        length = self.headers.get("Content-Length")
        if length is None:
            raise RequestError(HTTPStatus.LENGTH_REQUIRED, "a Content-Length header is required")
        if not length.isdigit():
            raise RequestError(HTTPStatus.BAD_REQUEST, "the Content-Length header is invalid")
        if int(length) > MAX_UPLOAD_BYTES:
            raise RequestError(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                f"uploads are limited to {MAX_UPLOAD_BYTES // 2**20} MiB",
            )
        body = self.rfile.read(int(length))
        try:
            return parse_multipart_form(self.headers.get("Content-Type"), body)
        except FormError as error:
            raise RequestError(HTTPStatus.BAD_REQUEST, str(error)) from error

    def _transcribe(self, form: Mapping[str, bytes]) -> Transcript:
        audio = form.get("file")
        if audio is None:
            raise RequestError(HTTPStatus.BAD_REQUEST, "the form needs a file field with the audio")
        if not audio:
            raise RequestError(HTTPStatus.BAD_REQUEST, "the uploaded file is empty")
        language = form.get("language", b"").decode("utf-8", "replace").strip()
        # Accept "FR" or "fr-FR" as well as the ISO 639-1 code "fr" that OpenAI documents.
        primary_language = language.lower().replace("_", "-").partition("-")[0]
        if primary_language and primary_language not in SUPPORTED_LANGUAGES:
            raise RequestError(
                HTTPStatus.BAD_REQUEST, f"the model does not know language {language!r}"
            )
        response_format = form.get("response_format", b"json").decode("utf-8", "replace")
        if response_format != "json":
            raise RequestError(HTTPStatus.BAD_REQUEST, "only the json response format is supported")
        self._warm_period.end("a transcription request")
        try:
            return self._engine.transcribe(audio, primary_language or None)
        except AudioError as error:
            raise RequestError(HTTPStatus.BAD_REQUEST, str(error)) from error

    def _route(self) -> str:
        return urlsplit(self.path).path

    def _send_json_error(self, status: HTTPStatus, message: str) -> None:
        self._send_json(status, {"error": {"message": message}})

    def _send_json(
        self,
        status: HTTPStatus,
        payload: Mapping[str, object],
        headers: Mapping[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        # The server handles one connection at a time, so an idle kept-alive client would block
        # every other request.
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True


class TranscriptionServer(HTTPServer):
    """Serves the API one request at a time, and runs the silent inferences between requests."""

    def __init__(self, engine: Engine, port: int) -> None:
        self._warm_period = WarmPeriod(engine.infer_silence)
        handler = partial(TranscriptionHandler, engine=engine, warm_period=self._warm_period)
        super().__init__((HOST, port), handler)

    def service_actions(self) -> None:
        # serve_forever calls this after each request, and every POLL_SECONDS without one.
        self._warm_period.run_due_inference()


def serve(engine: Engine, port: int) -> None:
    """Serves the API on 127.0.0.1 until interrupted, one request at a time."""
    with TranscriptionServer(engine, port) as server:
        logger.info("listening on http://%s:%d", HOST, port)
        try:
            server.serve_forever(poll_interval=POLL_SECONDS)
        except KeyboardInterrupt:
            logger.info("stopped")
