"""Speech-to-text with parakeet-mlx, run locally on Apple silicon."""

import io
import logging
import subprocess
import time
import wave
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

import mlx.core as mx
import numpy as np
import numpy.typing as npt
from huggingface_hub import hf_hub_download
from huggingface_hub.errors import LocalEntryNotFoundError
from parakeet_mlx import AlignedResult, BaseParakeet, from_pretrained
from parakeet_mlx.audio import get_logmel

from beni_transcription.mlx_settings import BYTES_PER_GIB, describe_residency_refresh
from beni_transcription.primer import Primer, render_primers

MODEL_ID = "mlx-community/parakeet-tdt-0.6b-v3"
# Pinned, so that a change to the model upstream cannot change transcriptions unnoticed.
MODEL_REVISION = "ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15"
MODEL_FILES = ("config.json", "model.safetensors")
# Push-to-talk turns are short. Past two minutes parakeet-mlx's own command line splits audio into
# chunks; this service rejects such audio instead.
MAX_AUDIO_SECONDS = 120
# A clip this short cannot hold a word, and the model fails on clips of a few samples.
MIN_SPEECH_SECONDS = 0.1

# MLX keeps the buffers that it frees, to hand them out again, up to a cache limit that is by
# default as high as its memory limit: 22.8 GiB on a Mac of 24 GiB. Measured on 2026-12-18 in a
# process that ran the engine alone, with MLX's counters: with the default limit, loading the model
# left 2.7 GiB of buffers there, most of which no inference used again, and a warm period's
# silences and four questions grew the cache to 3.3 GiB, for a physical footprint of 4.7 GiB as
# vmmap reads it. An inference allocates beyond the weights 0.70 GiB for a silence of 0.25 s, 0.78
# to 0.91 GiB for a question of 2 to 9 s, 1.12 GiB for one of 18 s and 1.32 GiB for one of 27 s.
# So 2 GiB can hold the buffers of a warm period's silent inferences together with those of a
# question of 18 s, 1.82 GiB, where 1 GiB cannot hold both. MLX reclaims what goes over the limit
# as it allocates: after questions of growing length up to one of 27 s, the cache held 2 GiB.
CACHE_LIMIT_BYTES = 2 * BYTES_PER_GIB

logger = logging.getLogger(__name__)


class ModelNotDownloadedError(Exception):
    """The model is missing from the local Hugging Face cache."""


class AudioError(Exception):
    """The uploaded file is not audio that the service can transcribe."""


class WiredLimitTooHighError(Exception):
    """The wired limit asked for is above the one that this Mac lets MLX set."""

    def __init__(self, asked_bytes: int, allowed_bytes: int) -> None:
        super().__init__(
            f"{_describe_bytes(asked_bytes)} is more than the {_describe_bytes(allowed_bytes)} "
            "that this Mac lets MLX wire"
        )


@dataclass(frozen=True)
class Transcript:
    text: str
    audio_seconds: float
    decode_ms: int
    inference_ms: int


class Engine:
    """Turns audio into text. Call it from one thread at a time."""

    def __init__(self, model: BaseParakeet, primers: Mapping[str, Primer]) -> None:
        """primers holds the primer of each language that has one, by ISO 639-1 code."""
        self._model = model
        self._sample_rate: int = model.preprocessor_config.sample_rate
        self._primers = primers

    def transcribe(self, audio: bytes, language: str | None) -> Transcript:
        """Transcribes the audio, after the primer of the language if it has one.

        Raises AudioError when the file cannot be decoded, holds no samples or is too long.
        """
        started = time.perf_counter()
        samples = decode_audio(audio, self._sample_rate)
        decoded = time.perf_counter()
        seconds = samples.size / self._sample_rate
        if samples.size == 0:
            raise AudioError("the audio contains no samples")
        if seconds > MAX_AUDIO_SECONDS:
            raise AudioError(f"the audio lasts {seconds:.0f} s; the limit is {MAX_AUDIO_SECONDS} s")
        primer = None if language is None else self._primers.get(language)
        if seconds < MIN_SPEECH_SECONDS:
            text = ""
        elif primer is None:
            text = self._infer(samples)
        else:
            text = primer.strip(self._generate(primer.precede(samples)).tokens)
        finished = time.perf_counter()
        return Transcript(
            text=text,
            audio_seconds=seconds,
            decode_ms=_milliseconds(decoded - started),
            inference_ms=_milliseconds(finished - decoded),
        )

    def warm_up(self) -> None:
        """Transcribes one second of silence, so that the first real request is already fast."""
        self.infer_silence(1.0)

    def infer_silence(self, seconds: float) -> None:
        """Transcribes a silence, which leaves the GPU fast for the next request."""
        self._infer(np.zeros(round(self._sample_rate * seconds), dtype=np.int16))

    def _infer(self, samples: npt.NDArray[np.int16]) -> str:
        text: str = self._generate(samples).text
        return text.strip()

    def _generate(self, samples: npt.NDArray[np.int16]) -> AlignedResult:
        audio = mx.array(samples).astype(mx.float32) / 32768.0
        mel = get_logmel(audio, self._model.preprocessor_config)
        return self._model.generate(mel)[0]


def load_engine(wired_limit_bytes: int = 0) -> Engine:
    """Loads the model offline from the local Hugging Face cache, renders the primers, warms up.

    MLX's cache is capped before the model loads, and emptied of what loading left in it once the
    model is warm. A wired limit above 0 is set before the model loads too, so that MLX keeps
    resident the memory that it allocates for the model; 0 sets none, as MLX does by default.

    MLX reads its residency refresh from the environment as its device starts, which is as mlx.core
    is imported, so it is too late to set it here: the caller does, before it imports this module.
    The log tells, with the wired limit, what the environment holds for it.

    HF_HUB_OFFLINE is the caller's to set in the same way, as huggingface_hub reads it as it is
    imported: with it set, loading sends no request to the Hub (hub_settings.py).

    Raises WiredLimitTooHighError, before it sets or loads anything, when this Mac does not allow
    the wired limit.
    """
    wired_limit = _set_wired_limit(wired_limit_bytes)
    mx.set_cache_limit(CACHE_LIMIT_BYTES)
    # Given a directory, from_pretrained reads local files; given a model id, it would query the
    # Hugging Face Hub on every start.
    model = from_pretrained(str(_cached_model_dir()))
    engine = Engine(model, render_primers(model.preprocessor_config.sample_rate))
    engine.warm_up()
    mx.clear_cache()
    # What a wired limit has to hold for the model to stay resident, which the log tells.
    logger.info(
        "MLX holds %s of active memory once the model is warm, with %s",
        _describe_bytes(mx.get_active_memory()),
        wired_limit,
    )
    return engine


def download_model() -> None:
    """Fetches the model into the local Hugging Face cache."""
    for name in MODEL_FILES:
        hf_hub_download(MODEL_ID, name, revision=MODEL_REVISION)


def _set_wired_limit(wired_limit_bytes: int) -> str:
    """Sets MLX's wired limit when one is asked for, and words it for the log.

    A limit above 0 is checked against what this Mac lets MLX wire, set and logged, with what the
    environment holds for the residency refresh, and reads "a wired limit of <size>". 0 sets none
    and reads "no wired limit".

    Raises WiredLimitTooHighError, before it sets anything, when this Mac does not allow the limit.
    """
    if wired_limit_bytes <= 0:
        return "no wired limit"
    allowed_bytes = _largest_wired_limit_bytes()
    if wired_limit_bytes > allowed_bytes:
        raise WiredLimitTooHighError(wired_limit_bytes, allowed_bytes)
    mx.set_wired_limit(wired_limit_bytes)
    logger.info(
        "MLX wired limit set to %s, of the %s that this Mac allows, with %s",
        _describe_bytes(wired_limit_bytes),
        _describe_bytes(allowed_bytes),
        describe_residency_refresh(),
    )
    return f"a wired limit of {_describe_bytes(wired_limit_bytes)}"


def _largest_wired_limit_bytes() -> int:
    """The most that this Mac lets MLX wire: the device's maximum recommended working set size."""
    return int(mx.device_info()["max_recommended_working_set_size"])


def _describe_bytes(size: int) -> str:
    return f"{size / BYTES_PER_GIB:.2f} GiB ({size} bytes)"


def _cached_model_dir() -> Path:
    # local_files_only keeps the model's files local, and no more: hf_hub_download builds its
    # request headers before it looks at it, and that may fetch the Hub's registry of agent
    # harnesses. The caller of load_engine sets HF_HUB_OFFLINE to stop that (hub_settings.py).
    try:
        paths = [
            Path(hf_hub_download(MODEL_ID, name, revision=MODEL_REVISION, local_files_only=True))
            for name in MODEL_FILES
        ]
    except LocalEntryNotFoundError as error:
        raise ModelNotDownloadedError(MODEL_ID) from error
    return paths[0].parent


def decode_audio(audio: bytes, sample_rate: int) -> npt.NDArray[np.int16]:
    """Decodes any format ffmpeg reads to mono 16-bit PCM at the model's rate, through pipes.

    Raises AudioError when ffmpeg cannot decode it.
    """
    samples = _read_model_ready_wav(audio, sample_rate)
    if samples is not None:
        return samples
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-i", "pipe:0",
        "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", str(sample_rate),
        "pipe:1",
    ]  # fmt: skip
    try:
        completed = subprocess.run(command, input=audio, capture_output=True, check=True)
    except subprocess.CalledProcessError as error:
        raise AudioError("the file is not audio that ffmpeg can decode") from error
    return np.frombuffer(completed.stdout, dtype=np.int16)


def _read_model_ready_wav(audio: bytes, sample_rate: int) -> npt.NDArray[np.int16] | None:
    """Reads a whole WAV of mono 16-bit PCM at the model's rate, as beni-voice records it.

    Starting ffmpeg costs about 0.1 s, a third of the latency budget of a question. Anything else
    returns None, for ffmpeg: other formats, and a WAV whose data does not match its declared
    size, such as a streamed WAV that declares none.
    """
    try:
        with wave.open(io.BytesIO(audio)) as wav:
            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, sample_rate):
                return None
            declared_bytes = wav.getnframes() * 2
            frames = wav.readframes(wav.getnframes())
    except wave.Error, EOFError:
        return None
    if declared_bytes == 0 or len(frames) != declared_bytes:
        return None
    return np.frombuffer(frames, dtype=np.int16)


def _milliseconds(seconds: float) -> int:
    return round(seconds * 1000)
