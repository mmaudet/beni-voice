"""The patch of the trainer: made only to the exact version and files that it was written for."""

import hashlib
import tempfile
import unittest
from pathlib import Path

from beni_wake_word import patch
from beni_wake_word.patch import (
    DATA_PATCH,
    EXPECTED_VERSION,
    LOOP_PATCH,
    FilePatch,
    PatchError,
    Replacement,
    apply_replacements,
    patch_trainer,
    sha256_text,
    trainer_dir,
)

SAMPLE = FilePatch(
    name="sample.py",
    original_sha256="0" * 64,
    patched_sha256="1" * 64,
    replacements=(Replacement("one = 1\n", "one = 1\ntwo = 2\n"),),
)


def original_of(name: str) -> bytes | None:
    """The vendor's original of an installed file, from the file or from the backup that we made."""
    installed = trainer_dir() / name
    expected = {"data.py": DATA_PATCH, "loop.py": LOOP_PATCH}[name].original_sha256
    for candidate in (installed, installed.with_name(name + ".orig")):
        if candidate.is_file() and hashlib.sha256(candidate.read_bytes()).hexdigest() == expected:
            return candidate.read_bytes()
    return None


class ApplyReplacementsTest(unittest.TestCase):
    def test_replaces_the_text_that_it_finds_once(self) -> None:
        self.assertEqual(
            apply_replacements(SAMPLE, "x = 0\none = 1\n"), "x = 0\none = 1\ntwo = 2\n"
        )

    def test_stops_when_the_text_is_not_there(self) -> None:
        with self.assertRaisesRegex(PatchError, "0 times"):
            apply_replacements(SAMPLE, "x = 0\n")

    def test_stops_when_the_text_is_there_twice(self) -> None:
        with self.assertRaisesRegex(PatchError, "2 times"):
            apply_replacements(SAMPLE, "one = 1\none = 1\n")


class PatchTrainerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def install_originals(self) -> None:
        for name in ("data.py", "loop.py"):
            original = original_of(name)
            if original is None:
                self.skipTest(f"the original {name} of livekit-wakeword is not installed")
            (self.root / name).write_bytes(original)

    def test_patches_the_vendors_files_and_keeps_the_originals(self) -> None:
        self.install_originals()
        before = {name: (self.root / name).read_bytes() for name in ("data.py", "loop.py")}

        done = patch_trainer(self.root, EXPECTED_VERSION)

        self.assertEqual(done, ["data.py: patched", "loop.py: patched"])
        for patched in (DATA_PATCH, LOOP_PATCH):
            text = (self.root / patched.name).read_text(encoding="utf-8")
            self.assertEqual(sha256_text(text), patched.patched_sha256)
            self.assertEqual(
                (self.root / f"{patched.name}.orig").read_bytes(), before[patched.name]
            )
            compile(text, patched.name, "exec")
        self.assertEqual(
            sorted(path.name for path in self.root.iterdir()),
            ["data.py", "data.py.orig", "loop.py", "loop.py.orig"],
        )

    def test_a_second_run_changes_nothing(self) -> None:
        self.install_originals()
        patch_trainer(self.root, EXPECTED_VERSION)
        after = {name: (self.root / name).read_bytes() for name in ("data.py", "loop.py")}

        done = patch_trainer(self.root, EXPECTED_VERSION)

        self.assertEqual(done, ["data.py: already patched", "loop.py: already patched"])
        self.assertEqual({n: (self.root / n).read_bytes() for n in after}, after)

    def test_the_patch_adds_the_two_variables_and_nothing_else_to_the_behavior(self) -> None:
        self.install_originals()
        patch_trainer(self.root, EXPECTED_VERSION)

        data = (self.root / "data.py").read_text(encoding="utf-8")
        loop = (self.root / "loop.py").read_text(encoding="utf-8")

        self.assertIn(patch.SPEECH_DIR_VARIABLE, data)
        self.assertIn(patch.CALIBRATION_DIR_VARIABLE, loop)
        self.assertNotIn(patch.CALIBRATION_DIR_VARIABLE, data)

    def test_refuses_another_version_of_the_trainer(self) -> None:
        self.install_originals()

        with self.assertRaisesRegex(PatchError, "2.2.0 is installed"):
            patch_trainer(self.root, "2.2.0")

        self.assertEqual(list(self.root.glob("*.orig")), [])

    def test_refuses_a_file_that_is_not_the_original_and_changes_nothing(self) -> None:
        self.install_originals()
        (self.root / "loop.py").write_text("# somebody's own version\n", encoding="utf-8")
        data = (self.root / "data.py").read_bytes()

        with self.assertRaisesRegex(PatchError, "loop.py has the SHA-256"):
            patch_trainer(self.root, EXPECTED_VERSION)

        self.assertEqual((self.root / "data.py").read_bytes(), data)
        self.assertEqual(list(self.root.glob("*.orig")), [])

    def test_the_installed_trainer_is_the_expected_version(self) -> None:
        self.assertEqual(patch.installed_version(), EXPECTED_VERSION)


if __name__ == "__main__":
    unittest.main()
