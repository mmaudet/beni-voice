"""Downloads: each in a folder of its own, checked against its pin, and fetched only once."""

import hashlib
import io
import tarfile
import tempfile
import threading
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from beni_wake_word.downloads import (
    DownloadError,
    extract_encoders,
    fetch_file,
    fetch_tree,
    local_tree_digest,
    tree_digest,
)
from beni_wake_word.sources import HubTree, PinnedFile

BODY = b"the voice, as bytes" * 1000
SHA = hashlib.sha256(BODY).hexdigest()


@contextmanager
def serve(files: dict[str, bytes]) -> Iterator[tuple[str, list[str]]]:
    """A local server of `files`, and the list of the paths that it was asked for."""
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append(self.path)
            body = files.get(self.path)
            if body is None:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class FetchFileTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.downloads = Path(self.tmp.name)
        self.messages: list[str] = []

    def item(self, base: str, sha: str = SHA, size: int = len(BODY)) -> PinnedFile:
        return PinnedFile("voice-one", "voice.onnx", f"{base}/voice.onnx", sha, size, "CC0")

    def test_downloads_into_a_folder_of_its_own_and_checks_the_pin(self) -> None:
        with serve({"/voice.onnx": BODY}) as (base, _requests):
            path = fetch_file(self.item(base), self.downloads, self.messages.append)

        self.assertEqual(path, self.downloads / "voice-one" / "voice.onnx")
        self.assertEqual(path.read_bytes(), BODY)
        self.assertEqual(sorted(p.name for p in path.parent.iterdir()), ["voice.onnx"])

    def test_a_second_run_downloads_nothing(self) -> None:
        with serve({"/voice.onnx": BODY}) as (base, requests):
            fetch_file(self.item(base), self.downloads, self.messages.append)
            fetch_file(self.item(base), self.downloads, self.messages.append)

        self.assertEqual(requests, ["/voice.onnx"])
        self.assertIn("already downloaded", self.messages[-1])

    def test_a_file_that_is_not_the_pinned_one_is_deleted_and_stops_the_run(self) -> None:
        with (
            serve({"/voice.onnx": b"something else"}) as (base, _requests),
            self.assertRaisesRegex(DownloadError, "not the pinned"),
        ):
            fetch_file(self.item(base), self.downloads, self.messages.append)

        self.assertEqual(list((self.downloads / "voice-one").iterdir()), [])

    def test_a_damaged_file_in_the_cache_is_downloaded_again(self) -> None:
        folder = self.downloads / "voice-one"
        folder.mkdir()
        (folder / "voice.onnx").write_bytes(b"x" * len(BODY))

        with serve({"/voice.onnx": BODY}) as (base, requests):
            path = fetch_file(self.item(base), self.downloads, self.messages.append)

        self.assertEqual(requests, ["/voice.onnx"])
        self.assertEqual(path.read_bytes(), BODY)

    def test_a_server_that_does_not_answer_is_an_error_with_the_url(self) -> None:
        with (
            serve({}) as (base, _requests),
            self.assertRaisesRegex(DownloadError, "voice.onnx"),
        ):
            fetch_file(self.item(base), self.downloads, self.messages.append)

        self.assertEqual(list((self.downloads / "voice-one").iterdir()), [])


class TreeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def write(self, name: str, content: bytes) -> None:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def test_the_digest_does_not_depend_on_the_order_of_the_files(self) -> None:
        entries = [("b.wav", "22"), ("a.wav", "11")]

        self.assertEqual(tree_digest(entries), tree_digest(reversed(entries)))
        self.assertNotEqual(tree_digest(entries), tree_digest([("a.wav", "11"), ("b.wav", "23")]))

    def test_a_folder_that_holds_the_pinned_files_is_not_downloaded_again(self) -> None:
        folder = self.root / "downloads" / "tree-one"
        self.write("downloads/tree-one/noise/one.parquet", b"first")
        self.write("downloads/tree-one/noise/two.parquet", b"second")
        count, digest = local_tree_digest(folder, ["noise/*.parquet"])
        tree = HubTree("tree-one", "owner/name", "a" * 40, ("noise/*.parquet",), 2, 11, digest, "x")
        messages: list[str] = []

        found = fetch_tree(tree, self.root / "downloads", messages.append)

        self.assertEqual((count, found), (2, folder))
        self.assertIn("already downloaded", messages[-1])


class ExtractEncodersTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def archive(self, names: list[str]) -> Path:
        path = self.root / "encoders.tar.gz"
        with tarfile.open(path, "w:gz") as tar:
            for name in names:
                data = b"weights"
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return path

    def test_unpacks_once(self) -> None:
        archive = self.archive(["encoders/standard/model.safetensors", "encoders/micro/m.bin"])
        target = self.root / "extracted"

        first = extract_encoders(archive, target)
        archive.unlink()
        second = extract_encoders(archive, target)

        self.assertEqual(first, target / "encoders")
        self.assertEqual(second, first)
        self.assertTrue((first / "standard" / "model.safetensors").is_file())

    def test_refuses_a_file_that_would_leave_the_folder(self) -> None:
        archive = self.archive(["encoders/standard/model.safetensors", "../escaped.txt"])
        target = self.root / "extracted"

        with self.assertRaises(DownloadError):
            extract_encoders(archive, target)

        self.assertFalse((self.root / "escaped.txt").exists())

    def test_refuses_an_archive_without_the_standard_encoder(self) -> None:
        archive = self.archive(["encoders/micro/m.bin"])

        with self.assertRaisesRegex(DownloadError, "standard"):
            extract_encoders(archive, self.root / "extracted")


if __name__ == "__main__":
    unittest.main()
