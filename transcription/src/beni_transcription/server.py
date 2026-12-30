"""HTTP API of the transcription service, bound to the loopback interface only."""

import json
import logging
import socket
import time
from collections.abc import Callable, Mapping
from functools import partial
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import BaseServer
from urllib.parse import urlsplit

from beni_transcription.engine import MODEL_ID, AudioError, Engine, Transcript
from beni_transcription.form import FormError, parse_multipart_form
from beni_transcription.memory import MemoryCounters, read_memory_counters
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
# ended at its time limit, and for an idle one that ended before the request came, so the figures
# need no case for that.
#
# A silent inference that failed is told of too, with desc="failed", whether it ran in a warm
# period, however that ended, or outside one, as an idle inference does: it is the slow ones that
# matter, and a silent inference that is slow may well fail in the end. A response tells of each
# silent inference once, and of none when none ran since the last one told.
#
# The start is a time of the wall clock, in milliseconds since the epoch, as the service and its
# client run on one Mac and share that clock to the millisecond, where the monotonic clocks of two
# processes have no common origin. The duration is measured on the monotonic clock. Server-Timing
# is the header for what a server spent on a request, so any other client ignores it, and its
# grammar leaves room for parameters of our own, started-at among them. The body stays what OpenAI's
# API answers.
#
# A response also tells how much memory came back while the silent inference ran, and while the
# service took the request and transcribed it, since a Mac that is short of memory compresses and
# swaps out what nothing has touched for a while, and the first inference after an idle spell may
# have to read the model back (#226). The silent inference's figures are more parameters of its
# metric, and the request's are those of a metric of its own, transcription. Their names are those
# of the counters of memory.py with dashes. A figure that the system does not give is left out, and
# so is a transcription metric that would hold none.
SERVER_TIMING_HEADER = "Server-Timing"
SILENT_INFERENCE_METRIC = "silent-inference"
TRANSCRIPTION_METRIC = "transcription"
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


def format_memory_parameters(memory: MemoryCounters) -> list[str]:
    """The parameters of a Server-Timing metric for the figures that the system gave."""
    return [f"{name.replace('_', '-')}={value}" for name, value in memory.given().items()]


def format_silent_inference(inference: SilentInference) -> str:
    """The Server-Timing metric of a silent inference, in milliseconds to a tenth."""
    parameters = [
        f"dur={inference.seconds * 1000:.1f}",
        f"started-at={inference.started_at * 1000:.1f}",
        *format_memory_parameters(inference.memory),
    ]
    if inference.failed:
        parameters.append(f'desc="{FAILED_DESCRIPTION}"')
    return ";".join([SILENT_INFERENCE_METRIC, *parameters])


def format_transcription(memory: MemoryCounters) -> str | None:
    """The Server-Timing metric of a transcription, or None when the system gave no figure."""
    parameters = format_memory_parameters(memory)
    return ";".join([TRANSCRIPTION_METRIC, *parameters]) if parameters else None


def make_timing_headers(
    silent_inference: SilentInference | None, memory: MemoryCounters
) -> dict[str, str]:
    """The headers that tell of a transcription: none when there is nothing to tell."""
    metrics = [] if silent_inference is None else [format_silent_inference(silent_inference)]
    transcription = format_transcription(memory)
    if transcription is not None:
        metrics.append(transcription)
    return {SERVER_TIMING_HEADER: ", ".join(metrics)} if metrics else {}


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
        read_memory: Callable[[], MemoryCounters],
    ) -> None:
        self._engine = engine
        self._warm_period = warm_period
        self._read_memory = read_memory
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
        # What came back is counted from the moment the service takes the request to the moment it
        # has transcribed it, as a silent inference's is from its start to its end.
        memory_before = self._read_memory()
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
        memory = self._read_memory().since(memory_before)
        logger.info(
            "transcribed %s",
            " ".join(
                [
                    f"audio_s={transcript.audio_seconds:.2f}",
                    f"decode_ms={transcript.decode_ms}",
                    f"inference_ms={transcript.inference_ms}",
                    *memory.log_fields(),
                ]
            ),
        )
        # Only a response that carries a transcript takes the silent inference: a request that is
        # refused leaves it for the next one.
        silent_inference = self._warm_period.take_last_inference()
        timing_headers = make_timing_headers(silent_inference, memory)
        self._send_json(HTTPStatus.OK, {"text": transcript.text}, timing_headers)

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
        finally:
            # The request touched the model until now, which the idle inferences count from. One
            # that the engine refuses may not have touched it, and then it only delays the next.
            self._warm_period.note_transcription()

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
    """Serves the API one request at a time, and runs the silent inferences between requests.

    A warm period has its silent inferences about every half second. An idle_inference_seconds
    above 0 also has the server run one outside a warm period, once the model has been left alone
    for that many seconds. The clock is the monotonic one that the warm period reads, which a test
    may replace.
    """

    def __init__(
        self,
        engine: Engine,
        port: int,
        read_memory: Callable[[], MemoryCounters] = read_memory_counters,
        idle_inference_seconds: float = 0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._warm_period = WarmPeriod(
            engine.infer_silence,
            clock=clock,
            read_memory=read_memory,
            idle_inference_seconds=idle_inference_seconds,
        )
        handler = partial(
            TranscriptionHandler,
            engine=engine,
            warm_period=self._warm_period,
            read_memory=read_memory,
        )
        super().__init__((HOST, port), handler)
        if idle_inference_seconds > 0:
            logger.info(
                "idle inference about every %g s outside a warm period", idle_inference_seconds
            )

    def service_actions(self) -> None:
        # serve_forever calls this after each request, and every POLL_SECONDS without one.
        self._warm_period.run_due_inference()


def serve(engine: Engine, port: int, idle_inference_seconds: float = 0) -> None:
    """Serves the API on 127.0.0.1 until interrupted, one request at a time.

    An idle_inference_seconds above 0 has it run idle inferences, as TranscriptionServer says.
    """
    with TranscriptionServer(engine, port, idle_inference_seconds=idle_inference_seconds) as server:
        logger.info("listening on http://%s:%d", HOST, port)
        try:
            server.serve_forever(poll_interval=POLL_SECONDS)
        except KeyboardInterrupt:
            logger.info("stopped")
