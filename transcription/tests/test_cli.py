"""Tests of the command line: the port that serve listens on, and the wired limit it asks for."""

import argparse
import contextlib
import io
import logging
import shutil
import subprocess
import sys
import unittest
from collections.abc import Iterator
from unittest import mock

import mlx.core as mx
from fake_mac import MAC_DEVICE_INFO, REFUSAL_OF_20_GIB

from beni_transcription import cli, engine, server


@contextlib.contextmanager
def serve_command_line(*arguments: str) -> Iterator[None]:
    """Makes sys.argv what `beni-transcription serve <arguments>` runs with."""
    with mock.patch.object(sys, "argv", ["beni-transcription", "serve", *arguments]):
        yield


def parse_serve_arguments(*arguments: str) -> argparse.Namespace:
    with serve_command_line(*arguments):
        return cli._parse_args()


@contextlib.contextmanager
def ffmpeg_found_and_logging_left_alone() -> Iterator[None]:
    """Fakes what main does before it loads the engine: it finds ffmpeg, and it sets up logging.

    ffmpeg is found whether or not this Mac has it, and the root logger is left as the test run
    has it.
    """
    with (
        mock.patch.object(shutil, "which", return_value="/usr/bin/ffmpeg"),
        mock.patch.object(logging, "basicConfig"),
    ):
        yield


class ServeCommandTest(unittest.TestCase):
    def test_listens_on_8775_by_default_off_the_ports_of_nebi_and_mcp_twake_ai(self) -> None:
        self.assertEqual(parse_serve_arguments().port, 8775)

    def test_asks_for_no_wired_limit_by_default(self) -> None:
        self.assertEqual(parse_serve_arguments().wired_limit_gib, 0)

    def test_takes_the_wired_limit_in_gib(self) -> None:
        self.assertEqual(parse_serve_arguments("--wired-limit-gib", "3.5").wired_limit_gib, 3.5)

    def test_refuses_a_wired_limit_that_is_not_a_number_of_gib_or_is_below_zero(self) -> None:
        for text in ("-1", "-0.5", "many", "", "nan", "inf", "-inf"):
            with self.subTest(text=text):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as refused:
                    parse_serve_arguments("--wired-limit-gib", text)

                self.assertEqual(refused.exception.code, 2)
                self.assertIn("--wired-limit-gib", stderr.getvalue())


class ServeWiredLimitTest(unittest.TestCase):
    def test_gives_the_engine_the_wired_limit_in_bytes(self) -> None:
        for arguments, expected_bytes in (
            ((), 0),
            (("--wired-limit-gib", "0"), 0),
            (("--wired-limit-gib", "3.5"), 3_758_096_384),
            (("--wired-limit-gib", "4.2"), 4_509_715_661),
        ):
            with (
                self.subTest(arguments=arguments),
                ffmpeg_found_and_logging_left_alone(),
                mock.patch.object(engine, "load_engine") as load_engine,
                mock.patch.object(server, "serve"),
                serve_command_line(*arguments),
            ):
                cli.main()

                load_engine.assert_called_once_with(expected_bytes)

    def test_exits_with_the_macs_limit_before_it_loads_the_model_when_the_mac_refuses(self) -> None:
        # The engine is the real one, up to the refusal: only what the Mac says, the model's
        # loader and the server are faked.
        with (
            ffmpeg_found_and_logging_left_alone(),
            mock.patch.object(mx, "device_info", return_value=MAC_DEVICE_INFO),
            mock.patch.object(engine, "from_pretrained") as from_pretrained,
            mock.patch.object(server, "serve") as serve,
            serve_command_line("--wired-limit-gib", "20"),
            self.assertRaises(SystemExit) as refused,
        ):
            cli.main()

        self.assertEqual(
            refused.exception.code, f"--wired-limit-gib 20 is refused: {REFUSAL_OF_20_GIB}."
        )
        from_pretrained.assert_not_called()
        serve.assert_not_called()


class ImportingTheCommandLineTest(unittest.TestCase):
    def test_imports_no_mlx_which_starts_its_device_as_it_is_imported(self) -> None:
        # In a process of its own: this one imported MLX long ago, as the tests in it need it.
        code = (
            "import sys\n"
            "import beni_transcription.cli\n"
            "print(sorted(name for name in sys.modules if name.split('.')[0] == 'mlx'))\n"
        )

        imported = subprocess.run(
            [sys.executable, "-I", "-c", code], capture_output=True, text=True, check=True
        )

        self.assertEqual(imported.stdout.strip(), "[]")


if __name__ == "__main__":
    unittest.main()
