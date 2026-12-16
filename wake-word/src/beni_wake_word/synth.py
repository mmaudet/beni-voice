"""Synthesis of the planned clips on this Mac: macOS `say` and the Piper voices, nothing else.

No text and no audio leaves the Mac, and no key is needed. Clips are 16 kHz mono 16-bit WAV files,
each with a row in the manifest that says where its phrase starts and ends.

The engines are told apart in one place, `Renderer.synthesize`, which turns the pace and the
variation that the plan asks for into the knobs of the engine.
"""

from __future__ import annotations

import json
import multiprocessing
import subprocess
import tempfile
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime
import soundfile as sf
import soxr
from piper_tts import PiperVoice, SynthesisConfig
from piper_tts.config import PiperConfig

from beni_wake_word.clips import (
    SAMPLE_RATE,
    ClipRow,
    append_row,
    clip_path,
    manifest_path,
    read_manifest,
)
from beni_wake_word.downloads import Log, PiperFiles
from beni_wake_word.plan import Job, Part
from beni_wake_word.voices import ENGINES, Voice

SAY_TIMEOUT_SECONDS = 45
# What `say` speaks at when it is given no rate: a pace of 1 stands for it.
SAY_RATE = 175
PIPER_THREADS = 1
PIPER_VOICES_KEPT = 2
# The noise knobs of Piper at a variation of 0 and of 1.
PIPER_NOISE_SCALE = (0.5, 0.9)
PIPER_NOISE_W = (0.5, 1.0)
SPEECH_FLOOR_DB = -38.0
EDGE_MARGIN_MS = 30
PEAK = 0.5
# Below this peak, a clip is silence: a voice that is listed but not installed makes some.
SILENT_PEAK = 0.005
PROGRESS_SECONDS = 30
POOL_CHUNK = 8


def speech_bounds(samples: np.ndarray) -> tuple[int, int]:
    """The first and last sample of the speech: 10 ms frames within the floor of the loudest."""
    frame = SAMPLE_RATE // 100
    count = len(samples) // frame
    if count == 0:
        return 0, len(samples)
    rms = np.sqrt((samples[: count * frame].reshape(count, frame) ** 2).mean(axis=1))
    threshold = max(float(rms.max()) * 10 ** (SPEECH_FLOOR_DB / 20), 1e-4)
    loud = np.flatnonzero(rms >= threshold)
    if len(loud) == 0:
        return 0, len(samples)
    return int(loud[0]) * frame, (int(loud[-1]) + 1) * frame


def is_silent(samples: np.ndarray) -> bool:
    """Whether a voice made no sound."""
    return len(samples) == 0 or float(np.abs(samples).max()) < SILENT_PEAK


def say_rate(pace: float) -> int | None:
    """The words per minute for `say` at a pace. None leaves the voice at its own speed."""
    return None if pace == 1.0 else round(SAY_RATE * pace)


def synthesize_say(name: str, part: Part, tmp_dir: Path, timeout: float) -> np.ndarray:
    """What `say` says for the text, at 16 kHz. The voice's name goes whole, as it is listed."""
    with tempfile.TemporaryDirectory(dir=tmp_dir) as folder:
        output = Path(folder) / "speech.wav"
        command = ["say", "-v", name]
        rate = say_rate(part.pace)
        if rate is not None:
            command += ["-r", str(rate)]
        command += ["--file-format=WAVE", "--data-format=LEI16@16000", "-o", str(output), "-f", "-"]
        try:
            subprocess.run(
                command,
                input=part.text.encode("utf-8"),
                check=True,
                capture_output=True,
                timeout=timeout,
            )
        except subprocess.CalledProcessError as error:
            detail = error.stderr.decode("utf-8", "replace").strip()
            raise RuntimeError(f"say failed with {name}: {detail}") from error
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"say did not finish in {timeout:g} s with {name}") from None
        samples, rate_hz = sf.read(output, dtype="float32")
    if rate_hz != SAMPLE_RATE:
        samples = soxr.resample(samples, rate_hz, SAMPLE_RATE)
    return np.asarray(samples, dtype=np.float32)


def load_piper_voice(files: PiperFiles) -> PiperVoice:
    """A Piper voice that runs on few threads, so that several processes share the Mac."""
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = PIPER_THREADS
    options.inter_op_num_threads = 1
    config = json.loads(files.config.read_text(encoding="utf-8"))
    session = onnxruntime.InferenceSession(
        str(files.model), sess_options=options, providers=["CPUExecutionProvider"]
    )
    return PiperVoice(session=session, config=PiperConfig.from_dict(config))


def _between(bounds: tuple[float, float], share: float) -> float:
    low, high = bounds
    return low + (high - low) * share


def _silence(milliseconds: int) -> np.ndarray:
    return np.zeros(SAMPLE_RATE * milliseconds // 1000, dtype=np.float32)


def join(
    pieces: Sequence[np.ndarray], lead_ms: int, gaps_ms: Sequence[int], trail_ms: int
) -> tuple[np.ndarray, list[int], list[int]]:
    """The pieces in a row, after a lead of silence, with a gap between them, and a trail after.

    Also the sample where each piece starts and where it ends.
    """
    out = [_silence(lead_ms)]
    position = len(out[0])
    starts: list[int] = []
    ends: list[int] = []
    for index, piece in enumerate(pieces):
        starts.append(position)
        out.append(piece)
        position += len(piece)
        ends.append(position)
        if index < len(gaps_ms):
            gap = _silence(gaps_ms[index])
            out.append(gap)
            position += len(gap)
    out.append(_silence(trail_ms))
    return np.concatenate(out), starts, ends


class Renderer:
    """Makes the clips of the jobs in one process, keeping the last Piper voices it loaded."""

    def __init__(
        self, piper_files: Mapping[str, PiperFiles], work_dir: Path, tmp_dir: Path
    ) -> None:
        self.piper_files = piper_files
        self.work_dir = work_dir
        self.tmp_dir = tmp_dir
        self._piper: dict[str, PiperVoice] = {}

    def _piper_voice(self, name: str) -> PiperVoice:
        if name not in self._piper:
            if len(self._piper) >= PIPER_VOICES_KEPT:
                self._piper.pop(next(iter(self._piper)))
            self._piper[name] = load_piper_voice(self.piper_files[name])
        return self._piper[name]

    def synthesize(self, voice: Voice, part: Part) -> np.ndarray:
        """What the voice says for the part: the one place that tells the engines apart."""
        match voice.engine:
            case "say":
                return synthesize_say(voice.name, part, self.tmp_dir, SAY_TIMEOUT_SECONDS)
            case "piper":
                return self._synthesize_piper(voice, part)

    def _synthesize_piper(self, voice: Voice, part: Part) -> np.ndarray:
        config = SynthesisConfig(
            speaker_id=voice.speaker,
            length_scale=1 / part.pace,
            noise_scale=_between(PIPER_NOISE_SCALE, part.variation),
            noise_w_scale=_between(PIPER_NOISE_W, part.variation),
        )
        chunks = list(self._piper_voice(voice.name).synthesize(part.text, syn_config=config))
        if not chunks:
            raise RuntimeError(f"Piper made no audio for {voice.voice_id}")
        audio = np.concatenate(
            [np.frombuffer(chunk.audio_int16_bytes, dtype=np.int16) for chunk in chunks]
        )
        resampled: np.ndarray = soxr.resample(
            audio.astype(np.float32) / 32768.0, chunks[0].sample_rate, SAMPLE_RATE
        )
        return resampled

    def _speech(self, voice: Voice, part: Part) -> np.ndarray:
        """What the voice says for the part, cut to its speech with a margin of silence."""
        samples = self.synthesize(voice, part)
        if is_silent(samples):
            raise RuntimeError(f"{voice.voice_id} made silence for {part.text!r}")
        first, last = speech_bounds(samples)
        margin = SAMPLE_RATE * EDGE_MARGIN_MS // 1000
        return samples[max(0, first - margin) : min(len(samples), last + margin)]

    def render(self, job: Job) -> ClipRow:
        """Say the parts, trim each to its speech, join them with their gaps, write the clip."""
        pieces = [self._speech(job.voice, part) for part in job.parts]
        clip, starts, ends = join(pieces, job.lead_ms, job.gaps_ms, job.trail_ms)
        clip *= PEAK / float(np.abs(clip).max())
        first_part, last_part = job.phrase
        row = ClipRow.of(
            job,
            duration_s=round(len(clip) / SAMPLE_RATE, 4),
            phrase_start_s=round(starts[first_part] / SAMPLE_RATE, 4),
            phrase_end_s=round(ends[last_part] / SAMPLE_RATE, 4),
        )
        target = clip_path(self.work_dir, row)
        target.parent.mkdir(parents=True, exist_ok=True)
        sf.write(target, clip, SAMPLE_RATE, subtype="PCM_16")
        return row


@dataclass(frozen=True)
class ClipMade:
    row: ClipRow


@dataclass(frozen=True)
class ClipFailed:
    job_id: str
    reason: str


_renderer: Renderer | None = None


def _start_worker(piper_files: Mapping[str, PiperFiles], work_dir: Path, tmp_dir: Path) -> None:
    global _renderer
    _renderer = Renderer(piper_files, work_dir, tmp_dir)


def _make_clip(job: Job) -> ClipMade | ClipFailed:
    """The row of a made clip, or why it could not be made: one clip never stops the others."""
    if _renderer is None:
        return ClipFailed(job.id, "the worker did not start")
    try:
        return ClipMade(_renderer.render(job))
    except Exception as error:
        return ClipFailed(job.id, f"{type(error).__name__}: {error}"[:300])


@dataclass(frozen=True)
class WriteStats:
    made: int
    failed: int
    skipped: int
    seconds: float


def write_clips(
    jobs: Sequence[Job],
    work_dir: Path,
    piper_files: Mapping[str, PiperFiles],
    processes: int,
    log: Log,
) -> WriteStats:
    """Write the clips that the manifests do not have yet: those of `say`, then those of Piper."""
    started = time.monotonic()
    tmp_dir = work_dir / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    done = {
        name: set(read_manifest(manifest_path(work_dir, name)))
        for name in {job.set_name for job in jobs}
    }
    made = failed = skipped = 0
    for engine in ENGINES:
        engine_jobs = [job for job in jobs if job.voice.engine == engine]
        todo = [job for job in engine_jobs if job.id not in done[job.set_name]]
        skipped += len(engine_jobs) - len(todo)
        # Jobs of one Piper voice go together, so that a worker keeps loading the same model.
        todo.sort(key=lambda job: (job.voice.name, job.voice.speaker or 0, job.id))
        if not todo:
            continue
        log(f"{engine}: making {len(todo)} clips on {processes} processes")
        context = multiprocessing.get_context("spawn")
        last_report = time.monotonic()
        with context.Pool(processes, _start_worker, (piper_files, work_dir, tmp_dir)) as pool:
            for count, result in enumerate(pool.imap_unordered(_make_clip, todo, POOL_CHUNK), 1):
                match result:
                    case ClipMade(row):
                        append_row(manifest_path(work_dir, row.set_name), row)
                        made += 1
                    case ClipFailed(job_id, reason):
                        failed += 1
                        log(f"{engine}: {job_id} failed: {reason}")
                if time.monotonic() - last_report > PROGRESS_SECONDS:
                    log(f"{engine}: {count} of {len(todo)} clips")
                    last_report = time.monotonic()
    return WriteStats(made, failed, skipped, time.monotonic() - started)
