"""The recipe's settings: what the environment may say, and what it may not."""

import unittest
from pathlib import Path

from beni_wake_word.settings import SettingsError, read_settings

REPO = Path("/repo")


class ReadSettingsTest(unittest.TestCase):
    def test_default_is_a_full_run_in_the_cache_of_the_user(self) -> None:
        settings = read_settings({}, REPO)

        self.assertEqual(settings.clips, 1.0)
        self.assertEqual(settings.steps, 3000)
        self.assertEqual(settings.jobs, 4)
        self.assertEqual(settings.home, Path.home() / ".cache/beni-voice/wake-word")
        self.assertEqual(settings.models_dir, REPO / "models")
        self.assertFalse(settings.is_reduced)
        self.assertEqual(settings.model_path, REPO / "models/he_beni.onnx")

    def test_reads_the_size_of_the_run(self) -> None:
        environ = {
            "BENI_WAKE_WORD_HOME": "/somewhere/cache",
            "BENI_WAKE_WORD_CLIPS": "0.05",
            "BENI_WAKE_WORD_STEPS": "60",
            "BENI_WAKE_WORD_JOBS": "2",
        }

        settings = read_settings(environ, REPO)

        self.assertEqual(settings.home, Path("/somewhere/cache"))
        self.assertEqual((settings.clips, settings.steps, settings.jobs), (0.05, 60, 2))
        self.assertEqual(settings.downloads_dir, Path("/somewhere/cache/downloads"))
        self.assertEqual(settings.trainer_home, Path("/somewhere/cache/trainer-home"))

    def test_a_reduced_run_never_takes_the_place_of_the_full_model(self) -> None:
        small = read_settings({"BENI_WAKE_WORD_CLIPS": "0.03", "BENI_WAKE_WORD_STEPS": "40"}, REPO)
        short = read_settings({"BENI_WAKE_WORD_STEPS": "500"}, REPO)

        self.assertTrue(small.is_reduced)
        self.assertEqual(small.model_path.name, "he_beni-clips0.03-steps40.onnx")
        self.assertEqual(short.model_path.name, "he_beni-clips1-steps500.onnx")

    def test_each_share_of_the_clips_has_its_own_work_folder(self) -> None:
        small = read_settings({"BENI_WAKE_WORD_CLIPS": "0.03"}, REPO)
        full = read_settings({}, REPO)

        self.assertNotEqual(small.work_dir, full.work_dir)
        self.assertEqual(small.work_dir.parent, small.work_root)
        self.assertEqual(full.work_dir.parent, small.work_root)

    def test_refuses_what_it_cannot_use_and_says_which_setting(self) -> None:
        bad = {
            "BENI_WAKE_WORD_CLIPS": ["0", "1.5", "-1", "many", "nan"],
            "BENI_WAKE_WORD_STEPS": ["0", "2.5", "lots"],
            "BENI_WAKE_WORD_JOBS": ["0", "1.5"],
            "BENI_WAKE_WORD_HOME": ["relative/folder"],
        }
        for name, values in bad.items():
            for value in values:
                with (
                    self.subTest(name=name, value=value),
                    self.assertRaisesRegex(SettingsError, name),
                ):
                    read_settings({name: value}, REPO)

    def test_a_blank_setting_is_the_default(self) -> None:
        settings = read_settings({"BENI_WAKE_WORD_CLIPS": " ", "BENI_WAKE_WORD_STEPS": ""}, REPO)

        self.assertEqual((settings.clips, settings.steps), (1.0, 3000))


if __name__ == "__main__":
    unittest.main()
