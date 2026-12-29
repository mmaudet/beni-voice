"""Tests of the command line: what serve asks for, and what reading the command line starts.

serve asks for a port, a wired limit and a residency refresh, and with no flag for a wired limit of
1.20 GiB and a refresh every 1,000 ms. Importing the command line starts no MLX, so that serve can
set what MLX reads before it imports the engine.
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
from fake_mac import (
    CALLS_WITHOUT_A_WIRED_LIMIT,
    MAC_DEVICE_INFO,
    REFUSAL_OF_20_GIB,
    RESIDENCY_REFRESH_VARIABLE,
    faked_loading,
)

from beni_transcription import cli, engine, server

# The engine imports MLX, and the server imports the engine.
MODULES_THAT_IMPORT_MLX = {"beni_transcription.engine", "beni_transcription.server"}

# What serve asks for when the command line gives no flag. They are written out here, and not taken
# from the service, so that a typo there would not pass: 1.20 GiB is 1,288,490,189 bytes once
# rounded, and a refresh every 1,000 ms.
DEFAULT_WIRED_LIMIT_BYTES = 1_288_490_189
DEFAULT_RESIDENCY_REFRESH_MS = 1000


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

    def test_asks_for_a_wired_limit_of_1_20_gib_by_default(self) -> None:
        arguments = parse_serve_arguments()

        self.assertEqual(arguments.wired_limit_gib, 1.2)
        self.assertEqual(arguments.wired_limit_bytes, DEFAULT_WIRED_LIMIT_BYTES)

    def test_takes_the_wired_limit_in_gib(self) -> None:
        self.assertEqual(parse_serve_arguments("--wired-limit-gib", "3.5").wired_limit_gib, 3.5)

    def test_works_out_the_wired_limit_in_whole_bytes_once(self) -> None:
        for arguments, expected_bytes in (
            ((), DEFAULT_WIRED_LIMIT_BYTES),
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

    def refusal_of(self, *arguments: str) -> str:
        """What the command line writes to stderr as it refuses `serve <arguments>` with exit 2."""
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as refused:
            parse_serve_arguments(*arguments)

        self.assertEqual(refused.exception.code, 2)
        return stderr.getvalue()

    def test_refuses_a_wired_limit_that_is_not_a_number_of_gib_or_is_below_zero(self) -> None:
        for text in ("-1", "-0.5", "many", "", "nan", "inf", "-inf"):
            with self.subTest(text=text):
                self.assertIn("--wired-limit-gib", self.refusal_of("--wired-limit-gib", text))

    def test_asks_for_a_residency_refresh_every_1000_ms_by_default(self) -> None:
        self.assertEqual(parse_serve_arguments().residency_refresh_ms, DEFAULT_RESIDENCY_REFRESH_MS)

    def test_keeps_the_default_refresh_with_any_wired_limit_above_0_bytes(self) -> None:
        # The last limit is a byte, the least that is one.
        for limit in ("1.20", "3.5", "17", "1e-9"):
            with self.subTest(limit=limit):
                arguments = parse_serve_arguments("--wired-limit-gib", limit)

                self.assertEqual(arguments.residency_refresh_ms, DEFAULT_RESIDENCY_REFRESH_MS)

    def test_takes_the_refresh_to_0_with_the_wired_limit_as_it_would_do_nothing_without_one(
        self,
    ) -> None:
        # The last limit is under half a byte, which rounds to 0 bytes: none, whatever it reads.
        for limit in ("0", "0.0", "1e-10"):
            with self.subTest(limit=limit):
                arguments = parse_serve_arguments("--wired-limit-gib", limit)

                self.assertEqual(arguments.wired_limit_bytes, 0)
                self.assertEqual(arguments.residency_refresh_ms, 0)

    def test_takes_the_residency_refresh_in_whole_milliseconds(self) -> None:
        for text, expected_ms in (("0", 0), ("1000", 1000), ("2147483647", 2_147_483_647)):
            with self.subTest(text=text):
                arguments = parse_serve_arguments(
                    "--wired-limit-gib", "4", "--residency-refresh-ms", text
                )

                self.assertEqual(arguments.residency_refresh_ms, expected_ms)

    def test_refuses_a_residency_refresh_that_mlx_cannot_read_as_milliseconds(self) -> None:
        # MLX reads the interval with atoi into a C int (get_env in mlx/config.cpp at v0.32.5), so
        # one past the largest int wraps: on macOS 27.3, on 2026-12-29, atoi turned 2147483648
        # into -2147483648.
        for text in ("-1", "-1000", "0.5", "1e3", "many", "", "nan", "inf", "2147483648"):
            with self.subTest(text=text):
                refusal = self.refusal_of("--wired-limit-gib", "4", "--residency-refresh-ms", text)

                self.assertIn("--residency-refresh-ms", refusal)

    def test_refuses_a_residency_refresh_above_0_with_no_wired_limit_as_it_would_do_nothing(
        self,
    ) -> None:
        # The last limit is under half a byte, which rounds to 0 bytes: none, whatever it reads.
        for limit in ("0", "1e-10"):
            for refresh in ("1", "1000"):
                with self.subTest(limit=limit, refresh=refresh):
                    refusal = self.refusal_of(
                        "--wired-limit-gib", limit, "--residency-refresh-ms", refresh
                    )

                    self.assertIn(
                        f"--residency-refresh-ms {refresh} is refused without a wired limit "
                        "above 0 bytes, which --wired-limit-gib gives",
                        refusal,
                    )
                    self.assertIn("with no wired limit it would do nothing", refusal)

    def test_takes_a_residency_refresh_above_0_with_the_default_wired_limit(self) -> None:
        # Before the wired limit was on by default, this was refused for having no limit.
        arguments = parse_serve_arguments("--residency-refresh-ms", "250")

        self.assertEqual(arguments.wired_limit_bytes, DEFAULT_WIRED_LIMIT_BYTES)
        self.assertEqual(arguments.residency_refresh_ms, 250)

    def test_takes_a_residency_refresh_with_a_wired_limit_of_one_byte_which_is_one(self) -> None:
        arguments = parse_serve_arguments(
            "--wired-limit-gib", "1e-9", "--residency-refresh-ms", "1000"
        )

        self.assertEqual(arguments.residency_refresh_ms, 1000)

    def test_takes_a_residency_refresh_of_0_as_it_keeps_the_wired_limit_and_sets_no_refresh(
        self,
    ) -> None:
        # An explicit 0 is not the default: the default, 1000, comes only with no refresh given.
        arguments = parse_serve_arguments("--residency-refresh-ms", "0")

        self.assertEqual(arguments.wired_limit_bytes, DEFAULT_WIRED_LIMIT_BYTES)
        self.assertEqual(arguments.residency_refresh_ms, 0)

    def test_takes_a_residency_refresh_of_0_with_no_wired_limit_as_both_set_none(self) -> None:
        arguments = parse_serve_arguments("--wired-limit-gib", "0", "--residency-refresh-ms", "0")

        self.assertEqual(arguments.wired_limit_bytes, 0)
        self.assertEqual(arguments.residency_refresh_ms, 0)

    def test_gives_the_defaults_in_the_help_of_both_flags(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout), self.assertRaises(SystemExit) as helped:
            parse_serve_arguments("--help")

        self.assertEqual(helped.exception.code, 0)
        # The help wraps its lines, so the words are read as one line.
        help_text = " ".join(stdout.getvalue().split())
        self.assertIn("the default is 1.20 GiB", help_text)
        self.assertIn("the default is 1000 ms", help_text)


class RunsServeTestCase(unittest.TestCase):
    """A test that runs main for serve, which sets MLX's refresh variable in this process.

    Each test starts with none in the environment, whatever the shell that runs the tests exports,
    and the environment is put back as it was.
    """

    def setUp(self) -> None:
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)


class ServeWiredLimitTest(RunsServeTestCase):
    def test_gives_the_engine_the_wired_limit_in_bytes_and_the_refresh_that_goes_with_it(
        self,
    ) -> None:
        for arguments, expected_bytes, expected_refresh_ms in (
            ((), DEFAULT_WIRED_LIMIT_BYTES, DEFAULT_RESIDENCY_REFRESH_MS),
            (("--wired-limit-gib", "0"), 0, 0),
            (("--wired-limit-gib", "3.5"), 3_758_096_384, DEFAULT_RESIDENCY_REFRESH_MS),
            (("--wired-limit-gib", "4.2"), 4_509_715_661, DEFAULT_RESIDENCY_REFRESH_MS),
            (("--wired-limit-gib", "1e-10"), 0, 0),
            (("--residency-refresh-ms", "0"), DEFAULT_WIRED_LIMIT_BYTES, 0),
        ):
            with self.subTest(arguments=arguments):
                load_engine = serve_with_nothing_loaded(*arguments)

                load_engine.assert_called_once_with(
                    expected_bytes, residency_refresh_ms=expected_refresh_ms
                )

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


class ServeResidencyRefreshTest(RunsServeTestCase):
    def test_tells_the_engine_the_interval_that_it_set(self) -> None:
        # An interval that is not the default, so that the default would not pass for it.
        load_engine = serve_with_nothing_loaded(
            "--wired-limit-gib", "4", "--residency-refresh-ms", "250"
        )

        load_engine.assert_called_once_with(4 * 1024**3, residency_refresh_ms=250)

    def test_tells_the_engine_the_default_interval_when_the_command_line_gives_none(self) -> None:
        load_engine = serve_with_nothing_loaded()

        load_engine.assert_called_once_with(
            DEFAULT_WIRED_LIMIT_BYTES, residency_refresh_ms=DEFAULT_RESIDENCY_REFRESH_MS
        )

    def test_sets_the_variable_that_mlx_reads_to_the_interval(self) -> None:
        serve_with_nothing_loaded("--wired-limit-gib", "4", "--residency-refresh-ms", "250")

        self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "250")

    def test_sets_the_variable_to_1000_by_default(self) -> None:
        serve_with_nothing_loaded()

        self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "1000")

    def test_sets_the_interval_over_what_the_environment_already_holds(self) -> None:
        for arguments, expected in (
            (("--wired-limit-gib", "4", "--residency-refresh-ms", "1000"), "1000"),
            (("--residency-refresh-ms", "500"), "500"),
            # The default is an interval that the service sets too.
            ((), "1000"),
        ):
            with self.subTest(arguments=arguments):
                os.environ[RESIDENCY_REFRESH_VARIABLE] = "250"

                serve_with_nothing_loaded(*arguments)

                self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], expected)

    def test_sets_none_and_leaves_the_environment_as_it_is_when_the_refresh_is_turned_off(
        self,
    ) -> None:
        # The refresh is off with a refresh of 0, and by a wired limit of 0 bytes, which it follows.
        for arguments in (
            ("--residency-refresh-ms", "0"),
            ("--wired-limit-gib", "4", "--residency-refresh-ms", "0"),
            ("--wired-limit-gib", "0"),
            ("--wired-limit-gib", "1e-10"),
            ("--wired-limit-gib", "0", "--residency-refresh-ms", "0"),
        ):
            for held in (None, "250", "0"):
                with self.subTest(arguments=arguments, held=held):
                    os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)
                    if held is not None:
                        os.environ[RESIDENCY_REFRESH_VARIABLE] = held

                    serve_with_nothing_loaded(*arguments)

                    self.assertEqual(os.environ.get(RESIDENCY_REFRESH_VARIABLE), held)

    def test_sets_the_variable_before_anything_imports_mlx(self) -> None:
        # The first has no flag: it is how the presenter, the self-test and the end-to-end tests
        # start the service, and they set the default interval.
        for arguments, interval in (
            ((), "1000"),
            (("--wired-limit-gib", "4", "--residency-refresh-ms", "250"), "250"),
        ):
            with self.subTest(arguments=arguments):
                os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)

                with imports_noted_with_the_refresh_in_the_environment() as imports:
                    serve_with_nothing_loaded(*arguments)

                mlx_imports = [(name, held) for name, held in imports if imports_mlx(name)]
                # The engine and the server are what serve imports, and what imports MLX in a
                # fresh process: a run that did not import them would check nothing.
                self.assertEqual(
                    {name for name, _ in mlx_imports} & MODULES_THAT_IMPORT_MLX,
                    MODULES_THAT_IMPORT_MLX,
                )
                before_the_variable = [name for name, held in mlx_imports if held != interval]
                self.assertEqual(
                    before_the_variable, [], "imports of MLX that ran before it was set"
                )

    def test_is_refused_with_no_wired_limit_before_it_sets_anything_or_loads_the_model(
        self,
    ) -> None:
        # The second has a limit that rounds to 0 bytes, which sets none, so it is refused too.
        for limit in (("--wired-limit-gib", "0"), ("--wired-limit-gib", "1e-10")):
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


class ServeStartupTest(RunsServeTestCase):
    """What serve asks of MLX, and what its startup log says, with the real engine on a faked Mac.

    Only what the Mac says, MLX's calls, the model's loader and the server are faked.
    """

    def serve_with_the_mac_faked(self, *arguments: str) -> tuple[mock.Mock, list[str]]:
        """Runs main for `serve <arguments>`. Returns MLX's calls in order, and the engine's log."""
        with (
            ffmpeg_found_and_logging_left_alone(),
            faked_loading() as manager,
            mock.patch.object(server, "serve"),
            serve_command_line(*arguments),
            self.assertLogs(engine.logger, level="INFO") as logs,
        ):
            cli.main()
        return manager, [record.getMessage() for record in logs.records]

    def test_wires_1_20_gib_before_the_model_loads_and_logs_it_with_the_refresh_by_default(
        self,
    ) -> None:
        calls, log = self.serve_with_the_mac_faked()

        self.assertEqual(
            calls.mock_calls,
            [mock.call.set_wired_limit(DEFAULT_WIRED_LIMIT_BYTES), *CALLS_WITHOUT_A_WIRED_LIMIT],
        )
        self.assertEqual(
            log,
            [
                "MLX wired limit set to 1.20 GiB (1288490189 bytes), "
                "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
                f"with {RESIDENCY_REFRESH_VARIABLE}=1000 in the environment, set by the service",
                "MLX holds 1.30 GiB (1400000000 bytes) of active memory once the model is warm, "
                "with a wired limit of 1.20 GiB (1288490189 bytes)",
            ],
        )

    def test_sets_no_wired_limit_and_no_refresh_with_a_wired_limit_of_0(self) -> None:
        calls, log = self.serve_with_the_mac_faked("--wired-limit-gib", "0")

        self.assertEqual(calls.mock_calls, CALLS_WITHOUT_A_WIRED_LIMIT)
        self.assertNotIn(RESIDENCY_REFRESH_VARIABLE, os.environ)
        self.assertEqual(
            log,
            [
                "MLX holds 1.30 GiB (1400000000 bytes) of active memory once the model is warm, "
                "with no wired limit"
            ],
        )

    def test_keeps_the_wired_limit_and_sets_no_refresh_with_a_refresh_of_0(self) -> None:
        calls, log = self.serve_with_the_mac_faked("--residency-refresh-ms", "0")

        self.assertEqual(
            calls.mock_calls,
            [mock.call.set_wired_limit(DEFAULT_WIRED_LIMIT_BYTES), *CALLS_WITHOUT_A_WIRED_LIMIT],
        )
        self.assertNotIn(RESIDENCY_REFRESH_VARIABLE, os.environ)
        self.assertEqual(
            log[0],
            "MLX wired limit set to 1.20 GiB (1288490189 bytes), "
            "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
            f"with no {RESIDENCY_REFRESH_VARIABLE} in the environment",
        )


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
