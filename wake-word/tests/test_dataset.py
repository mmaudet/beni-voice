"""The training sets: built from the clips, in the form that livekit-wakeword's trainer reads."""

import io
import tempfile
import unittest
from collections import Counter
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest import mock

import datasets.config
import numpy as np
import pyarrow.parquet as pq
import soundfile as sf
import yaml
from livekit_wakeword_bench import WakeWordData

from beni_wake_word import texts as bank
from beni_wake_word.clips import SAMPLE_RATE, ClipRow, append_row, clip_path, manifest_path
from beni_wake_word.dataset import DatasetError, balance_languages, build_datasets
from beni_wake_word.languages import Lang
from beni_wake_word.plan import Job, Part, SetName
from beni_wake_word.voices import Voice


def row(clip_id: str, lang: Lang = "fr", **changes: Any) -> ClipRow:
    base = ClipRow(
        id=clip_id,
        set_name="train_pos",
        file=f"train_pos/{clip_id}.wav",
        voice_id="say:Voix",
        engine="say",
        lang=lang,
        text="Hé Beni",
        phrase_text="Hé Beni",
        pacing="normal",
        variant="phrase",
        has_beni=False,
        duration_s=2.0,
        phrase_start_s=0.5,
        phrase_end_s=1.2,
    )
    return replace(base, **changes)


class BalanceLanguagesTest(unittest.TestCase):
    def test_keeps_all_the_french_clips_and_caps_the_english_ones(self) -> None:
        rows = [row(f"fr{i}", "fr") for i in range(10)] + [row(f"en{i}", "en") for i in range(10)]

        kept = balance_languages(rows, 4)

        counts = Counter(r.lang for r in kept)
        self.assertEqual((counts["fr"], counts["en"]), (10, 4))
        self.assertEqual([r.id for r in kept if r.lang == "fr"], [f"fr{i}" for i in range(10)])

    def test_the_same_clips_are_kept_each_time(self) -> None:
        rows = [row(f"en{i}", "en") for i in range(30)]

        self.assertEqual(balance_languages(rows, 10), balance_languages(rows, 10))

    def test_changes_nothing_under_the_cap(self) -> None:
        rows = [row(f"en{i}", "en") for i in range(3)]

        self.assertEqual(balance_languages(rows, 10), rows)


class BuildDatasetsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.plan: dict[SetName, list[Job]] = {}
        # WakeWordData reads the shards through the datasets library, which keeps a cache of what it
        # reads in the home folder, one entry for each folder that a test makes.
        cache = mock.patch.object(datasets.config, "HF_DATASETS_CACHE", self.work / "datasets")
        cache.start()
        self.addCleanup(cache.stop)

    def add(self, name: SetName, count: int, **changes: Any) -> None:
        for number in range(count):
            clip_id = f"{name}_{number:05d}_00000000"
            made = row(clip_id, set_name=name, file=f"{name}/{clip_id}.wav", **changes)
            target = clip_path(self.work, made)
            target.parent.mkdir(parents=True, exist_ok=True)
            tone = 0.3 * np.sin(np.arange(int(2.0 * SAMPLE_RATE)) * 0.03)
            sf.write(target, tone.astype(np.float32), SAMPLE_RATE, subtype="PCM_16")
            append_row(manifest_path(self.work, name), made)
            job = Job(
                id=clip_id,
                set_name=name,
                voice=Voice("say", "fr", "Voix"),
                parts=(Part("x"),),
                gaps_ms=(),
                phrase=(0, 0),
                phrase_text="x",
                lead_ms=0,
                trail_ms=0,
                text="x",
                pacing="normal",
            )
            self.plan.setdefault(name, []).append(job)

    def add_all(self) -> None:
        sentence = {"phrase_start_s": 0.2, "phrase_end_s": 1.9, "phrase_text": "x" * 40}
        self.add("train_pos", 7)
        self.add("train_conf", 5, text="Hé Benoît", phrase_text="Hé Benoît")
        self.add("train_beni", 3, text="Beni est prêt.", phrase_text="Beni est prêt.")
        self.add("train_sent", 9, **sentence)
        self.add("calib_sent", 4, **sentence)

    def test_writes_the_training_set_in_the_form_that_the_trainer_reads(self) -> None:
        self.add_all()
        counts = build_datasets(self.work, self.plan, 1.0, lambda _: None)

        # seven positives, one dropped to make an even number
        self.assertEqual((counts.positives, counts.adversarial), (6, 8))
        natural = self.work / "dataset" / "natural"
        config = yaml.safe_load((natural / "bench_config.yaml").read_text(encoding="utf-8"))
        self.assertEqual(config["wake_word"], bank.WAKE_WORD)
        self.assertEqual(config["language"], "fr")
        self.assertEqual(
            config["splits"]["train"], {"n_positive": 6, "n_adversarial": 8, "n_speech": 9}
        )
        self.assertEqual(config["hard_negatives"], sorted(config["hard_negatives"]))
        self.assertNotIn(bank.WAKE_WORD, [h.lower() for h in config["hard_negatives"]])

        samples = list(WakeWordData(str(natural), split="train"))
        categories = Counter(s.meta["category"] for s in samples)
        self.assertEqual(categories, {"positive": 6, "adversarial": 8, "speech": 9})
        positive = next(s for s in samples if s.meta["category"] == "positive")
        self.assertEqual(positive.label, 1)
        self.assertAlmostEqual(positive.meta["phrase_onset_s"], 0.5)
        self.assertAlmostEqual(positive.meta["phrase_offset_s"], 1.2)
        self.assertEqual(positive.sample_rate, SAMPLE_RATE)
        self.assertTrue(all(s.label == 0 for s in samples if s.meta["category"] != "positive"))

    def test_writes_the_background_speech_and_the_calibration_speech_as_shards(self) -> None:
        self.add_all()

        counts = build_datasets(self.work, self.plan, 1.0, lambda _: None)

        for folder, expected in (("speech", 9), ("calibration", 4)):
            shards = sorted((self.work / "dataset" / folder).glob("*.parquet"))
            self.assertTrue(shards, folder)
            rows = [cell for shard in shards for cell in pq.read_table(shard).to_pylist()]
            self.assertEqual(len(rows), expected)
            audio, rate = sf.read(io.BytesIO(rows[0]["audio"]["bytes"]))
            self.assertEqual((rate, len(audio)), (SAMPLE_RATE, 2 * SAMPLE_RATE))
        self.assertEqual((counts.pool_clips, counts.calibration_clips), (9, 4))
        self.assertAlmostEqual(counts.pool_hours, 9 * 2.0 / 3600)

    def test_building_again_replaces_the_sets_instead_of_adding_to_them(self) -> None:
        self.add_all()
        build_datasets(self.work, self.plan, 1.0, lambda _: None)

        build_datasets(self.work, self.plan, 1.0, lambda _: None)

        samples = list(WakeWordData(str(self.work / "dataset" / "natural"), split="train"))
        self.assertEqual(len(samples), 6 + 8 + 9)

    def test_says_how_many_clips_of_each_set_say_their_text(self) -> None:
        self.add_all()
        messages: list[str] = []

        build_datasets(self.work, self.plan, 1.0, messages.append)

        self.assertIn("train_pos: 7 of 7 planned clips say their text", messages)
        self.assertIn("calib_sent: 4 of 4 planned clips say their text", messages)

    def test_a_set_without_a_believable_clip_stops_the_run_and_says_which(self) -> None:
        self.add_all()
        self.plan["calib_sent"] = []

        with self.assertRaisesRegex(DatasetError, "calibration sentences"):
            build_datasets(self.work, self.plan, 1.0, lambda _: None)


if __name__ == "__main__":
    unittest.main()
