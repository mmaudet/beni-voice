"""The manifest of the made clips, and the check that a clip says what it should."""

import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from beni_wake_word.clips import (
    SAMPLE_RATE,
    TEST_PHRASE_BOUNDS,
    TRAIN_PHRASE_BOUNDS,
    TRAIN_SENTENCE_BOUNDS,
    ClipError,
    ClipRow,
    append_row,
    clip_path,
    count_letters,
    is_plausible,
    keep_plausible,
    made_rows,
    manifest_path,
    read_clip,
    read_manifest,
    speech_is_plausible,
)
from beni_wake_word.plan import Job, Part
from beni_wake_word.voices import Voice


def row(**changes: Any) -> ClipRow:
    base = ClipRow(
        id="train_pos_00001_abcd1234",
        set_name="train_pos",
        file="train_pos/train_pos_00001_abcd1234.wav",
        voice_id="say:Thomas",
        engine="say",
        lang="fr",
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


class PlausibleTest(unittest.TestCase):
    def test_counts_letters_and_not_spaces_digits_or_punctuation(self) -> None:
        self.assertEqual(count_letters("Hé, Beni ! 12"), 6)

    def test_a_phrase_said_at_a_human_speed_is_believed(self) -> None:
        self.assertTrue(is_plausible(row(), TRAIN_PHRASE_BOUNDS))

    def test_a_voice_that_babbles_on_a_short_text_is_not(self) -> None:
        babble = row(phrase_start_s=0.3, phrase_end_s=2.3)

        self.assertFalse(is_plausible(babble, TRAIN_PHRASE_BOUNDS))

    def test_a_clip_that_is_nearly_silent_is_not(self) -> None:
        self.assertFalse(is_plausible(row(phrase_end_s=0.52), TRAIN_PHRASE_BOUNDS))

    def test_the_test_sets_accept_slower_clips_than_the_training_sets(self) -> None:
        slow = row(phrase_start_s=0.3, phrase_end_s=1.7)

        self.assertFalse(is_plausible(slow, TRAIN_PHRASE_BOUNDS))
        self.assertTrue(is_plausible(slow, TEST_PHRASE_BOUNDS))

    def test_the_speed_is_seconds_of_speech_for_each_letter_of_the_text(self) -> None:
        text = "Bonjour, je suis un assistant vocal."

        self.assertTrue(speech_is_plausible(2.0, text, TRAIN_SENTENCE_BOUNDS))
        self.assertFalse(speech_is_plausible(0.2, text, TRAIN_SENTENCE_BOUNDS))
        self.assertFalse(speech_is_plausible(9.0, text, TRAIN_SENTENCE_BOUNDS))

    def test_keeps_the_rows_that_are_believed_and_leaves_out_the_others(self) -> None:
        good = row()
        babble = row(id="babble", phrase_start_s=0.3, phrase_end_s=2.3)

        self.assertEqual(keep_plausible([good, babble], TRAIN_PHRASE_BOUNDS), [good])


class RowTest(unittest.TestCase):
    def test_a_row_describes_the_job_that_made_the_clip_and_the_clip(self) -> None:
        job = Job(
            id="test_pos_00000_aaaa1111",
            set_name="test_pos",
            voice=Voice("piper", "fr", "fr_FR-mls-medium", 3),
            parts=(Part("Hé"), Part("Beni")),
            gaps_ms=(400,),
            phrase=(0, 1),
            phrase_text="Hé Beni",
            lead_ms=800,
            trail_ms=1500,
            text="Hé / Beni",
            pacing="pause",
            variant="phrase",
            has_beni=True,
        )

        made = ClipRow.of(job, duration_s=3.5, phrase_start_s=0.8, phrase_end_s=1.9)

        self.assertEqual(
            made,
            ClipRow(
                id="test_pos_00000_aaaa1111",
                set_name="test_pos",
                file="test_pos/test_pos_00000_aaaa1111.wav",
                voice_id="piper:fr_FR-mls-medium:3",
                engine="piper",
                lang="fr",
                text="Hé / Beni",
                phrase_text="Hé Beni",
                pacing="pause",
                variant="phrase",
                has_beni=True,
                duration_s=3.5,
                phrase_start_s=0.8,
                phrase_end_s=1.9,
            ),
        )

    def test_the_clip_and_its_manifest_are_in_the_working_folder_by_set(self) -> None:
        work = Path("/work")

        self.assertEqual(
            clip_path(work, row()), Path("/work/clips/train_pos/train_pos_00001_abcd1234.wav")
        )
        self.assertEqual(manifest_path(work, "train_pos"), Path("/work/manifest/train_pos.jsonl"))


class ReadClipTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)

    def write(self, rate: int, samples: np.ndarray) -> None:
        path = clip_path(self.folder, row())
        path.parent.mkdir(parents=True)
        sf.write(path, samples, rate, subtype="PCM_16")

    def test_reads_the_samples_as_floats_between_minus_one_and_one(self) -> None:
        self.write(SAMPLE_RATE, np.array([0.0, 0.5, -0.5, 0.25], dtype=np.float32))

        samples = read_clip(self.folder, row())

        self.assertEqual(samples.dtype, np.float32)
        np.testing.assert_allclose(samples, [0.0, 0.5, -0.5, 0.25], atol=1e-4)

    def test_a_clip_at_another_rate_is_an_error_that_names_the_clip(self) -> None:
        self.write(8000, np.zeros(800, dtype=np.float32))

        with self.assertRaisesRegex(ClipError, "train_pos_00001_abcd1234.wav is at 8000 Hz"):
            read_clip(self.folder, row())


class ManifestTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)

    def test_reads_back_what_was_appended(self) -> None:
        manifest = self.folder / "manifest" / "train_pos.jsonl"
        first, second = row(), row(id="other", text="Hé Béni")
        append_row(manifest, first)
        append_row(manifest, second)

        self.assertEqual(read_manifest(manifest), {first.id: first, "other": second})

    def test_a_clip_made_twice_counts_once_with_its_last_row(self) -> None:
        manifest = self.folder / "m.jsonl"
        append_row(manifest, row(duration_s=2.0))
        append_row(manifest, row(duration_s=3.0))

        rows = read_manifest(manifest)

        self.assertEqual([r.duration_s for r in rows.values()], [3.0])

    def test_a_manifest_that_is_not_there_is_empty(self) -> None:
        self.assertEqual(read_manifest(self.folder / "none.jsonl"), {})

    def test_keeps_accents_as_they_are_written(self) -> None:
        manifest = self.folder / "m.jsonl"
        append_row(manifest, row(text="Hé Béni"))

        self.assertIn("Hé Béni", manifest.read_text(encoding="utf-8"))

    def test_a_line_that_is_not_a_row_is_left_out_and_its_clip_is_made_again(self) -> None:
        manifest = self.folder / "m.jsonl"
        append_row(manifest, row())
        with manifest.open("a", encoding="utf-8") as handle:
            handle.write('{"id": "an-old-format", "set": "train_pos"}\n')
            handle.write('{"id": "train_pos_00002", "set_na')

        self.assertEqual(list(read_manifest(manifest)), [row().id])

    def test_the_made_clips_of_a_plan_come_in_its_order_without_those_of_another_plan(self) -> None:
        def planned(clip_id: str) -> Job:
            return Job(
                id=clip_id,
                set_name="train_pos",
                voice=Voice("say", "fr", "Thomas"),
                parts=(Part("Hé Beni"),),
                gaps_ms=(),
                phrase=(0, 0),
                phrase_text="Hé Beni",
                lead_ms=0,
                trail_ms=0,
                text="Hé Beni",
                pacing="normal",
            )

        first, second, other = row(id="a"), row(id="b"), row(id="from-another-plan")
        for made in (second, other, first):
            append_row(manifest_path(self.folder, "train_pos"), made)

        rows = made_rows(self.folder, "train_pos", [planned("a"), planned("b"), planned("c")])

        self.assertEqual(rows, [first, second])


if __name__ == "__main__":
    unittest.main()
