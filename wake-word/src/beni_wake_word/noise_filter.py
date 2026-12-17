"""The noise that the trainer mixes into the clips, without the speech that it holds.

The trainer mixes noise into every clip: the noise of MUSAN, and the AudioSet part of the noise of
the DNS Challenge. Both are recordings of the world, and some of them hold people talking, when the
recipe means to train on synthetic speech only. So the noise is scanned once, and what holds speech
is left out of the pools that the trainer builds. A clip is left out by the first rule that fits:

- named: two files of MUSAN in which a review of the recipe found clear sentences. They are left
  out whatever the detector says;
- audioset: a clip of the DNS noise to which AudioSet gives a label that is about speech;
- vad: Silero VAD, the model that beni-voice runs, hears speech in the clip.

The rules leave out most of the speech and not all of it: a few words may be left in the noise that
the trainer keeps.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import multiprocessing
import time
from collections import Counter
from collections.abc import Collection, Iterable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol, get_args

import numpy as np
import onnxruntime
import pyarrow.parquet as pq
import soundfile as sf
import soxr

from beni_wake_word import sources
from beni_wake_word.downloads import Downloaded, Log
from beni_wake_word.errors import RecipeError
from beni_wake_word.files import matching_files, replacing
from beni_wake_word.settings import Settings

Rule = Literal["named", "audioset", "vad"]
RULES: tuple[Rule, ...] = get_args(Rule)

SAMPLE_RATE = 16000
# Silero VAD takes 512 samples at a time, 32 ms, after the last 64 samples of the frame before.
FRAME = 512
CONTEXT = 64
STATE_SHAPE = (2, 1, 128)
# The probability from which a frame is speech is the one under which beni-voice calls a frame
# silence. Two frames in a row, 64 ms, are a voice: a click or a bark is one.
VAD_THRESHOLD = 0.35
VAD_FRAMES = 2

# The files of MUSAN, by the name that the trainer gives them, in which a review found sentences.
NAMED_MUSAN_FILES = frozenset(
    {
        "noise/free-sound/noise-free-sound-0001.wav",
        "noise/free-sound/noise-free-sound-0761.wav",
    }
)
# The classes of AudioSet that are about people speaking, by their id in its ontology.
SPEECH_LABELS = {
    "/m/09x0r": "Speech",
    "/m/05zppz": "Male speech, man speaking",
    "/m/02zsn": "Female speech, woman speaking",
    "/m/0ytgt": "Child speech, kid speaking",
    "/m/01h8n0": "Conversation",
    "/m/02qldy": "Narration, monologue",
    "/m/0261r1": "Babbling",
    "/m/0brhx": "Speech synthesizer",
    "/m/07p6fty": "Shout",
    "/m/07q4ntr": "Bellow",
    "/m/07rwj3x": "Whoop",
    "/m/07sr1lc": "Yell",
    "/m/04gy_2": "Battle cry",
    "/t/dd00135": "Children shouting",
    "/m/03qc9zr": "Screaming",
    "/m/02rtxlg": "Whispering",
    "/m/07rkbfh": "Chatter",
    "/m/03qtwd": "Crowd",
    "/m/07qfr4h": "Hubbub, speech noise, speech babble",
}
MUSAN_CHUNK = 4
PROGRESS_SECONDS = 30


class NoiseFilterError(RecipeError):
    """The noise cannot be scanned."""


@dataclass(frozen=True)
class NoiseVerdicts:
    """The noise that is left out, by the name that the trainer gives each clip, and the rule."""

    key: str
    musan_total: int
    dns_total: int
    musan_dropped: dict[str, Rule]
    dns_dropped: dict[str, Rule]

    def to_json(self) -> str:
        return json.dumps(
            {
                "key": self.key,
                "musan": {"total": self.musan_total, "dropped": self.musan_dropped},
                "dns": {"total": self.dns_total, "dropped": self.dns_dropped},
            },
            sort_keys=True,
            indent=1,
        )

    @staticmethod
    def from_json(text: str) -> NoiseVerdicts:
        raw = json.loads(text)
        return NoiseVerdicts(
            key=raw["key"],
            musan_total=int(raw["musan"]["total"]),
            dns_total=int(raw["dns"]["total"]),
            musan_dropped={name: _rule(rule) for name, rule in raw["musan"]["dropped"].items()},
            dns_dropped={name: _rule(rule) for name, rule in raw["dns"]["dropped"].items()},
        )

    def summary(self) -> list[str]:
        """One line for each source: how much was left out, and by which rules."""
        return [
            _summary("MUSAN", "files", self.musan_total, self.musan_dropped),
            _summary("DNS noise", "clips", self.dns_total, self.dns_dropped),
        ]


def _summary(label: str, unit: str, total: int, dropped: dict[str, Rule]) -> str:
    counts = Counter(dropped.values())
    by_rule = ", ".join(f"{rule} {counts[rule]}" for rule in RULES if counts[rule])
    text = f"{label}: {len(dropped)} of {total} {unit} left out"
    return f"{text} ({by_rule})" if by_rule else text


def _rule(name: str) -> Rule:
    for rule in RULES:
        if rule == name:
            return rule
    raise NoiseFilterError(f"{name!r} is not a rule of the noise filter")


def filter_key() -> str:
    """What the verdicts depend on: the noise that was scanned, the model, the labels, the rules."""
    inputs = {
        "musan": sources.MUSAN_NOISE.digest,
        "dns": sources.DNS_NOISE.digest,
        "model": sources.SILERO_VAD.sha256,
        "labels": sources.AUDIOSET_SEGMENTS.sha256,
        "named": sorted(NAMED_MUSAN_FILES),
        "speech_labels": sorted(SPEECH_LABELS),
        "threshold": VAD_THRESHOLD,
        "frames": VAD_FRAMES,
    }
    return hashlib.sha256(json.dumps(inputs, sort_keys=True).encode("utf-8")).hexdigest()


def read_verdicts(path: Path) -> NoiseVerdicts | None:
    """The verdicts in a file, if they were made from these downloads, by these rules.

    None when there is no file, when it is not in this format, and when it is the work of other
    rules or other downloads: the noise is to be scanned again.
    """
    try:
        verdicts = NoiseVerdicts.from_json(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, NoiseFilterError):
        return None
    return verdicts if verdicts.key == filter_key() else None


@dataclass(frozen=True)
class DnsRow:
    """A clip of the DNS noise: the name that the trainer gives it, its AudioSet file, its audio."""

    name: str
    source_file: str
    audio: bytes


def dns_row_groups(root: Path) -> list[tuple[str, int]]:
    """The shards of the DNS noise and their row groups, which the scan shares between processes."""
    return [
        (shard, group)
        for shard in matching_files(root, sources.DNS_NOISE.patterns)
        for group in range(pq.ParquetFile(root / shard).metadata.num_row_groups)
    ]


def read_dns_row_group(root: Path, shard: str, group: int) -> Iterator[DnsRow]:
    """The clips of a row group, as the trainer reads them, without those of Freesound.

    The trainer leaves those out because they overlap ESC-50, which tests its benchmark.
    """
    table = pq.ParquetFile(root / shard).read_row_group(group)
    for row in table.to_pylist():
        source = str(row.get("source_file", ""))
        if "freesound" in source.lower():
            continue
        cell = row["audio"]
        yield DnsRow(f"dns/{Path(source).stem}_{cell.get('path') or ''}", source, cell["bytes"])


def youtube_id(source_file: str) -> str:
    """The id of the video in the name of an AudioSet file, such as "v7U6jQe1xZU.wav#000"."""
    return source_file.split(".wav")[0]


def audioset_labels(segments: Path, ids: Collection[str]) -> dict[str, frozenset[str]]:
    """The labels that AudioSet gives to the videos with these ids, as the ids of its classes.

    The file starts with lines of comments, then has a line for each segment: the id of the video,
    the seconds where the segment starts and ends, and its labels between quotes.
    """
    pending = set(ids)
    found: dict[str, frozenset[str]] = {}
    with segments.open(encoding="utf-8") as handle:
        for line in handle:
            video = line.partition(",")[0]
            if video not in pending:
                continue
            fields = next(csv.reader([line], skipinitialspace=True))
            found[video] = frozenset(fields[3].split(","))
            pending.discard(video)
            if not pending:
                break
    return found


class Session(Protocol):
    """What the detector asks of an ONNX Runtime session, so that a test can stand in for one."""

    def run(self, output_names: None, input_feed: dict[str, np.ndarray]) -> list[np.ndarray]: ...


class SpeechDetector:
    """Silero VAD: for each 32 ms of audio at 16 kHz, the probability that it holds speech."""

    def __init__(self, session: Session) -> None:
        self._session = session

    @staticmethod
    def load(model: Path) -> SpeechDetector:
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        return SpeechDetector(
            onnxruntime.InferenceSession(
                str(model), sess_options=options, providers=["CPUExecutionProvider"]
            )
        )

    def probabilities(self, samples: np.ndarray) -> list[float]:
        """The probability of each whole frame, with the state of the model passing on from one."""
        state = np.zeros(STATE_SHAPE, dtype=np.float32)
        context = np.zeros(CONTEXT, dtype=np.float32)
        rate = np.array(SAMPLE_RATE, dtype=np.int64)
        probabilities = []
        for begin in range(0, len(samples) - FRAME + 1, FRAME):
            frame = samples[begin : begin + FRAME]
            window = np.concatenate([context, frame])[None, :]
            output, state = self._session.run(None, {"input": window, "state": state, "sr": rate})
            probabilities.append(float(output[0, 0]))
            context = frame[-CONTEXT:]
        return probabilities


def hears_speech(probabilities: Iterable[float]) -> bool:
    """Whether enough frames in a row are speech."""
    run = 0
    for probability in probabilities:
        run = run + 1 if probability >= VAD_THRESHOLD else 0
        if run >= VAD_FRAMES:
            return True
    return False


def to_16k(samples: np.ndarray, rate: int) -> np.ndarray:
    """Mono audio at 16 kHz, which is how the trainer reads the noise."""
    mono = samples.mean(axis=1) if samples.ndim > 1 else samples
    if rate != SAMPLE_RATE:
        mono = soxr.resample(mono, rate, SAMPLE_RATE)
    return np.asarray(mono, dtype=np.float32)


@dataclass(frozen=True)
class ScannedClip:
    """A clip of the DNS noise, and whether the detector heard speech in it."""

    name: str
    source_file: str
    speech: bool


def decide(
    musan_names: Collection[str],
    musan_speech: Mapping[str, bool],
    dns: Collection[ScannedClip],
    labels: Mapping[str, frozenset[str]],
) -> NoiseVerdicts:
    """Apply the rules to what the scan found: the named files first, the detector last."""
    musan_dropped: dict[str, Rule] = {}
    for name in sorted(musan_names):
        if name in NAMED_MUSAN_FILES:
            musan_dropped[name] = "named"
        elif musan_speech.get(name, False):
            musan_dropped[name] = "vad"
    dns_dropped: dict[str, Rule] = {}
    for clip in dns:
        if labels.get(youtube_id(clip.source_file), frozenset()) & SPEECH_LABELS.keys():
            dns_dropped[clip.name] = "audioset"
        elif clip.speech:
            dns_dropped[clip.name] = "vad"
    return NoiseVerdicts(
        key=filter_key(),
        musan_total=len(musan_names),
        dns_total=len(dns),
        musan_dropped=musan_dropped,
        dns_dropped=dns_dropped,
    )


# Each process of the scan has a detector of its own, which `_start_worker` makes.
_detector: SpeechDetector | None = None


def _start_worker(model: Path) -> None:
    global _detector
    _detector = SpeechDetector.load(model)


def _hears(samples: np.ndarray, rate: int) -> bool:
    if _detector is None:
        raise NoiseFilterError("a process of the scan has no detector")
    return hears_speech(_detector.probabilities(to_16k(samples, rate)))


def _scan_musan_file(task: tuple[Path, str]) -> tuple[str, bool]:
    root, name = task
    try:
        samples, rate = sf.read(root / name, dtype="float32", always_2d=False)
    except Exception as error:
        # The trainer skips what it cannot read too, so the file is not in its pool anyway.
        logging.getLogger(__name__).warning("skip %s: %s", name, error)
        return name, False
    return name, _hears(samples, rate)


def _scan_dns_group(task: tuple[Path, str, int]) -> list[ScannedClip]:
    root, shard, group = task
    scanned = []
    for row in read_dns_row_group(root, shard, group):
        try:
            samples, rate = sf.read(io.BytesIO(row.audio), dtype="float32")
        except Exception as error:
            logging.getLogger(__name__).warning("skip %s: %s", row.name, error)
            scanned.append(ScannedClip(row.name, row.source_file, False))
            continue
        scanned.append(ScannedClip(row.name, row.source_file, _hears(samples, rate)))
    return scanned


def _reporting[T](results: Iterable[T], total: int, what: str, log: Log) -> Iterator[T]:
    """The results as they come, with a line in the log every half minute to show the progress."""
    last = time.monotonic()
    for done, result in enumerate(results, start=1):
        yield result
        if time.monotonic() - last >= PROGRESS_SECONDS:
            log(f"noise filter: {done} of {total} {what}")
            last = time.monotonic()


def scan_noise(downloaded: Downloaded, processes: int, log: Log) -> NoiseVerdicts:
    """Scan the noise of the downloads for speech, and say which clips to leave out and why."""
    musan_names = matching_files(downloaded.musan, sources.MUSAN_NOISE.patterns)
    absent = sorted(NAMED_MUSAN_FILES - set(musan_names))
    if absent:
        raise NoiseFilterError(f"the MUSAN download has no {absent[0]}, which the filter names")
    groups = dns_row_groups(downloaded.dns)
    log(
        f"noise filter: scanning {len(musan_names)} files of MUSAN and {len(groups)} row groups "
        f"of the DNS noise, on {processes} processes"
    )
    started = time.monotonic()
    context = multiprocessing.get_context("spawn")
    with context.Pool(processes, _start_worker, (downloaded.silero_vad,)) as pool:
        dns_tasks = [(downloaded.dns, shard, group) for shard, group in groups]
        scanned = _reporting(
            pool.imap_unordered(_scan_dns_group, dns_tasks, 1), len(groups), "row groups", log
        )
        dns = [clip for clips in scanned for clip in clips]
        musan_tasks = [(downloaded.musan, name) for name in musan_names]
        heard = _reporting(
            pool.imap_unordered(_scan_musan_file, musan_tasks, MUSAN_CHUNK),
            len(musan_names),
            "files of MUSAN",
            log,
        )
        musan_speech = dict(heard)
    labels = audioset_labels(downloaded.audioset_segments, {youtube_id(c.source_file) for c in dns})
    log(
        f"noise filter: scanned in {time.monotonic() - started:.0f} s, and AudioSet has labels "
        f"for {len(labels)} of the {len(dns)} clips of the DNS noise"
    )
    return decide(musan_names, musan_speech, dns, labels)


def ensure_noise_filter(settings: Settings, downloaded: Downloaded, log: Log) -> NoiseVerdicts:
    """The list of the noise to leave out, scanning the noise first unless this list is there.

    The list is kept in a file, with the key of what it was made from, so that a run scans the
    noise once, and again only when the downloads, the model or the rules are not the same.
    """
    path = settings.noise_filter_path
    verdicts = read_verdicts(path)
    if verdicts is None:
        verdicts = scan_noise(downloaded, settings.jobs, log)
        path.parent.mkdir(parents=True, exist_ok=True)
        with replacing(path) as partial:
            partial.write_text(verdicts.to_json(), encoding="utf-8")
    else:
        log("noise filter: the noise was scanned already, by the same rules")
    for line in verdicts.summary():
        log(f"noise filter: {line}")
    return verdicts
