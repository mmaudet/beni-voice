"""Tests of the command line: what serve asks for, and what reading the command line starts.

serve asks for a port, a wired limit and a residency refresh. Importing the command line starts no
MLX, so that serve can set what MLX reads before it imports the engine.
"""

import argparse
import builtins
import contextlib
import importlib
import io
import logging
import os
import shutil
import subprocess
import sys
import unittest
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

import mlx.core as mx
from fake_mac import MAC_DEVICE_INFO, REFUSAL_OF_20_GIB, RESIDENCY_REFRESH_VARIABLE

from beni_transcription import cli, engine, server

# The engine imports MLX, and the server imports the engine.
MODULES_THAT_IMPORT_MLX = {"beni_transcription.engine", "beni_transcription.server"}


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


def serve_with_nothing_loaded(*arguments: str) -> mock.Mock:
    """Runs main for `beni-transcription serve <arguments>` with the loader and the server faked.

    Returns the fake of load_engine, as the engine module has it, which main imports from there.
    """
    with (
        ffmpeg_found_and_logging_left_alone(),
        mock.patch.object(engine, "load_engine") as load_engine,
        mock.patch.object(server, "serve"),
        serve_command_line(*arguments),
    ):
        cli.main()
    return load_engine


class ServeCommandTest(unittest.TestCase):
    def test_listens_on_8775_by_default_off_the_ports_of_nebi_and_mcp_twake_ai(self) -> None:
        self.assertEqual(parse_serve_arguments().port, 8775)

    def test_asks_for_no_wired_limit_by_default(self) -> None:
        self.assertEqual(parse_serve_arguments().wired_limit_gib, 0)

    def test_takes_the_wired_limit_in_gib(self) -> None:
        self.assertEqual(parse_serve_arguments("--wired-limit-gib", "3.5").wired_limit_gib, 3.5)

    def test_works_out_the_wired_limit_in_whole_bytes_once(self) -> None:
        for arguments, expected_bytes in (
            ((), 0),
            (("--wired-limit-gib", "0"), 0),
            (("--wired-limit-gib", "3.5"), 3_758_096_384),
            # A byte is 9.3e-10 GiB: a limit of under half a byte rounds to none, one of a byte
            # and a little more rounds to one.
            (("--wired-limit-gib", "1e-10"), 0),
            (("--wired-limit-gib", "1e-9"), 1),
        ):
            with self.subTest(arguments=arguments):
                self.assertEqual(
                    parse_serve_arguments(*arguments).wired_limit_bytes, expected_bytes
                )

    def test_refuses_a_wired_limit_that_is_not_a_number_of_gib_or_is_below_zero(self) -> None:
        for text in ("-1", "-0.5", "many", "", "nan", "inf", "-inf"):
            with self.subTest(text=text):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as refused:
                    parse_serve_arguments("--wired-limit-gib", text)

                self.assertEqual(refused.exception.code, 2)
                self.assertIn("--wired-limit-gib", stderr.getvalue())

    def test_asks_for_no_residency_refresh_by_default(self) -> None:
        self.assertEqual(parse_serve_arguments().residency_refresh_ms, 0)

    def test_takes_the_residency_refresh_in_whole_milliseconds(self) -> None:
        for text, expected_ms in (("0", 0), ("1000", 1000), ("2147483647", 2_147_483_647)):
            with self.subTest(text=text):
                arguments = parse_serve_arguments(
                    "--wired-limit-gib", "4", "--residency-refresh-ms", text
                )

                self.assertEqual(arguments.residency_refresh_ms, expected_ms)

    def test_refuses_a_residency_refresh_that_mlx_cannot_read_as_milliseconds(self) -> None:
        # MLX reads the interval with atoi into a C int, so one past the largest int would wrap.
        for text in ("-1", "-1000", "0.5", "1e3", "many", "", "nan", "inf", "2147483648"):
            with self.subTest(text=text):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as refused:
                    parse_serve_arguments("--wired-limit-gib", "4", "--residency-refresh-ms", text)

                self.assertEqual(refused.exception.code, 2)
                self.assertIn("--residency-refresh-ms", stderr.getvalue())

    def test_refuses_a_residency_refresh_without_a_wired_limit_as_it_would_do_nothing(self) -> None:
        # The last limit is under half a byte, which rounds to 0 bytes: none, whatever it reads.
        for arguments in ((), ("--wired-limit-gib", "0"), ("--wired-limit-gib", "1e-10")):
            with self.subTest(arguments=arguments):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as refused:
                    parse_serve_arguments(*arguments, "--residency-refresh-ms", "1000")

                self.assertEqual(refused.exception.code, 2)
                self.assertIn(
                    "--residency-refresh-ms 1000 is refused without a wired limit above 0 bytes",
                    stderr.getvalue(),
                )
                self.assertIn("with no wired limit it would do nothing", stderr.getvalue())

    def test_takes_a_residency_refresh_with_a_wired_limit_of_one_byte_which_is_one(self) -> None:
        arguments = parse_serve_arguments(
            "--wired-limit-gib", "1e-9", "--residency-refresh-ms", "1000"
        )

        self.assertEqual(arguments.residency_refresh_ms, 1000)

    def test_takes_a_residency_refresh_of_0_without_a_wired_limit_as_it_sets_none(self) -> None:
        arguments = parse_serve_arguments("--residency-refresh-ms", "0")

        self.assertEqual(arguments.residency_refresh_ms, 0)


class ServeWiredLimitTest(unittest.TestCase):
    def test_gives_the_engine_the_wired_limit_in_bytes(self) -> None:
        for arguments, expected_bytes in (
            ((), 0),
            (("--wired-limit-gib", "0"), 0),
            (("--wired-limit-gib", "3.5"), 3_758_096_384),
            (("--wired-limit-gib", "4.2"), 4_509_715_661),
        ):
            with self.subTest(arguments=arguments):
                load_engine = serve_with_nothing_loaded(*arguments)

                load_engine.assert_called_once_with(expected_bytes, residency_refresh_ms=0)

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


def imports_mlx(module: str) -> bool:
    """Whether importing a module imports MLX: MLX, parakeet-mlx, or what imports them."""
    return module in MODULES_THAT_IMPORT_MLX or module.split(".")[0] in ("mlx", "parakeet_mlx")


@contextlib.contextmanager
def imports_noted_with_the_refresh_in_the_environment() -> Iterator[list[tuple[str, str | None]]]:
    """Notes each import that runs: its module, and what the environment holds for MLX's refresh.

    It notes the import statements and the calls of importlib.import_module. The tests imported
    MLX long ago, so no import here starts its device. What decides whether a fresh process of the
    service starts MLX with the refresh is what its environment holds as the first import of MLX,
    or of what imports it, runs: that is what this notes.
    """
    noted: list[tuple[str, str | None]] = []
    real_import = builtins.__import__
    real_import_module = importlib.import_module

    def note_and_import(name: str, *args: Any, **kwargs: Any) -> ModuleType:
        noted.append((name, os.environ.get(RESIDENCY_REFRESH_VARIABLE)))
        return real_import(name, *args, **kwargs)

    def note_and_import_module(name: str, package: str | None = None) -> ModuleType:
        noted.append((name, os.environ.get(RESIDENCY_REFRESH_VARIABLE)))
        return real_import_module(name, package)

    with (
        mock.patch.object(builtins, "__import__", note_and_import),
        mock.patch.object(importlib, "import_module", note_and_import_module),
    ):
        yield noted


class ServeResidencyRefreshTest(unittest.TestCase):
    def setUp(self) -> None:
        # main sets variables of this process, which the tests put back as they were.
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)

    def test_tells_the_engine_the_interval_that_it_set(self) -> None:
        load_engine = serve_with_nothing_loaded(
            "--wired-limit-gib", "4", "--residency-refresh-ms", "1000"
        )

        load_engine.assert_called_once_with(4 * 1024**3, residency_refresh_ms=1000)

    def test_sets_the_variable_that_mlx_reads_to_the_interval(self) -> None:
        serve_with_nothing_loaded("--wired-limit-gib", "4", "--residency-refresh-ms", "1000")

        self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "1000")

    def test_sets_the_interval_over_what_the_environment_already_holds(self) -> None:
        os.environ[RESIDENCY_REFRESH_VARIABLE] = "250"

        serve_with_nothing_loaded("--wired-limit-gib", "4", "--residency-refresh-ms", "1000")

        self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "1000")

    def test_sets_none_and_leaves_the_environment_as_it_is_by_default(self) -> None:
        for held in (None, "250", "0"):
            with self.subTest(held=held):
                os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)
                if held is not None:
                    os.environ[RESIDENCY_REFRESH_VARIABLE] = held

                serve_with_nothing_loaded("--wired-limit-gib", "4")

                self.assertEqual(os.environ.get(RESIDENCY_REFRESH_VARIABLE), held)

    def test_sets_the_variable_before_anything_imports_mlx(self) -> None:
        with imports_noted_with_the_refresh_in_the_environment() as imports:
            serve_with_nothing_loaded("--wired-limit-gib", "4", "--residency-refresh-ms", "1000")

        mlx_imports = [(name, held) for name, held in imports if imports_mlx(name)]
        # The engine and the server are what serve imports, and what imports MLX in a fresh
        # process: a run that did not import them would check nothing.
        self.assertEqual(
            {name for name, _ in mlx_imports} & MODULES_THAT_IMPORT_MLX, MODULES_THAT_IMPORT_MLX
        )
        before_the_variable = [name for name, held in mlx_imports if held != "1000"]
        self.assertEqual(before_the_variable, [], "imports of MLX that ran before it was set")

    def test_is_refused_without_a_wired_limit_before_it_sets_anything_or_loads_the_model(
        self,
    ) -> None:
        # The second has a limit that rounds to 0 bytes, which sets none, so it is refused too.
        for limit in ((), ("--wired-limit-gib", "1e-10")):
            with (
                self.subTest(limit=limit),
                ffmpeg_found_and_logging_left_alone(),
                mock.patch.object(engine, "load_engine") as load_engine,
                mock.patch.object(server, "serve") as serve,
                serve_command_line(*limit, "--residency-refresh-ms", "1000"),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as refused,
            ):
                cli.main()

            self.assertEqual(refused.exception.code, 2)
            self.assertNotIn(RESIDENCY_REFRESH_VARIABLE, os.environ)
            load_engine.assert_not_called()
            serve.assert_not_called()


class ImportingTheCommandLineTest(unittest.TestCase):
    def test_imports_no_mlx_which_starts_its_device_as_it_is_imported(self) -> None:
        # In a process of its own: this one imported MLX long ago, as the tests in it need it. It
        # looks for the package where this process found it, however the package is installed.
        source = Path(cli.__file__).parent.parent
        code = (
            "import sys\n"
            f"sys.path.insert(0, {str(source)!r})\n"
            "import beni_transcription.cli\n"
            "print(sorted(name for name in sys.modules if name.split('.')[0] == 'mlx'))\n"
        )

        imported = subprocess.run(
            [sys.executable, "-I", "-c", code], capture_output=True, text=True, check=True
        )

        self.assertEqual(imported.stdout.strip(), "[]")


if __name__ == "__main__":
    unittest.main()
