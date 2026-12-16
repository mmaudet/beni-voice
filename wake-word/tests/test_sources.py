"""The pins: what each item of the cache must be, and that each one has a folder of its own."""

import re
import unittest
from pathlib import Path

from beni_wake_word import sources
from beni_wake_word.languages import LANGUAGES
from beni_wake_word.sources import PinnedFile

SHA256 = re.compile(r"[0-9a-f]{64}")
REVISION = re.compile(r"[0-9a-f]{40}")
REPO_ROOT = Path(__file__).resolve().parents[2]


def pinned_files() -> list[PinnedFile]:
    piper = [pin for spec in sources.PIPER_VOICES for pin in (spec.model_file, spec.config_file)]
    return [
        sources.ENCODERS,
        *sources.FLEURS_TEXTS.values(),
        *piper,
        sources.SIM_RIR,
        sources.SILERO_VAD,
        sources.AUDIOSET_SEGMENTS,
    ]


class PinnedFilesTest(unittest.TestCase):
    def test_each_file_has_a_sha256_a_size_a_license_and_an_https_address(self) -> None:
        for pin in pinned_files():
            with self.subTest(file=f"{pin.folder}/{pin.filename}"):
                self.assertRegex(pin.sha256, SHA256)
                self.assertGreater(pin.size, 0)
                self.assertTrue(pin.license)
                self.assertTrue(pin.url.startswith("https://"), pin.url)
                self.assertTrue(pin.url.endswith(pin.filename), pin.url)

    def test_what_comes_from_the_hub_comes_from_a_pinned_revision(self) -> None:
        for pin in pinned_files():
            if "huggingface.co" in pin.url:
                with self.subTest(file=f"{pin.folder}/{pin.filename}"):
                    self.assertRegex(pin.url, REVISION)

    def test_each_item_has_a_folder_of_its_own(self) -> None:
        folders = [
            sources.ENCODERS.folder,
            *(pin.folder for pin in sources.FLEURS_TEXTS.values()),
            *(spec.model_file.folder for spec in sources.PIPER_VOICES),
            sources.MUSAN_NOISE.folder,
            sources.DNS_NOISE.folder,
            sources.SIM_RIR.folder,
            sources.SILERO_VAD.folder,
            sources.AUDIOSET_SEGMENTS.folder,
        ]

        self.assertEqual(len(folders), len(set(folders)))

    def test_the_voice_detector_is_the_model_that_beni_voice_runs(self) -> None:
        pinned_by_beni_voice = (REPO_ROOT / "src/adapters/silero-model.ts").read_text("utf-8")
        commit = re.search(REVISION, sources.SILERO_VAD.url)

        self.assertIn(sources.SILERO_VAD.sha256, pinned_by_beni_voice)
        self.assertIsNotNone(commit)
        self.assertIn(commit.group(0) if commit else "", pinned_by_beni_voice)

    def test_a_piper_voice_keeps_its_model_and_its_config_in_one_folder(self) -> None:
        for spec in sources.PIPER_VOICES:
            with self.subTest(voice=spec.name):
                self.assertEqual(spec.model_file.folder, spec.config_file.folder)
                self.assertEqual(spec.model_file.filename, f"{spec.name}.onnx")
                self.assertEqual(spec.config_file.filename, f"{spec.name}.onnx.json")

    def test_the_text_of_each_language_comes_in_both_splits(self) -> None:
        self.assertEqual(
            sorted(sources.FLEURS_TEXTS),
            sorted((lang, split) for lang in LANGUAGES for split in ("train", "dev")),
        )


class HubTreesTest(unittest.TestCase):
    def test_each_tree_is_pinned_by_a_revision_and_a_digest(self) -> None:
        for tree in (sources.MUSAN_NOISE, sources.DNS_NOISE):
            with self.subTest(tree=tree.folder):
                self.assertRegex(tree.revision, REVISION)
                self.assertRegex(tree.digest, SHA256)
                self.assertGreater(tree.files, 0)
                self.assertTrue(tree.license)


if __name__ == "__main__":
    unittest.main()
