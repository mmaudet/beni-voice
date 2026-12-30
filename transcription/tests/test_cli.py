"""Tests of the command line: what serve asks for, and what reading the command line starts.

serve asks for a port, a wired limit, a residency refresh and a time after which the model that has
been left alone gets an idle inference. With no flag, it asks for a wired limit of 1.20 GiB, a
refresh every 1,000 ms and an idle inference every 30 s. It also has huggingface_hub keep off the
Hub, which download does not. Importing the command line starts no MLX and imports no
huggingface_hub, so that serve can set what they read before it imports the engine.
"""

import argparse
import builtins
import contextlib
import importlib
import io
import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

import mlx.core as mx
from fake_loading import (
    CALLS_WITHOUT_A_WIRED_LIMIT,
    HUB_OFFLINE_VARIABLE,
    OwnEnvironmentTestCase,
    calls_with_a_wired_limit,
    faked_loading,
)
from fake_mac import MAC_DEVICE_INFO, REFUSAL_OF_20_GIB, RESIDENCY_REFRESH_VARIABLE

from beni_transcription import cli, engine, server

# What serve imports: the engine, which imports MLX, parakeet-mlx and huggingface_hub, and the
# server, which imports the engine.
MODULES_IMPORTED_BY_SERVE = {"beni_transcription.engine", "beni_transcription.server"}

# What serve asks for when the command line gives no flag. They are written out here, and not taken
# from the service, so that a typo there would not pass: 1.20 GiB is 1,288,490,189 bytes once
# rounded, a refresh every 1,000 ms, and an idle inference every 30 s.
DEFAULT_WIRED_LIMIT_BYTES = 1_288_490_189
DEFAULT_RESIDENCY_REFRESH_MS = 1000
DEFAULT_IDLE_INFERENCE_EVERY_S = 30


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


def run_download_with_nothing_downloaded() -> mock.Mock:
    """Runs main for `beni-transcription download` with the download faked. Returns that fake."""
    with (
        mock.patch.object(logging, "basicConfig"),
        mock.patch.object(engine, "download_model") as download_model,
        mock.patch.object(sys, "argv", ["beni-transcription", "download"]),
    ):
        cli.main()
    return download_model


def run_serve_with_nothing_loaded(*arguments: str) -> tuple[mock.Mock, mock.Mock]:
    """Runs main for `beni-transcription serve <arguments>` with the loader and the server faked.

    Returns the fakes of load_engine and of serve, as the engine and server modules have them,
    which main imports from there.
    """
    with (
        ffmpeg_found_and_logging_left_alone(),
        mock.patch.object(engine, "load_engine") as load_engine,
        mock.patch.object(server, "serve") as serve,
        serve_command_line(*arguments),
    ):
        cli.main()
    return load_engine, serve


def serve_with_nothing_loaded(*arguments: str) -> mock.Mock:
    """Runs main as run_serve_with_nothing_loaded does. Returns the fake of load_engine."""
    load_engine, _ = run_serve_with_nothing_loaded(*arguments)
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

    def read_help(self) -> str:
        """What `serve --help` writes to stdout, with its wrapped lines read as one line."""
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout), self.assertRaises(SystemExit) as helped:
            parse_serve_arguments("--help")

        self.assertEqual(helped.exception.code, 0)
        return " ".join(stdout.getvalue().split())

    def test_gives_the_defaults_in_the_help_of_both_flags(self) -> None:
        help_text = self.read_help()

        self.assertIn("the default is 1.20 GiB", help_text)
        self.assertIn("the default is 1000 ms", help_text)

    def test_runs_an_idle_inference_every_30_seconds_by_default(self) -> None:
        self.assertEqual(
            parse_serve_arguments().idle_inference_every_s, DEFAULT_IDLE_INFERENCE_EVERY_S
        )

    def test_takes_the_idle_inference_interval_in_whole_seconds(self) -> None:
        for text, expected_seconds in (("0", 0), ("1", 1), ("30", 30), ("86400", 86_400)):
            with self.subTest(text=text):
                arguments = parse_serve_arguments("--idle-inference-every-s", text)

                self.assertEqual(arguments.idle_inference_every_s, expected_seconds)

    def test_refuses_an_idle_inference_interval_that_is_not_whole_seconds_or_is_below_zero(
        self,
    ) -> None:
        for text in ("-1", "-30", "0.5", "1e3", "many", "", "nan", "inf", "30s"):
            with self.subTest(text=text):
                refusal = self.refusal_of("--idle-inference-every-s", text)

                self.assertIn("--idle-inference-every-s", refusal)

    def test_takes_the_idle_inference_interval_whatever_the_wired_limit_and_the_refresh(
        self,
    ) -> None:
        # It asks of the warm period and not of MLX, so it needs neither: with no wired limit, and
        # so no refresh, it is taken all the same. The 45 is not the default, so it is the one
        # given.
        arguments = parse_serve_arguments(
            "--wired-limit-gib", "0", "--idle-inference-every-s", "45"
        )

        self.assertEqual(arguments.idle_inference_every_s, 45)
        self.assertEqual(arguments.wired_limit_bytes, 0)
        self.assertEqual(arguments.residency_refresh_ms, 0)

    def test_keeps_the_default_idle_inference_with_no_wired_limit(self) -> None:
        # --wired-limit-gib 0 turns off the wired limit and the refresh, not the idle inferences.
        arguments = parse_serve_arguments("--wired-limit-gib", "0")

        self.assertEqual(arguments.idle_inference_every_s, DEFAULT_IDLE_INFERENCE_EVERY_S)
        self.assertEqual(arguments.wired_limit_bytes, 0)
        self.assertEqual(arguments.residency_refresh_ms, 0)

    def test_gives_the_default_in_the_help_and_says_that_0_runs_none(self) -> None:
        help_text = self.read_help()

        self.assertIn("--idle-inference-every-s N", help_text)
        self.assertIn("the default is 30, and 0 runs none", help_text)


class ServeIdleInferenceTest(OwnEnvironmentTestCase):
    def test_gives_the_server_the_interval_of_30_s_when_none_is_given_and_none_with_0(self) -> None:
        for arguments, expected_seconds in (
            ((), DEFAULT_IDLE_INFERENCE_EVERY_S),
            (("--idle-inference-every-s", "0"), 0),
            (("--idle-inference-every-s", "45"), 45),
        ):
            with self.subTest(arguments=arguments):
                load_engine, serve = run_serve_with_nothing_loaded(*arguments)

                serve.assert_called_once_with(load_engine.return_value, 8775, expected_seconds)


class ServeWiredLimitTest(OwnEnvironmentTestCase):
    def test_gives_the_engine_the_wired_limit_in_bytes_and_writes_the_refresh_that_goes_with_it(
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
                os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)

                load_engine = serve_with_nothing_loaded(*arguments)

                load_engine.assert_called_once_with(expected_bytes)
                self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], str(expected_refresh_ms))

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
    return module in MODULES_IMPORTED_BY_SERVE or module.split(".")[0] in (
        "mlx",
        "parakeet_mlx",
    )


def imports_huggingface_hub(module: str) -> bool:
    """Whether importing a module imports huggingface_hub: it, parakeet-mlx or what imports them."""
    return module in MODULES_IMPORTED_BY_SERVE or module.split(".")[0] in (
        "huggingface_hub",
        "parakeet_mlx",
    )


@contextlib.contextmanager
def imports_noted_with_the_variable_in_the_environment(
    variable: str,
) -> Iterator[list[tuple[str, str | None]]]:
    """Notes each import that runs: its module, and what the environment holds for a variable.

    It notes the import statements and the calls of importlib.import_module. The tests imported
    MLX long ago, so no import here starts its device. What decides whether a fresh process of the
    service has a library read a variable is what its environment holds as the first import of that
    library, or of what imports it, runs: that is what this notes.
    """
    noted: list[tuple[str, str | None]] = []
    real_import = builtins.__import__
    real_import_module = importlib.import_module

    def note_and_import(name: str, *args: Any, **kwargs: Any) -> ModuleType:
        noted.append((name, os.environ.get(variable)))
        return real_import(name, *args, **kwargs)

    def note_and_import_module(name: str, package: str | None = None) -> ModuleType:
        noted.append((name, os.environ.get(variable)))
        return real_import_module(name, package)

    with (
        mock.patch.object(builtins, "__import__", note_and_import),
        mock.patch.object(importlib, "import_module", note_and_import_module),
    ):
        yield noted


class ServeResidencyRefreshTest(OwnEnvironmentTestCase):
    def test_sets_the_variable_that_mlx_reads_to_the_interval(self) -> None:
        # An interval that is not the default, so that the default would not pass for it.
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

    def test_writes_0_over_what_the_environment_holds_when_the_refresh_is_turned_off(self) -> None:
        # The refresh is off with a refresh of 0, and by a wired limit of 0 bytes, which it follows.
        # It is a 0 that is written, so that the command line alone decides: left alone, a 250 that
        # the shell exports would start MLX's thread, and a variable that is not set would leave it
        # to MLX's own default.
        for arguments in (
            ("--residency-refresh-ms", "0"),
            ("--wired-limit-gib", "4", "--residency-refresh-ms", "0"),
            ("--wired-limit-gib", "0"),
            ("--wired-limit-gib", "1e-10"),
            ("--wired-limit-gib", "0", "--residency-refresh-ms", "0"),
        ):
            for held in (None, "250"):
                with self.subTest(arguments=arguments, held=held):
                    os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)
                    if held is not None:
                        os.environ[RESIDENCY_REFRESH_VARIABLE] = held

                    serve_with_nothing_loaded(*arguments)

                    self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "0")

    def test_sets_the_variable_before_anything_imports_mlx(self) -> None:
        # The first gives neither option: it is how the presenter, the self-test and the end-to-end
        # tests start the service, and they set the default interval. The last two turn the
        # refresh off, and write their 0 before the imports too.
        for arguments, interval in (
            ((), "1000"),
            (("--wired-limit-gib", "4", "--residency-refresh-ms", "250"), "250"),
            (("--residency-refresh-ms", "0"), "0"),
            (("--wired-limit-gib", "0"), "0"),
        ):
            with self.subTest(arguments=arguments):
                os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)

                with imports_noted_with_the_variable_in_the_environment(
                    RESIDENCY_REFRESH_VARIABLE
                ) as imports:
                    serve_with_nothing_loaded(*arguments)

                mlx_imports = [(name, held) for name, held in imports if imports_mlx(name)]
                # The engine and the server are what serve imports, and what imports MLX in a
                # fresh process: a run that did not import them would check nothing.
                self.assertEqual(
                    {name for name, _ in mlx_imports} & MODULES_IMPORTED_BY_SERVE,
                    MODULES_IMPORTED_BY_SERVE,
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


class ServeHubOfflineTest(OwnEnvironmentTestCase):
    def test_sets_the_variable_to_1_whatever_the_options(self) -> None:
        # The options that turn MLX's settings off do not turn this one off: in none of them has
        # the service any use for the network.
        for arguments in (
            (),
            ("--wired-limit-gib", "0"),
            ("--residency-refresh-ms", "0"),
            ("--idle-inference-every-s", "30"),
        ):
            with self.subTest(arguments=arguments):
                os.environ.pop(HUB_OFFLINE_VARIABLE, None)

                serve_with_nothing_loaded(*arguments)

                self.assertEqual(os.environ[HUB_OFFLINE_VARIABLE], "1")

    def test_sets_the_variable_over_what_the_environment_already_holds(self) -> None:
        # What a shell may export. huggingface_hub reads 0 and false as not offline, and an empty
        # value as none; 1 is what the service writes.
        for held in ("0", "false", "", "1"):
            with self.subTest(held=held):
                os.environ[HUB_OFFLINE_VARIABLE] = held

                serve_with_nothing_loaded()

                self.assertEqual(os.environ[HUB_OFFLINE_VARIABLE], "1")

    def test_sets_the_variable_before_anything_imports_huggingface_hub(self) -> None:
        # The first gives no option: it is how the presenter, the self-test and the end-to-end
        # tests start the service. The shell may hold a 0, which the 1 has to be written over.
        for arguments in ((), ("--wired-limit-gib", "0")):
            for held in (None, "0"):
                with self.subTest(arguments=arguments, held=held):
                    os.environ.pop(HUB_OFFLINE_VARIABLE, None)
                    if held is not None:
                        os.environ[HUB_OFFLINE_VARIABLE] = held

                    with imports_noted_with_the_variable_in_the_environment(
                        HUB_OFFLINE_VARIABLE
                    ) as imports:
                        serve_with_nothing_loaded(*arguments)

                    hub_imports = [
                        (name, value) for name, value in imports if imports_huggingface_hub(name)
                    ]
                    # The engine and the server are what serve imports, and what imports
                    # huggingface_hub in a fresh process: a run that did not import them would
                    # check nothing.
                    self.assertEqual(
                        {name for name, _ in hub_imports} & MODULES_IMPORTED_BY_SERVE,
                        MODULES_IMPORTED_BY_SERVE,
                    )
                    before_the_variable = [name for name, value in hub_imports if value != "1"]
                    self.assertEqual(
                        before_the_variable,
                        [],
                        "imports of huggingface_hub that ran before it was set",
                    )


class DownloadHubOfflineTest(OwnEnvironmentTestCase):
    def test_leaves_the_variable_alone_as_it_is_the_one_command_that_needs_the_network(
        self,
    ) -> None:
        for held in (None, "0", "1"):
            with self.subTest(held=held):
                os.environ.pop(HUB_OFFLINE_VARIABLE, None)
                if held is not None:
                    os.environ[HUB_OFFLINE_VARIABLE] = held

                download_model = run_download_with_nothing_downloaded()

                download_model.assert_called_once_with()
                self.assertEqual(os.environ.get(HUB_OFFLINE_VARIABLE), held)


class ServeStartupTest(OwnEnvironmentTestCase):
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

        self.assertEqual(calls.mock_calls, calls_with_a_wired_limit(DEFAULT_WIRED_LIMIT_BYTES))
        self.assertEqual(
            log,
            [
                "MLX wired limit set to 1.20 GiB (1288490189 bytes), "
                "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
                f"with {RESIDENCY_REFRESH_VARIABLE}=1000 in the environment",
                "MLX holds 1.30 GiB (1400000000 bytes) of active memory once the model is warm, "
                "with a wired limit of 1.20 GiB (1288490189 bytes)",
            ],
        )

    def test_sets_no_wired_limit_and_writes_a_refresh_of_0_with_a_wired_limit_of_0(self) -> None:
        calls, log = self.serve_with_the_mac_faked("--wired-limit-gib", "0")

        self.assertEqual(calls.mock_calls, CALLS_WITHOUT_A_WIRED_LIMIT)
        self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "0")
        self.assertEqual(
            log,
            [
                "MLX holds 1.30 GiB (1400000000 bytes) of active memory once the model is warm, "
                "with no wired limit"
            ],
        )

    def test_keeps_the_wired_limit_and_turns_the_refresh_off_with_a_refresh_of_0(self) -> None:
        # Over a variable that the shell exports as well as over none: the log says what MLX read.
        for held in (None, "250"):
            with self.subTest(held=held):
                os.environ.pop(RESIDENCY_REFRESH_VARIABLE, None)
                if held is not None:
                    os.environ[RESIDENCY_REFRESH_VARIABLE] = held

                calls, log = self.serve_with_the_mac_faked("--residency-refresh-ms", "0")

                self.assertEqual(
                    calls.mock_calls, calls_with_a_wired_limit(DEFAULT_WIRED_LIMIT_BYTES)
                )
                self.assertEqual(os.environ[RESIDENCY_REFRESH_VARIABLE], "0")
                self.assertEqual(
                    log[0],
                    "MLX wired limit set to 1.20 GiB (1288490189 bytes), "
                    "of the 17.76 GiB (19069665280 bytes) that this Mac allows, "
                    f"with {RESIDENCY_REFRESH_VARIABLE}=0 in the environment",
                )


class ImportingTheCommandLineTest(unittest.TestCase):
    def imported_by_the_command_line(self, package: str) -> str:
        """The modules of a package that importing the command line imports, as a list's text."""
        # In a process of its own: this one imported MLX and huggingface_hub long ago, as the tests
        # in it need them. It looks for the package where this process found it, however the
        # package is installed.
        source = Path(cli.__file__).parent.parent
        code = (
            "import sys\n"
            f"sys.path.insert(0, {str(source)!r})\n"
            "import beni_transcription.cli\n"
            f"print(sorted(name for name in sys.modules if name.split('.')[0] == {package!r}))\n"
        )

        imported = subprocess.run(
            [sys.executable, "-I", "-c", code], capture_output=True, text=True, check=True
        )

        return imported.stdout.strip()

    def test_imports_no_mlx_which_starts_its_device_as_it_is_imported(self) -> None:
        self.assertEqual(self.imported_by_the_command_line("mlx"), "[]")

    def test_imports_no_huggingface_hub_which_reads_its_variable_as_it_is_imported(self) -> None:
        self.assertEqual(self.imported_by_the_command_line("huggingface_hub"), "[]")


class ServeInAFreshProcessTest(unittest.TestCase):
    """What a run of serve leaves huggingface_hub, which reads its variable once, as it is imported.

    This process imported the library long ago, so the run is a process of its own: see
    serve_in_a_fresh_process.py. The run has an empty Hugging Face home and model cache, made for
    it. The script fakes the loading, and if it ever did not, a run with the cache of whoever runs
    the tests would load the model and start the service. With an empty cache, it ends at once, on
    the model that it does not find, and the test fails.
    """

    def test_has_huggingface_hub_offline_as_the_model_loads_over_what_the_shell_holds(self) -> None:
        source = Path(cli.__file__).parent.parent
        script = Path(__file__).with_name("serve_in_a_fresh_process.py")
        for held in (None, "0"):
            with self.subTest(held=held):
                home = Path(self.enterContext(tempfile.TemporaryDirectory()))
                # Neither the variable nor the one that transformers reads in its place, which the
                # shell that runs the tests may export, may stand in for what serve writes.
                environment = {
                    name: value
                    for name, value in os.environ.items()
                    if name not in (HUB_OFFLINE_VARIABLE, "TRANSFORMERS_OFFLINE")
                }
                environment["PYTHONPATH"] = str(source)
                # The library takes its model cache from HF_HUB_CACHE when that is set, and from
                # HF_HOME when it is not. Both are set, so that the shell that runs the tests has no
                # say in where the run looks for the model.
                environment["HF_HOME"] = str(home)
                environment["HF_HUB_CACHE"] = str(home / "hub")
                if held is not None:
                    environment[HUB_OFFLINE_VARIABLE] = held

                run = subprocess.run(
                    [sys.executable, str(script)],
                    env=environment,
                    capture_output=True,
                    text=True,
                    timeout=120,
                    check=False,
                )

                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(json.loads(run.stdout), [True])


if __name__ == "__main__":
    unittest.main()
