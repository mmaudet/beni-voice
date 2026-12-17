"""The command: its checks before a long run, the order of its stages, and the way it ends."""

import contextlib
import io
import os
import tempfile
import unittest
from collections import namedtuple
from pathlib import Path
from typing import Any
from unittest import mock

from beni_wake_word import cli
from beni_wake_word.errors import RecipeError
from beni_wake_word.evaluate import Measurement, Tally
from beni_wake_word.settings import Settings, read_settings
from beni_wake_word.synth import WriteStats

DiskUsage = namedtuple("DiskUsage", "total used free")


class FormatDurationTest(unittest.TestCase):
    def test_durations_are_said_in_the_largest_units_that_matter(self) -> None:
        self.assertEqual(cli.format_duration(7), "7 s")
        self.assertEqual(cli.format_duration(200), "3 min 20 s")
        self.assertEqual(cli.format_duration(2 * 3600 + 5 * 60 + 40), "2 h 05 min")


class CheckDiskTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / "cache"

    def free(self, size: int) -> contextlib.AbstractContextManager[object]:
        return mock.patch("shutil.disk_usage", return_value=DiskUsage(1 << 40, 0, size))

    def test_goes_on_when_the_disk_holds_the_run(self) -> None:
        with self.free(20 << 30):
            free, held = cli.check_disk(self.home, 12 << 30)

        self.assertEqual((free, held), (20 << 30, 0))
        self.assertTrue(self.home.is_dir())

    def test_stops_before_a_run_that_the_disk_cannot_hold_and_says_what_to_do(self) -> None:
        with self.free(5 << 30), self.assertRaisesRegex(RecipeError, "BENI_WAKE_WORD_HOME"):
            cli.check_disk(self.home, 12 << 30)

    def test_counts_what_the_cache_holds_already_as_room(self) -> None:
        self.home.mkdir()
        (self.home / "downloads.bin").write_bytes(b"x" * 4096)

        with self.free(4096):
            free, held = cli.check_disk(self.home, 8192)

        self.assertEqual((free, held), (4096, 4096))


class InstallModelTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.trained = self.root / "trained" / "he_beni.onnx"
        self.trained.parent.mkdir()
        self.trained.write_bytes(b"model")
        self.target = self.root / "repo" / "models" / "he_beni.onnx"

    def test_puts_the_model_in_place_whole_and_leaves_no_partial_file(self) -> None:
        installed = cli.install_model(self.trained, self.target)

        self.assertEqual(installed, self.target)
        self.assertEqual(self.target.read_bytes(), b"model")
        self.assertEqual([p.name for p in self.target.parent.iterdir()], ["he_beni.onnx"])

    def test_a_new_model_replaces_the_old_one(self) -> None:
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(b"old")

        cli.install_model(self.trained, self.target)

        self.assertEqual(self.target.read_bytes(), b"model")

    def test_a_copy_that_fails_leaves_the_old_model_and_nothing_else(self) -> None:
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(b"old")

        with (
            mock.patch("shutil.copy2", side_effect=OSError("disk full")),
            self.assertRaisesRegex(OSError, "disk full"),
        ):
            cli.install_model(self.trained, self.target)

        self.assertEqual(self.target.read_bytes(), b"old")
        self.assertEqual([p.name for p in self.target.parent.iterdir()], ["he_beni.onnx"])


class PrepareEnvironmentTest(unittest.TestCase):
    def test_keeps_the_hub_cache_in_the_recipe_and_drops_the_tokens(self) -> None:
        environ = {"HF_TOKEN": "secret", "HUGGING_FACE_HUB_TOKEN": "secret", "PATH": "/bin"}

        cli.prepare_environment(Path("/cache"), environ)

        self.assertEqual(environ["HF_HOME"], "/cache/hf")
        self.assertEqual(environ["HF_HUB_DISABLE_TELEMETRY"], "1")
        self.assertNotIn("HF_TOKEN", environ)
        self.assertNotIn("HUGGING_FACE_HUB_TOKEN", environ)
        self.assertEqual(environ["PATH"], "/bin")


class TimerTest(unittest.TestCase):
    def test_lists_the_stages_in_the_order_that_they_ran_and_logs_each(self) -> None:
        timer = cli.Timer()
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            with timer.stage("downloads"):
                pass
            with timer.stage("training"):
                pass

        self.assertEqual([name for name, _ in timer.stages], ["downloads", "training"])
        self.assertIn("-- downloads\n", out.getvalue().replace("\r", ""))
        self.assertIn("-- training: 0 s", out.getvalue())

    def test_a_stage_that_fails_is_still_timed_and_the_failure_goes_on(self) -> None:
        timer = cli.Timer()

        with (
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(RecipeError, "boom"),
            timer.stage("clips"),
        ):
            raise RecipeError("boom")

        self.assertEqual([name for name, _ in timer.stages], ["clips"])


def measurement() -> Measurement:
    return Measurement(
        phrases=Tally(total=100, woken=90),
        median_delay_s=0.2,
        near_misses=Tally(total=50, woken=1),
        sentences=400,
        sentence_hours=1.0,
        false_wakeups=2,
        own_with_beni=Tally(total=30, woken=3),
        own_without_beni=Tally(total=40, woken=0),
        seconds=12.0,
    )


class RunTest(unittest.TestCase):
    """The stages in their order, each stage replaced by one that only notes that it ran."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.calls: list[str] = []
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)

    def settings(self, **environ: str) -> Settings:
        return read_settings(
            {"BENI_WAKE_WORD_HOME": str(self.root / "cache"), **environ}, self.root / "repo"
        )

    def note(self, name: str, result: Any = None) -> Any:
        def stage(*_: Any, **__: Any) -> Any:
            self.calls.append(name)
            return result

        return stage

    def trained_model(self, *_: Any) -> Path:
        self.calls.append("run_training")
        trained = self.root / "trained.onnx"
        trained.write_bytes(b"model")
        return trained

    def run_all(self, settings: Settings) -> str:
        out = io.StringIO()
        stages = {
            "beni_wake_word.patch.patch_trainer": self.note("patch_trainer", ["is patched"]),
            "beni_wake_word.downloads.fetch_all": self.note("fetch_all", mock.Mock(piper={})),
            "beni_wake_word.noise_filter.ensure_noise_filter": self.note("ensure_noise_filter"),
            "beni_wake_word.roster.build_roster": self.note("build_roster"),
            "beni_wake_word.roster.load_plan_texts": self.note("load_plan_texts"),
            "beni_wake_word.plan.build_plan": self.note("build_plan", {"train_pos": []}),
            "beni_wake_word.synth.write_clips": self.note(
                "write_clips", WriteStats(made=5, failed=0, skipped=2, seconds=3.0)
            ),
            "beni_wake_word.dataset.build_datasets": self.note("build_datasets"),
            "beni_wake_word.train_stage.run_training": self.trained_model,
            "beni_wake_word.evaluate.measure": self.note("measure", measurement()),
        }
        with contextlib.ExitStack() as stack:
            stack.enter_context(contextlib.redirect_stdout(out))
            stack.enter_context(
                mock.patch("shutil.disk_usage", return_value=DiskUsage(1 << 40, 0, 1 << 40))
            )
            for target, replacement in stages.items():
                stack.enter_context(mock.patch(target, replacement))
            cli.run(settings)
        return out.getvalue()

    def test_runs_each_stage_once_the_noise_is_filtered_before_the_clips_and_the_training(
        self,
    ) -> None:
        self.run_all(self.settings())

        self.assertEqual(
            self.calls,
            [
                "patch_trainer",
                "fetch_all",
                "ensure_noise_filter",
                "build_roster",
                "load_plan_texts",
                "build_plan",
                "write_clips",
                "build_datasets",
                "run_training",
                "measure",
            ],
        )

    def test_installs_the_model_and_ends_with_a_report(self) -> None:
        settings = self.settings()

        out = self.run_all(settings)

        self.assertEqual(settings.model_path.read_bytes(), b"model")
        self.assertIn(f"Model: {settings.model_path} (1 KiB)", out)
        self.assertIn('"Hé Beni" wakes it on 90 of 100 clips (90 %)', out)
        self.assertIn("clips: 5 made, 2 there already, 0 failed, in 3 s", out)
        self.assertIn(
            "Time: checks 0 s, downloads 0 s, noise filter 0 s, voices and texts 0 s, "
            "clips 0 s, training sets 0 s, training 0 s, install 0 s, measure 0 s",
            out,
        )
        self.assertNotIn("reduced run", out)

    def test_a_reduced_run_says_that_its_model_is_not_good(self) -> None:
        settings = self.settings(BENI_WAKE_WORD_CLIPS="0.03", BENI_WAKE_WORD_STEPS="40")

        out = self.run_all(settings)

        self.assertIn("(a reduced run, to check the pipeline: not a good model)", out)
        self.assertIn("This was a reduced run (clips 0.03, steps 40)", out)
        self.assertEqual(settings.model_path.name, "he_beni-clips0.03-steps40.onnx")
        self.assertTrue(settings.model_path.is_file())

    def test_the_hub_cache_is_the_recipes_and_no_token_goes_with_the_downloads(self) -> None:
        os.environ["HF_TOKEN"] = "secret"

        self.run_all(self.settings())

        self.assertEqual(os.environ["HF_HOME"], str(self.root / "cache" / "hf"))
        self.assertNotIn("HF_TOKEN", os.environ)

    def test_a_disk_that_cannot_hold_the_run_stops_it_before_any_stage(self) -> None:
        with (
            mock.patch("shutil.disk_usage", return_value=DiskUsage(1 << 40, 0, 1 << 30)),
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(RecipeError, "the disk has"),
        ):
            cli.run(self.settings())

        self.assertEqual(self.calls, [])


class PrintReportTest(unittest.TestCase):
    def test_lists_the_time_of_each_stage_and_the_total(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            model = root / "he_beni.onnx"
            model.write_bytes(b"x" * 2048)
            settings = read_settings({"BENI_WAKE_WORD_HOME": str(root / "cache")}, root)
            timer = cli.Timer([("downloads", 90.0), ("training", 3600.0)])
            out = io.StringIO()

            with contextlib.redirect_stdout(out):
                cli.print_report(settings, model, ["a line", "another"], timer, 3720.0)

        lines = out.getvalue().splitlines()
        self.assertEqual(lines[1], f"Model: {model} (2 KiB)")
        self.assertEqual(lines[2:4], ["a line", "another"])
        self.assertEqual(lines[4], "Time: downloads 1 min 30 s, training 1 h 00 min")
        self.assertTrue(lines[5].startswith("Total: 1 h 02 min. Cache: "))


class MainTest(unittest.TestCase):
    def main(self, argv: list[str], environ: dict[str, str]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, environ),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = cli.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_a_setting_that_cannot_be_used_ends_the_run_with_its_name(self) -> None:
        code, _, error = self.main(["--repo-root", "/repo"], {"BENI_WAKE_WORD_CLIPS": "5"})

        self.assertEqual(code, 2)
        self.assertIn("BENI_WAKE_WORD_CLIPS", error)

    def test_the_error_of_a_stage_ends_the_run_with_its_message_and_no_traceback(self) -> None:
        with mock.patch.object(cli, "run", side_effect=RecipeError("the disk is full")):
            code, _, error = self.main(["--repo-root", "/repo"], {})

        self.assertEqual((code, error), (1, "error: the disk is full\n"))

    def test_an_interrupted_run_says_that_what_is_done_is_kept(self) -> None:
        with mock.patch.object(cli, "run", side_effect=KeyboardInterrupt):
            code, out, _ = self.main(["--repo-root", "/repo"], {})

        self.assertEqual(code, 130)
        self.assertIn("run it again, and the clips and downloads that are done are kept", out)

    def test_a_run_that_goes_through_ends_with_zero(self) -> None:
        with mock.patch.object(cli, "run") as run:
            code, _, _ = self.main(["--repo-root", "/repo"], {"BENI_WAKE_WORD_STEPS": "40"})

        self.assertEqual(code, 0)
        self.assertEqual(run.call_args.args[0].steps, 40)

    def test_without_a_checkout_the_repo_must_be_named(self) -> None:
        with mock.patch.object(cli, "default_repo_root", return_value=None):
            code, _, error = self.main([], {})

        self.assertEqual(code, 2)
        self.assertIn("--repo-root", error)

    def test_this_package_finds_the_repo_that_it_sits_in(self) -> None:
        root = cli.default_repo_root()

        self.assertIsNotNone(root)
        self.assertTrue(root and (root / "wake-word" / "pyproject.toml").is_file())

    def test_help_lists_the_settings(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as stop:
            cli.parse_arguments(["--help"])

        self.assertEqual(stop.exception.code, 0)
        for name in ("HOME", "CLIPS", "STEPS", "JOBS"):
            self.assertIn(f"BENI_WAKE_WORD_{name}", out.getvalue())


if __name__ == "__main__":
    unittest.main()
