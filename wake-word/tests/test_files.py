"""What the stages share: sizes, hashes, matching files, and files that replace others whole."""

import hashlib
import tempfile
import unittest
from pathlib import Path

from beni_wake_word.files import (
    folder_size,
    format_bytes,
    matching_files,
    replacing,
    sha256_file,
)


class FormatBytesTest(unittest.TestCase):
    def test_sizes_are_written_in_binary_units(self) -> None:
        self.assertEqual(format_bytes(5 * 1024), "5 KiB")
        self.assertEqual(format_bytes(1), "1 KiB")
        self.assertEqual(format_bytes(37_490_513), "36 MiB")
        self.assertEqual(format_bytes(3 << 29), "1.5 GiB")


class FilesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def write(self, name: str, content: bytes) -> Path:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def test_the_hash_of_a_file_is_the_hash_of_its_bytes(self) -> None:
        body = b"the voice, as bytes" * 100_000
        path = self.write("f", body)

        self.assertEqual(sha256_file(path), hashlib.sha256(body).hexdigest())

    def test_the_size_of_a_folder_is_that_of_its_files(self) -> None:
        self.write("a/one", b"1" * 10)
        self.write("a/b/two", b"2" * 32)

        self.assertEqual(folder_size(self.root), 42)

    def test_a_folder_that_is_not_there_has_no_size(self) -> None:
        self.assertEqual(folder_size(self.root / "nothing"), 0)

    def test_patterns_match_as_the_hub_matches_them(self) -> None:
        for name in ("noise/a/one.wav", "noise/b/c/two.wav", "noise/top.wav", "music/a/x.wav"):
            self.write(name, b"audio")
        self.write(".cache/huggingface/download/noise/a/one.wav.metadata", b"meta")

        self.assertEqual(
            matching_files(self.root, ["noise/**/*.wav"]), ["noise/a/one.wav", "noise/b/c/two.wav"]
        )

    def test_a_file_that_is_written_takes_the_place_of_the_target_whole(self) -> None:
        target = self.write("model.onnx", b"old")

        with replacing(target) as partial:
            partial.write_bytes(b"new")
            self.assertEqual(target.read_bytes(), b"old")

        self.assertEqual(target.read_bytes(), b"new")
        self.assertEqual([path.name for path in self.root.iterdir()], ["model.onnx"])

    def test_a_block_that_fails_leaves_the_target_and_nothing_else(self) -> None:
        target = self.write("model.onnx", b"old")

        with self.assertRaisesRegex(RuntimeError, "disk full"), replacing(target) as partial:
            partial.write_bytes(b"half of the n")
            raise RuntimeError("disk full")

        self.assertEqual(target.read_bytes(), b"old")
        self.assertEqual([path.name for path in self.root.iterdir()], ["model.onnx"])

    def test_a_target_that_was_not_there_is_not_there_after_a_failure(self) -> None:
        target = self.root / "model.onnx"

        with self.assertRaises(RuntimeError), replacing(target) as partial:
            partial.write_bytes(b"half")
            raise RuntimeError("stopped")

        self.assertEqual(list(self.root.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
