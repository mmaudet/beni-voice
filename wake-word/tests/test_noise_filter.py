"""The filter of the noise: its rules, its detector, the labels of AudioSet and the scan."""

import dataclasses
import io
import tempfile
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import soundfile as sf

from beni_wake_word import noise_filter, sources
from beni_wake_word.downloads import Downloaded
from beni_wake_word.noise_filter import (
    CONTEXT,
    FRAME,
    NAMED_MUSAN_FILES,
    SAMPLE_RATE,
    SPEECH_LABELS,
    NoiseFilterError,
    NoiseVerdicts,
    ScannedClip,
    SpeechDetector,
    audioset_labels,
    decide,
    dns_row_groups,
    ensure_noise_filter,
    filter_key,
    hears_speech,
    read_dns_row_group,
    read_verdicts,
    scan_noise,
    to_16k,
    youtube_id,
)
from beni_wake_word.settings import read_settings

NAMED = sorted(NAMED_MUSAN_FILES)


class HearsSpeechTest(unittest.TestCase):
    def test_a_silence_is_not_speech(self) -> None:
        self.assertFalse(hears_speech([0.0, 0.01, 0.0, 0.2]))

    def test_one_frame_alone_is_a_click_and_not_a_voice(self) -> None:
        self.assertFalse(hears_speech([0.0, 0.99, 0.0, 0.0]))

    def test_two_frames_in_a_row_are_a_voice(self) -> None:
        self.assertTrue(hears_speech([0.0, 0.6, 0.4, 0.0]))

    def test_two_frames_apart_are_not(self) -> None:
        self.assertFalse(hears_speech([0.9, 0.0, 0.9, 0.0, 0.9]))

    def test_the_threshold_itself_is_speech_and_just_under_it_is_not(self) -> None:
        self.assertTrue(hears_speech([0.35, 0.35]))
        self.assertFalse(hears_speech([0.349, 0.349]))

    def test_a_clip_of_fewer_frames_than_a_voice_needs_has_none(self) -> None:
        self.assertFalse(hears_speech([]))
        self.assertFalse(hears_speech([0.99]))


class FakeSession:
    """Answers like Silero VAD's session, with the probabilities that it is given."""

    def __init__(self, probabilities: list[float]) -> None:
        self.probabilities = iter(probabilities)
        self.calls: list[dict[str, np.ndarray]] = []

    def run(self, output_names: None, input_feed: dict[str, np.ndarray]) -> list[np.ndarray]:
        self.calls.append({name: value.copy() for name, value in input_feed.items()})
        probability = np.array([[next(self.probabilities)]], dtype=np.float32)
        return [probability, input_feed["state"] + 1]


class SpeechDetectorTest(unittest.TestCase):
    def test_gives_a_probability_to_each_whole_frame(self) -> None:
        session = FakeSession([0.1, 0.9])
        samples = np.zeros(2 * FRAME + 100, dtype=np.float32)

        probabilities = SpeechDetector(session).probabilities(samples)

        self.assertEqual(len(session.calls), 2)
        self.assertEqual([round(p, 2) for p in probabilities], [0.1, 0.9])

    def test_gives_nothing_to_audio_shorter_than_a_frame(self) -> None:
        session = FakeSession([])

        self.assertEqual(SpeechDetector(session).probabilities(np.zeros(FRAME - 1)), [])
        self.assertEqual(session.calls, [])

    def test_feeds_each_frame_after_the_end_of_the_one_before(self) -> None:
        session = FakeSession([0.0, 0.0])
        samples = np.arange(2 * FRAME, dtype=np.float32)

        SpeechDetector(session).probabilities(samples)

        first, second = session.calls
        self.assertEqual(first["input"].shape, (1, CONTEXT + FRAME))
        self.assertTrue(np.all(first["input"][0, :CONTEXT] == 0))
        np.testing.assert_array_equal(first["input"][0, CONTEXT:], samples[:FRAME])
        np.testing.assert_array_equal(
            second["input"][0, :CONTEXT], samples[FRAME - CONTEXT : FRAME]
        )
        np.testing.assert_array_equal(second["input"][0, CONTEXT:], samples[FRAME:])

    def test_carries_the_state_of_the_model_from_one_frame_to_the_next(self) -> None:
        session = FakeSession([0.0, 0.0, 0.0])

        SpeechDetector(session).probabilities(np.zeros(3 * FRAME, dtype=np.float32))

        self.assertEqual([float(call["state"].max()) for call in session.calls], [0.0, 1.0, 2.0])
        self.assertEqual(session.calls[0]["state"].shape, (2, 1, 128))

    def test_starts_each_clip_afresh(self) -> None:
        session = FakeSession([0.0, 0.0])
        detector = SpeechDetector(session)

        detector.probabilities(np.zeros(FRAME, dtype=np.float32))
        detector.probabilities(np.zeros(FRAME, dtype=np.float32))

        self.assertEqual([float(call["state"].max()) for call in session.calls], [0.0, 0.0])

    def test_tells_the_model_the_rate(self) -> None:
        session = FakeSession([0.0])

        SpeechDetector(session).probabilities(np.zeros(FRAME, dtype=np.float32))

        rate = session.calls[0]["sr"]
        self.assertEqual((int(rate), rate.dtype), (SAMPLE_RATE, np.dtype("int64")))


class To16kTest(unittest.TestCase):
    def test_leaves_mono_audio_at_16_khz_as_it_is(self) -> None:
        samples = np.linspace(-1, 1, 1600, dtype=np.float32)

        np.testing.assert_array_equal(to_16k(samples, SAMPLE_RATE), samples)

    def test_averages_the_channels(self) -> None:
        stereo = np.stack([np.full(100, 0.5), np.full(100, -0.1)], axis=1).astype(np.float32)

        mono = to_16k(stereo, SAMPLE_RATE)

        self.assertEqual(mono.shape, (100,))
        np.testing.assert_allclose(mono, 0.2, atol=1e-6)

    def test_resamples_to_16_khz(self) -> None:
        samples = np.zeros(8000, dtype=np.float32)

        resampled = to_16k(samples, 8000)

        self.assertAlmostEqual(len(resampled), 16000, delta=2)
        self.assertEqual(resampled.dtype, np.float32)


class YoutubeIdTest(unittest.TestCase):
    def test_is_what_comes_before_the_extension_of_the_audioset_file(self) -> None:
        self.assertEqual(youtube_id("v7U6jQe1xZU.wav#000"), "v7U6jQe1xZU")

    def test_keeps_the_dashes_of_an_id(self) -> None:
        self.assertEqual(youtube_id("---1_cCGK4M.wav#000"), "---1_cCGK4M")


SEGMENTS = """\
# Segments csv created Sun Mar  5 10:56:58 2017
# num_ytids=4, num_segs=4, num_unique_labels=527, num_positive_labels=7
# YTID, start_seconds, end_seconds, positive_labels
---1_cCGK4M, 0.000, 10.000, "/m/01g50p,/m/0284vy3,/m/06d_3"
v7U6jQe1xZU, 30.000, 40.000, "/m/09x0r"
vAVGqDYcAaY, 30.000, 40.000, "/m/02qldy,/m/02zsn,/m/05zppz,/m/09x0r"
zzzzzzzzzzz, 0.000, 10.000, "/m/04rlf"
"""


class AudiosetLabelsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "unbalanced_train_segments.csv"
        self.path.write_text(SEGMENTS, encoding="utf-8")

    def test_gives_the_labels_of_the_videos_that_are_asked_for(self) -> None:
        labels = audioset_labels(self.path, {"v7U6jQe1xZU", "vAVGqDYcAaY"})

        self.assertEqual(
            labels,
            {
                "v7U6jQe1xZU": frozenset({"/m/09x0r"}),
                "vAVGqDYcAaY": frozenset({"/m/02qldy", "/m/02zsn", "/m/05zppz", "/m/09x0r"}),
            },
        )

    def test_finds_an_id_that_starts_with_dashes(self) -> None:
        labels = audioset_labels(self.path, {"---1_cCGK4M"})

        self.assertEqual(labels["---1_cCGK4M"], frozenset({"/m/01g50p", "/m/0284vy3", "/m/06d_3"}))

    def test_has_nothing_for_a_video_that_the_file_does_not_know(self) -> None:
        self.assertEqual(audioset_labels(self.path, {"unknownvid1"}), {})

    def test_does_not_take_a_comment_for_a_video(self) -> None:
        self.assertEqual(audioset_labels(self.path, {"#"}), {})


def wav_bytes(samples: np.ndarray, rate: int = SAMPLE_RATE) -> bytes:
    buffer = io.BytesIO()
    sf.write(buffer, samples.astype(np.float32), rate, format="WAV")
    return buffer.getvalue()


def quiet(seconds: float = 0.2) -> np.ndarray:
    return np.full(int(seconds * SAMPLE_RATE), 0.01, dtype=np.float32)


def loud(seconds: float = 0.2) -> np.ndarray:
    return np.full(int(seconds * SAMPLE_RATE), 0.9, dtype=np.float32)


def write_shard(path: Path, rows: list[tuple[str, bytes]], row_group_size: int = 2) -> None:
    cells = [
        {"source_file": source, "audio": {"bytes": audio, "path": None}} for source, audio in rows
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.Table.from_pylist(cells), path, row_group_size=row_group_size)


class DnsRowGroupsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        write_shard(
            self.root / "noise/data_000005.parquet",
            [
                ("aaaaaaaaaaa.wav#000", b"a"),
                ("freesound/bbbbbbbbbbb.wav#000", b"b"),
                ("ccccccccccc.wav#000", b"c"),
            ],
        )

    def test_lists_the_row_groups_of_the_shards_that_the_recipe_uses(self) -> None:
        write_shard(self.root / "noise/data_000099.parquet", [("zzzzzzzzzzz.wav#000", b"z")])

        self.assertEqual(
            dns_row_groups(self.root),
            [("noise/data_000005.parquet", 0), ("noise/data_000005.parquet", 1)],
        )

    def test_reads_the_clips_of_a_row_group_under_the_names_that_the_trainer_gives(self) -> None:
        rows = list(read_dns_row_group(self.root, "noise/data_000005.parquet", 1))

        self.assertEqual(
            [(row.name, row.source_file) for row in rows],
            [("dns/ccccccccccc_", "ccccccccccc.wav#000")],
        )
        self.assertEqual(rows[0].audio, b"c")

    def test_leaves_out_the_clips_of_freesound_which_the_trainer_leaves_out(self) -> None:
        rows = list(read_dns_row_group(self.root, "noise/data_000005.parquet", 0))

        self.assertEqual([row.name for row in rows], ["dns/aaaaaaaaaaa_"])


def verdicts(
    musan: dict[str, noise_filter.Rule] | None = None,
    dns: dict[str, noise_filter.Rule] | None = None,
) -> NoiseVerdicts:
    return NoiseVerdicts(
        key=filter_key(),
        musan_total=3,
        dns_total=5,
        musan_dropped=musan or {},
        dns_dropped=dns or {},
    )


class DecideTest(unittest.TestCase):
    def test_a_named_file_is_left_out_whatever_the_detector_says(self) -> None:
        names = [NAMED[0], "noise/free-sound/other.wav"]

        left_out = decide(names, {NAMED[0]: False, "noise/free-sound/other.wav": False}, [], {})

        self.assertEqual(left_out.musan_dropped, {NAMED[0]: "named"})

    def test_a_file_of_musan_in_which_the_detector_hears_speech_is_left_out(self) -> None:
        names = ["noise/a.wav", "noise/b.wav"]

        left_out = decide(names, {"noise/a.wav": True, "noise/b.wav": False}, [], {})

        self.assertEqual(left_out.musan_dropped, {"noise/a.wav": "vad"})

    def test_a_clip_with_a_label_of_speech_is_left_out_by_its_label(self) -> None:
        clips = [ScannedClip("dns/a_", "a.wav#000", False)]
        labels = {"a": frozenset({"/m/04rlf", "/m/09x0r"})}

        left_out = decide([], {}, clips, labels)

        self.assertEqual(left_out.dns_dropped, {"dns/a_": "audioset"})

    def test_the_label_comes_before_the_detector(self) -> None:
        clips = [ScannedClip("dns/a_", "a.wav#000", True)]

        left_out = decide([], {}, clips, {"a": frozenset({"/m/02rtxlg"})})

        self.assertEqual(left_out.dns_dropped, {"dns/a_": "audioset"})

    def test_a_clip_in_which_the_detector_hears_speech_is_left_out_without_a_label(self) -> None:
        clips = [
            ScannedClip("dns/a_", "a.wav#000", True),
            ScannedClip("dns/b_", "b.wav#000", False),
        ]
        labels = {"a": frozenset({"/m/04rlf"})}

        left_out = decide([], {}, clips, labels)

        self.assertEqual(left_out.dns_dropped, {"dns/a_": "vad"})

    def test_a_clip_with_no_label_and_no_speech_is_kept(self) -> None:
        left_out = decide([], {}, [ScannedClip("dns/a_", "a.wav#000", False)], {})

        self.assertEqual(left_out.dns_dropped, {})

    def test_counts_what_was_scanned_and_is_made_by_the_rules_of_this_recipe(self) -> None:
        clips = [ScannedClip(f"dns/{n}_", f"{n}.wav#000", False) for n in "abc"]

        left_out = decide(["noise/a.wav", "noise/b.wav"], {}, clips, {})

        self.assertEqual((left_out.musan_total, left_out.dns_total), (2, 3))
        self.assertEqual(left_out.key, filter_key())

    def test_the_labels_that_are_about_speech_are_the_speech_ones(self) -> None:
        self.assertEqual(len(SPEECH_LABELS), 19)
        for label in ("/m/09x0r", "/m/0261r1", "/m/02rtxlg", "/t/dd00135"):
            self.assertIn(label, SPEECH_LABELS)
        self.assertNotIn("/m/04rlf", SPEECH_LABELS)


class NoiseVerdictsTest(unittest.TestCase):
    def test_survive_the_trip_through_json(self) -> None:
        left_out = verdicts(musan={NAMED[0]: "named"}, dns={"dns/a_": "audioset", "dns/b_": "vad"})

        self.assertEqual(NoiseVerdicts.from_json(left_out.to_json()), left_out)

    def test_are_written_the_same_whatever_the_order_of_the_scan(self) -> None:
        one = verdicts(dns={"dns/a_": "vad", "dns/b_": "audioset"})
        other = verdicts(dns={"dns/b_": "audioset", "dns/a_": "vad"})

        self.assertEqual(one.to_json(), other.to_json())

    def test_a_rule_that_does_not_exist_is_refused(self) -> None:
        text = verdicts(dns={"dns/a_": "vad"}).to_json().replace('"vad"', '"hunch"')

        with self.assertRaisesRegex(NoiseFilterError, "'hunch' is not a rule"):
            NoiseVerdicts.from_json(text)

    def test_say_for_each_source_how_much_was_left_out_and_by_which_rule(self) -> None:
        left_out = verdicts(
            musan={NAMED[0]: "named", "noise/a.wav": "vad"},
            dns={"dns/a_": "audioset", "dns/b_": "vad", "dns/c_": "vad"},
        )

        self.assertEqual(
            left_out.summary(),
            [
                "MUSAN: 2 of 3 files left out (named 1, vad 1)",
                "DNS noise: 3 of 5 clips left out (audioset 1, vad 2)",
            ],
        )

    def test_say_so_when_nothing_was_left_out(self) -> None:
        self.assertEqual(
            verdicts().summary(),
            ["MUSAN: 0 of 3 files left out", "DNS noise: 0 of 5 clips left out"],
        )


class ReadVerdictsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "noise-filter.json"

    def test_reads_what_the_recipe_wrote(self) -> None:
        left_out = verdicts(dns={"dns/a_": "vad"})
        self.path.write_text(left_out.to_json(), encoding="utf-8")

        self.assertEqual(read_verdicts(self.path), left_out)

    def test_has_nothing_without_a_file(self) -> None:
        self.assertIsNone(read_verdicts(self.path))

    def test_has_nothing_from_a_file_in_another_format(self) -> None:
        for text in ("", "not json", "[]", '{"key": 1}', '{"key": "x", "musan": 1, "dns": 2}'):
            self.path.write_text(text, encoding="utf-8")
            self.assertIsNone(read_verdicts(self.path), text)

    def test_has_nothing_from_the_work_of_other_rules(self) -> None:
        stale = dataclasses.replace(verdicts(), key="another key")
        self.path.write_text(stale.to_json(), encoding="utf-8")

        self.assertIsNone(read_verdicts(self.path))


class FilterKeyTest(unittest.TestCase):
    def test_is_the_same_each_time(self) -> None:
        self.assertEqual(filter_key(), filter_key())

    def test_changes_with_the_threshold_of_the_detector(self) -> None:
        with mock.patch.object(noise_filter, "VAD_THRESHOLD", 0.5):
            self.assertNotEqual(filter_key(), FILTER_KEY)

    def test_changes_with_the_number_of_frames_that_make_a_voice(self) -> None:
        with mock.patch.object(noise_filter, "VAD_FRAMES", 3):
            self.assertNotEqual(filter_key(), FILTER_KEY)

    def test_changes_with_the_files_that_are_named(self) -> None:
        with mock.patch.object(noise_filter, "NAMED_MUSAN_FILES", frozenset({"noise/a.wav"})):
            self.assertNotEqual(filter_key(), FILTER_KEY)

    def test_changes_with_the_labels_that_are_about_speech(self) -> None:
        with mock.patch.object(noise_filter, "SPEECH_LABELS", {"/m/09x0r": "Speech"}):
            self.assertNotEqual(filter_key(), FILTER_KEY)

    def test_changes_with_the_model_and_with_the_labels_file(self) -> None:
        model = dataclasses.replace(sources.SILERO_VAD, sha256="0" * 64)
        labels = dataclasses.replace(sources.AUDIOSET_SEGMENTS, sha256="1" * 64)

        with mock.patch.object(sources, "SILERO_VAD", model):
            self.assertNotEqual(filter_key(), FILTER_KEY)
        with mock.patch.object(sources, "AUDIOSET_SEGMENTS", labels):
            self.assertNotEqual(filter_key(), FILTER_KEY)

    def test_changes_with_the_noise_that_is_downloaded(self) -> None:
        other = dataclasses.replace(sources.DNS_NOISE, digest="2" * 64)

        with mock.patch.object(sources, "DNS_NOISE", other):
            self.assertNotEqual(filter_key(), FILTER_KEY)


FILTER_KEY = filter_key()


class FakeDetector:
    """Hears speech in what is loud, and nowhere else."""

    def probabilities(self, samples: np.ndarray) -> list[float]:
        loudness = 0.9 if float(np.abs(samples).max()) > 0.5 else 0.0
        return [loudness] * (len(samples) // FRAME)


class FakePool:
    """A pool that works in this process, with the detector that the test gives it."""

    def __init__(self, initializer: Callable[..., None], initargs: tuple[Any, ...]) -> None:
        initializer(*initargs)

    def __enter__(self) -> "FakePool":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def imap_unordered(
        self, function: Callable[[Any], Any], tasks: list[Any], _chunk: int
    ) -> Iterator[Any]:
        return map(function, tasks)


class FakeContext:
    def Pool(
        self, _processes: int, initializer: Callable[..., None], initargs: tuple[Any, ...]
    ) -> FakePool:
        return FakePool(initializer, initargs)


class ScanNoiseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.messages: list[str] = []
        self.musan = self.root / "musan"
        for name in NAMED:
            self.musan_file(name, quiet())
        self.musan_file("noise/free-sound/rain.wav", quiet())
        self.musan_file("noise/sound-bible/chat.wav", loud())
        self.musan_file("music/song.wav", loud())
        self.dns = self.root / "dns"
        write_shard(
            self.dns / "noise/data_000005.parquet",
            [
                ("aaaaaaaaaaa.wav#000", wav_bytes(quiet())),
                ("bbbbbbbbbbb.wav#000", wav_bytes(loud())),
                ("ccccccccccc.wav#000", wav_bytes(quiet())),
                ("freesound/ddddddddddd.wav#000", wav_bytes(loud())),
                ("eeeeeeeeeee.wav#000", wav_bytes(loud())),
            ],
        )
        self.segments = self.root / "unbalanced_train_segments.csv"
        self.segments.write_text(
            "# YTID, start_seconds, end_seconds, positive_labels\n"
            'aaaaaaaaaaa, 0.000, 10.000, "/m/04rlf"\n'
            'bbbbbbbbbbb, 0.000, 10.000, "/m/04rlf"\n'
            'ccccccccccc, 0.000, 10.000, "/m/09x0r,/m/04rlf"\n'
            'eeeeeeeeeee, 0.000, 10.000, "/m/02zsn"\n',
            encoding="utf-8",
        )
        self.downloaded = Downloaded(
            encoders=self.root,
            fleurs={},
            piper={},
            musan=self.musan,
            dns=self.dns,
            sim_rir=self.root,
            silero_vad=self.root / "silero_vad.onnx",
            audioset_segments=self.segments,
        )

    def musan_file(self, name: str, samples: np.ndarray) -> None:
        path = self.musan / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(wav_bytes(samples))

    def scan(self) -> NoiseVerdicts:
        with (
            mock.patch("multiprocessing.get_context", return_value=FakeContext()),
            mock.patch.object(SpeechDetector, "load", return_value=FakeDetector()),
        ):
            return scan_noise(self.downloaded, 2, self.messages.append)

    def test_leaves_out_the_named_files_and_those_in_which_the_detector_hears_speech(self) -> None:
        left_out = self.scan()

        self.assertEqual(
            left_out.musan_dropped,
            {NAMED[0]: "named", NAMED[1]: "named", "noise/sound-bible/chat.wav": "vad"},
        )
        self.assertEqual(left_out.musan_total, 4)

    def test_leaves_out_the_clips_with_a_label_of_speech_and_those_that_sound_like_it(self) -> None:
        left_out = self.scan()

        self.assertEqual(
            left_out.dns_dropped,
            {
                "dns/bbbbbbbbbbb_": "vad",
                "dns/ccccccccccc_": "audioset",
                "dns/eeeeeeeeeee_": "audioset",
            },
        )

    def test_counts_the_clips_that_the_trainer_would_read(self) -> None:
        self.assertEqual(self.scan().dns_total, 4)

    def test_says_what_it_scans_and_how_long_it_took(self) -> None:
        self.scan()

        self.assertIn(
            "scanning 4 files of MUSAN and 3 row groups of the DNS noise", self.messages[0]
        )
        self.assertIn("AudioSet has labels for 4 of the 4 clips", self.messages[-1])

    def test_a_download_without_a_file_that_the_filter_names_is_an_error(self) -> None:
        (self.musan / NAMED[1]).unlink()

        with self.assertRaisesRegex(
            NoiseFilterError, "has no noise/free-sound/noise-free-sound-0761"
        ):
            self.scan()

    def test_a_file_that_cannot_be_read_is_not_speech_and_is_said(self) -> None:
        (self.musan / "noise/free-sound/rain.wav").write_bytes(b"not audio")

        with self.assertLogs("beni_wake_word.noise_filter", level="WARNING") as logged:
            left_out = self.scan()

        self.assertIn("skip noise/free-sound/rain.wav", logged.output[0])
        self.assertNotIn("noise/free-sound/rain.wav", left_out.musan_dropped)


class EnsureNoiseFilterTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.settings = read_settings({"BENI_WAKE_WORD_HOME": str(root / "cache")}, root)
        self.downloaded = Downloaded(root, {}, {}, root, root, root, root, root)
        self.messages: list[str] = []
        self.scanned = verdicts(musan={NAMED[0]: "named"}, dns={"dns/a_": "vad"})

    def ensure(self) -> tuple[NoiseVerdicts, mock.Mock]:
        with mock.patch(
            "beni_wake_word.noise_filter.scan_noise", return_value=self.scanned
        ) as scan:
            return ensure_noise_filter(self.settings, self.downloaded, self.messages.append), scan

    def test_scans_the_noise_and_keeps_the_list(self) -> None:
        left_out, scan = self.ensure()

        scan.assert_called_once_with(self.downloaded, self.settings.jobs, self.messages.append)
        self.assertEqual(left_out, self.scanned)
        self.assertEqual(read_verdicts(self.settings.noise_filter_path), self.scanned)

    def test_does_not_scan_again_for_the_same_rules(self) -> None:
        self.ensure()

        left_out, scan = self.ensure()

        scan.assert_not_called()
        self.assertEqual(left_out, self.scanned)
        self.assertIn(
            "noise filter: the noise was scanned already, by the same rules", self.messages
        )

    def test_scans_again_when_the_list_is_of_other_rules(self) -> None:
        self.settings.noise_filter_path.parent.mkdir(parents=True)
        stale = dataclasses.replace(verdicts(), key="another key")
        self.settings.noise_filter_path.write_text(stale.to_json(), encoding="utf-8")

        _, scan = self.ensure()

        scan.assert_called_once()
        self.assertEqual(read_verdicts(self.settings.noise_filter_path), self.scanned)

    def test_says_how_much_was_left_out(self) -> None:
        self.ensure()

        self.assertIn("noise filter: MUSAN: 1 of 3 files left out (named 1)", self.messages)
        self.assertIn("noise filter: DNS noise: 1 of 5 clips left out (vad 1)", self.messages)

    def test_leaves_no_partial_file(self) -> None:
        self.ensure()

        names = [path.name for path in self.settings.noise_filter_path.parent.iterdir()]
        self.assertEqual(names, ["noise-filter.json"])


if __name__ == "__main__":
    unittest.main()
