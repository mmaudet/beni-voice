"""ONNX Runtime's telemetry: a process of the recipe that loads the runtime switches it off first.

The runtime's telemetry sends events to Microsoft, and its uploader crashed a process of beni-voice
once (#206). Each test starts a process of the recipe with the switch refused in its environment,
and a stand-in `onnxruntime` first on its path. The stand-in says what the switch holds as the
process first imports it, and ends the process there: the real runtime never loads, so nothing that
a process does, or fails to do, can start its telemetry, and nothing is downloaded or trained.
"""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

# Where the processes of the tests import the recipe from, whatever way the tests found it.
SOURCES = Path(__file__).resolve().parents[1] / "src"

# The stand-in: a process that imports it has its answer written, and ends.
STAND_IN = """\
import os
import sys
from pathlib import Path

Path(__file__).with_name("seen").write_text(os.environ.get("ORT_DISABLE_TELEMETRY", "unset"))
sys.exit(0)
"""

# What the environment of a process may hold of the switch: nothing, or a refusal of it.
HELD = (None, "0")


class OnnxRuntimeTelemetryTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.stand_in = self.root / "stand-in"
        package = self.stand_in / "onnxruntime"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text(STAND_IN, encoding="utf-8")
        self.seen = package / "seen"
        # The cache is a file, where the command wants a folder: a command that got past its
        # imports without loading onnxruntime would stop at its first check, downloading nothing.
        self.cache = self.root / "cache"
        self.cache.write_text("a file, not a folder", encoding="utf-8")

    def switch_as_onnxruntime_loads(self, arguments: list[str], held: str | None) -> str:
        """What the switch holds when a Python process, started with `arguments`, imports it."""
        environment = {k: v for k, v in os.environ.items() if k != "ORT_DISABLE_TELEMETRY"}
        environment["BENI_WAKE_WORD_HOME"] = str(self.cache)
        environment["PYTHONPATH"] = os.pathsep.join([str(self.stand_in), str(SOURCES)])
        if held is not None:
            environment["ORT_DISABLE_TELEMETRY"] = held
        self.seen.unlink(missing_ok=True)

        # Python runs without the -I that the recipe's script gives it, as -I ignores the
        # PYTHONPATH that puts the stand-in first.
        done = subprocess.run(
            [sys.executable, *arguments],
            cwd=self.root,
            env=environment,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )

        if not self.seen.is_file():
            self.fail(
                f"python {' '.join(arguments)} ended with {done.returncode} without importing "
                f"onnxruntime:\n{done.stderr}"
            )
        return self.seen.read_text(encoding="utf-8")

    def assert_switched_off_whatever_the_environment_held(self, arguments: list[str]) -> None:
        for held in HELD:
            with self.subTest(held=held):
                self.assertEqual(self.switch_as_onnxruntime_loads(arguments, held), "1")

    def test_the_command_has_the_switch_at_1_when_onnxruntime_loads(self) -> None:
        self.assert_switched_off_whatever_the_environment_held(
            ["-m", "beni_wake_word", "--repo-root", str(self.root / "repo")]
        )

    def test_the_training_process_has_the_switch_at_1_when_onnxruntime_loads(self) -> None:
        # The command starts it with the arguments file that it writes. It imports onnxruntime
        # before it reads that file, so the file that is not there stays unread.
        self.assert_switched_off_whatever_the_environment_held(
            ["-m", "beni_wake_word.train_stage", str(self.root / "arguments.json")]
        )

    def test_a_worker_has_the_switch_at_1_when_onnxruntime_loads(self) -> None:
        # A process that the command spawns to try the voices of say, to make clips or to scan the
        # noise starts by importing the module of its function, which is the first thing it does.
        for module in ("roster", "synth", "noise_filter"):
            with self.subTest(module=module):
                self.assert_switched_off_whatever_the_environment_held(
                    ["-c", f"import beni_wake_word.{module}"]
                )


if __name__ == "__main__":
    unittest.main()
