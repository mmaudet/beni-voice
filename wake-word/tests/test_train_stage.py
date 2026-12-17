"""The training stage: its environment, its arguments and the sources that it reads locally."""

import contextlib
import io
import json
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import soundfile as sf
from livekit.wakeword_train import data as trainer_data
from livekit_wakeword_bench import sources as bench_sources

from beni_wake_word.downloads import Downloaded
from beni_wake_word.errors import RecipeError
from beni_wake_word.noise_filter import NoiseVerdicts, Rule, filter_key
from beni_wake_word.patch import CALIBRATION_DIR_VARIABLE, SPEECH_DIR_VARIABLE
from beni_wake_word.settings import read_settings
from beni_wake_word.train_stage import (
    POOLS_FINGERPRINT_FILE,
    SIM_RIR_SOURCE,
    TrainArguments,
    forget_stale_pools,
    load_verdicts,
    pools_fingerprint,
    refresh_pools,
    register_local_sources,
    run_training,
    sim_rir_members,
    trainer_environment,
)


def verdicts(
    musan: dict[str, Rule] | None = None, dns: dict[str, Rule] | None = None
) -> NoiseVerdicts:
    """Verdicts of the rules of this version of the recipe, leaving out what the arguments say."""
    return NoiseVerdicts(
        key=filter_key(),
        musan_total=10,
        dns_total=20,
        musan_dropped=musan or {},
        dns_dropped=dns or {},
    )


class TrainerEnvironmentTest(unittest.TestCase):
    def environment(self, base: dict[str, str]) -> dict[str, str]:
        return trainer_environment(
            base,
            Path("/cache/trainer-home"),
            Path("/cache/work/tmp"),
            Path("/cache/encoders"),
            Path("/cache/work/dataset"),
        )

    def test_the_cache_is_the_home_of_the_trainer_and_the_hub_is_off(self) -> None:
        env = self.environment({"PATH": "/usr/bin", "HOME": "/Users/someone"})

        self.assertEqual(env["HOME"], "/cache/trainer-home")
        self.assertEqual(env["HF_HOME"], "/cache/trainer-home/hf")
        self.assertEqual(env["HF_HUB_OFFLINE"], "1")
        self.assertEqual(env["TMPDIR"], "/cache/work/tmp")
        self.assertEqual(env["PATH"], "/usr/bin")

    def test_the_trainer_reads_the_local_encoders_and_speech(self) -> None:
        env = self.environment({})

        self.assertEqual(env["LIVEKIT_WAKEWORD_ENCODERS"], "/cache/encoders")
        self.assertEqual(env[SPEECH_DIR_VARIABLE], "/cache/work/dataset/speech")
        self.assertEqual(env[CALIBRATION_DIR_VARIABLE], "/cache/work/dataset/calibration")

    def test_no_token_of_the_user_reaches_the_trainer(self) -> None:
        tokens = {
            "HF_TOKEN": "a",
            "HUGGING_FACE_HUB_TOKEN": "b",
            "GH_TOKEN": "c",
            "GITHUB_TOKEN": "d",
        }

        env = self.environment({**tokens, "LANG": "fr_FR.UTF-8"})

        self.assertFalse(set(tokens) & set(env))
        self.assertEqual(env["LANG"], "fr_FR.UTF-8")


class TrainArgumentsTest(unittest.TestCase):
    def test_survive_the_trip_through_a_json_file(self) -> None:
        arguments = TrainArguments(
            musan=Path("/d/musan"),
            dns=Path("/d/dns"),
            sim_rir=Path("/d/sim_rir_16k.zip"),
            noise_filter=Path("/w/noise-filter.json"),
            trainer_cache=Path("/c/trainer-home/.cache/livekit-wakeword"),
            dataset=Path("/w/dataset"),
            output=Path("/w/trained"),
            result=Path("/w/trained.json"),
            steps=40,
        )

        self.assertEqual(TrainArguments.from_json(arguments.to_json()), arguments)


class SimRirMembersTest(unittest.TestCase):
    def test_takes_the_first_response_of_every_other_room_of_each_size(self) -> None:
        members = sim_rir_members()

        self.assertEqual(len(members), 300)
        self.assertEqual(len(set(members)), 300)
        self.assertEqual(members[0], "simulated_rirs_16k/smallroom/Room001/Room001-00001.wav")
        self.assertEqual(members[99], "simulated_rirs_16k/smallroom/Room199/Room199-00001.wav")
        self.assertEqual(members[100], "simulated_rirs_16k/mediumroom/Room001/Room001-00001.wav")
        for size in ("smallroom", "mediumroom", "largeroom"):
            self.assertEqual(sum(f"/{size}/" in member for member in members), 100)


class LocalSourcesTest(unittest.TestCase):
    def setUp(self) -> None:
        saved = dict(bench_sources.SOURCES)
        self.addCleanup(
            lambda: (bench_sources.SOURCES.clear(), bench_sources.SOURCES.update(saved))
        )
        rirs = mock.patch.object(trainer_data, "TRAIN_RIRS", ["mit_rir"])
        rirs.start()
        self.addCleanup(rirs.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def wav(self, path: Path, seconds: float, rate: int = 16000) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        samples = 0.1 * np.sin(np.arange(int(rate * seconds)) * 0.05)
        sf.write(path, samples.astype(np.float32), rate)

    def parquet(self, path: Path, rows: list[tuple[str, str]]) -> None:
        cells = []
        for source, name in rows:
            buffer = io.BytesIO()
            sf.write(buffer, np.zeros(1600, dtype=np.float32), 16000, format="WAV")
            cells.append(
                {"source_file": source, "audio": {"bytes": buffer.getvalue(), "path": name}}
            )
        path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.Table.from_pylist(cells), path)

    def archive(self, members: list[str], seconds: float = 0.5) -> Path:
        path = self.root / "sim_rir_16k.zip"
        with zipfile.ZipFile(path, "w") as zipped:
            for member in [*members, "simulated_rirs_16k/smallroom/Room002/Room002-00001.wav"]:
                buffer = io.BytesIO()
                samples = np.zeros(int(16000 * seconds), dtype=np.float32)
                samples[10] = 0.5
                sf.write(buffer, samples, 16000, format="WAV", subtype="PCM_16")
                zipped.writestr(member, buffer.getvalue())
        return path

    def register(self, left_out: NoiseVerdicts | None = None) -> TrainArguments:
        arguments = TrainArguments(
            musan=self.root / "musan",
            dns=self.root / "dns",
            sim_rir=self.root / "sim_rir_16k.zip",
            noise_filter=self.root / "noise-filter.json",
            trainer_cache=self.root / "trainer-cache",
            dataset=self.root / "dataset",
            output=self.root / "out",
            result=self.root / "result.json",
            steps=1,
        )
        register_local_sources(arguments, left_out or verdicts())
        return arguments

    def test_the_noise_comes_from_the_downloads(self) -> None:
        self.wav(self.root / "musan/noise/free-sound/a.wav", 1.0)
        self.wav(self.root / "musan/noise/free-sound/deep/b.wav", 0.5)
        self.wav(self.root / "musan/music/c.wav", 0.5)
        self.register()

        noise = list(bench_sources.SOURCES["musan_noise"].fetch())

        self.assertEqual(
            [name for name, *_ in noise],
            ["noise/free-sound/a.wav", "noise/free-sound/deep/b.wav"],
        )
        self.assertEqual(noise[0][2].shape, (16000,))
        self.assertEqual(noise[0][3], 16000)
        self.assertEqual(bench_sources.SOURCES["musan_noise"].kind, "noise")

    def test_the_dns_noise_leaves_out_what_the_bench_leaves_out(self) -> None:
        self.parquet(
            self.root / "dns/noise/data_000005.parquet",
            [("audioset/clip1.wav", "one.wav"), ("freesound/clip2.wav", "two.wav")],
        )
        self.register()

        clips = list(bench_sources.SOURCES["dns_noise"].fetch())

        self.assertEqual([name for name, *_ in clips], ["dns/clip1_one.wav"])

    def test_the_noise_that_the_filter_leaves_out_is_not_read(self) -> None:
        self.wav(self.root / "musan/noise/free-sound/a.wav", 1.0)
        self.wav(self.root / "musan/noise/free-sound/b.wav", 1.0)
        self.wav(self.root / "musan/noise/sound-bible/c.wav", 1.0)
        self.register(verdicts(musan={"noise/free-sound/b.wav": "vad"}))

        noise = list(bench_sources.SOURCES["musan_noise"].fetch())

        self.assertEqual(
            [name for name, *_ in noise], ["noise/free-sound/a.wav", "noise/sound-bible/c.wav"]
        )

    def test_the_dns_clips_that_the_filter_leaves_out_are_not_read(self) -> None:
        self.parquet(
            self.root / "dns/noise/data_000005.parquet",
            [
                ("audioset/clip1.wav", "one.wav"),
                ("audioset/clip2.wav", "two.wav"),
                ("audioset/clip3.wav", "three.wav"),
            ],
        )
        self.register(verdicts(dns={"dns/clip1_one.wav": "audioset", "dns/clip3_three.wav": "vad"}))

        clips = list(bench_sources.SOURCES["dns_noise"].fetch())

        self.assertEqual([name for name, *_ in clips], ["dns/clip2_two.wav"])

    def test_the_impulse_responses_come_from_the_archive_which_is_not_unpacked(self) -> None:
        members = [
            "simulated_rirs_16k/smallroom/Room001/Room001-00001.wav",
            "simulated_rirs_16k/largeroom/Room003/Room003-00001.wav",
        ]
        self.archive(members)
        with mock.patch("beni_wake_word.train_stage.sim_rir_members", return_value=members):
            self.register()
            rirs = list(bench_sources.SOURCES[SIM_RIR_SOURCE].fetch())

        self.assertEqual([name for name, *_ in rirs], members)
        self.assertEqual([category for _, category, *_ in rirs], ["sim/smallroom", "sim/largeroom"])
        self.assertEqual((rirs[0][2].shape, rirs[0][3]), ((8000,), 16000))
        self.assertEqual(bench_sources.SOURCES[SIM_RIR_SOURCE].kind, "rir")
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), ["sim_rir_16k.zip"])

    def test_the_trainer_builds_its_impulse_response_pool_from_the_recipes_source(self) -> None:
        self.register()

        self.assertEqual(trainer_data.TRAIN_RIRS, [SIM_RIR_SOURCE])

    def test_registers_the_sources_that_the_trainer_prepares(self) -> None:
        self.register()

        for name in ("musan_noise", "dns_noise", SIM_RIR_SOURCE):
            self.assertIn(name, bench_sources.SOURCES)
            self.assertIn("recipe's checked download", bench_sources.SOURCES[name].description)


class LoadVerdictsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "noise-filter.json"

    def test_reads_the_list_that_the_recipe_made(self) -> None:
        left_out = verdicts(musan={"noise/free-sound/b.wav": "named"})
        self.path.write_text(left_out.to_json(), encoding="utf-8")

        self.assertEqual(load_verdicts(self.path), left_out)

    def test_a_missing_list_stops_the_stage_rather_than_train_on_all_the_noise(self) -> None:
        with self.assertRaisesRegex(RecipeError, "not the list of the noise to leave out"):
            load_verdicts(self.path)

    def test_a_list_that_other_rules_made_stops_the_stage(self) -> None:
        stale = NoiseVerdicts("another key", 10, 20, {}, {})
        self.path.write_text(stale.to_json(), encoding="utf-8")

        with self.assertRaisesRegex(RecipeError, "not the list of the noise to leave out"):
            load_verdicts(self.path)


class PoolsFingerprintTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "noise-filter.json"

    def fingerprint(self, left_out: NoiseVerdicts) -> str:
        self.path.write_text(left_out.to_json(), encoding="utf-8")
        return pools_fingerprint(self.path)

    def test_is_the_same_for_the_same_list(self) -> None:
        self.assertEqual(
            self.fingerprint(verdicts(dns={"dns/a_": "vad"})),
            self.fingerprint(verdicts(dns={"dns/a_": "vad"})),
        )

    def test_changes_with_the_noise_that_is_left_out(self) -> None:
        self.assertNotEqual(
            self.fingerprint(verdicts(dns={"dns/a_": "vad"})),
            self.fingerprint(verdicts(dns={"dns/a_": "vad", "dns/b_": "audioset"})),
        )

    def test_changes_with_the_impulse_responses_that_are_taken(self) -> None:
        before = self.fingerprint(verdicts())

        with mock.patch("beni_wake_word.train_stage.sim_rir_members", return_value=["one.wav"]):
            after = pools_fingerprint(self.path)

        self.assertNotEqual(before, after)


class ForgetStalePoolsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = Path(self.tmp.name) / ".cache" / "livekit-wakeword"
        for name in ("pools/noise.npy", "sources/sources/musan_noise/manifest.jsonl"):
            self.put(name)
        for name in ("clipsets/dataset/audio.npy", "runs/he_beni/model.pt"):
            self.put(name)

    def put(self, relative: str) -> None:
        path = self.cache / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"built")

    def listing(self) -> list[str]:
        return sorted(
            str(path.relative_to(self.cache)) for path in self.cache.rglob("*") if path.is_file()
        )

    def test_pools_of_a_cache_without_a_fingerprint_are_removed(self) -> None:
        self.assertTrue(forget_stale_pools(self.cache, "new"))

        self.assertEqual(
            self.listing(),
            ["clipsets/dataset/audio.npy", POOLS_FINGERPRINT_FILE, "runs/he_beni/model.pt"],
        )
        self.assertEqual((self.cache / POOLS_FINGERPRINT_FILE).read_text(encoding="utf-8"), "new")

    def test_pools_made_from_another_fingerprint_are_removed(self) -> None:
        (self.cache / POOLS_FINGERPRINT_FILE).write_text("old", encoding="utf-8")

        self.assertTrue(forget_stale_pools(self.cache, "new"))

        self.assertFalse((self.cache / "pools").exists())
        self.assertFalse((self.cache / "sources").exists())
        self.assertEqual((self.cache / POOLS_FINGERPRINT_FILE).read_text(encoding="utf-8"), "new")

    def test_pools_made_from_this_fingerprint_are_kept(self) -> None:
        (self.cache / POOLS_FINGERPRINT_FILE).write_text("same", encoding="utf-8")
        before = self.listing()

        self.assertFalse(forget_stale_pools(self.cache, "same"))

        self.assertEqual(self.listing(), before)

    def test_a_first_run_has_nothing_to_remove_and_writes_the_fingerprint(self) -> None:
        empty = Path(self.tmp.name) / "empty" / ".cache" / "livekit-wakeword"

        self.assertTrue(forget_stale_pools(empty, "new"))

        self.assertEqual([path.name for path in empty.iterdir()], [POOLS_FINGERPRINT_FILE])

    def test_pools_that_cannot_be_removed_are_an_error_and_no_fingerprint_is_written(self) -> None:
        with (
            mock.patch("shutil.rmtree", side_effect=PermissionError("denied")),
            self.assertRaises(PermissionError),
        ):
            forget_stale_pools(self.cache, "new")

        self.assertFalse((self.cache / POOLS_FINGERPRINT_FILE).exists())

    def test_the_fingerprint_is_written_through_no_partial_file(self) -> None:
        forget_stale_pools(self.cache, "new")

        self.assertEqual([p.name for p in self.cache.iterdir() if p.name.endswith(".partial")], [])


class RefreshPoolsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / "noise-filter.json").write_text(verdicts().to_json(), encoding="utf-8")
        self.cache = self.root / "trainer-home" / ".cache" / "livekit-wakeword"
        (self.cache / "pools").mkdir(parents=True)
        (self.cache / "pools" / "noise.npy").write_bytes(b"built")

    def arguments(self, trainer_cache: Path) -> TrainArguments:
        return TrainArguments(
            musan=self.root / "musan",
            dns=self.root / "dns",
            sim_rir=self.root / "sim_rir_16k.zip",
            noise_filter=self.root / "noise-filter.json",
            trainer_cache=trainer_cache,
            dataset=self.root / "dataset",
            output=self.root / "out",
            result=self.root / "result.json",
            steps=1,
        )

    def test_removes_the_stale_pools_of_the_cache_that_the_trainer_uses(self) -> None:
        with (
            mock.patch.object(trainer_data, "CACHE", self.cache),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            refresh_pools(self.arguments(self.cache))

        self.assertFalse((self.cache / "pools").exists())
        self.assertIn("builds its pools", printed.getvalue())

    def test_leaves_alone_a_cache_that_is_not_the_one_that_the_recipe_gave_the_trainer(
        self,
    ) -> None:
        elsewhere = self.root / "the-users-home" / ".cache" / "livekit-wakeword"
        (elsewhere / "pools").mkdir(parents=True)
        (elsewhere / "pools" / "noise.npy").write_bytes(b"theirs")

        with (
            mock.patch.object(trainer_data, "CACHE", elsewhere),
            self.assertRaisesRegex(RecipeError, "not in .*trainer-home.*it is not touched"),
        ):
            refresh_pools(self.arguments(self.cache))

        self.assertTrue((elsewhere / "pools" / "noise.npy").is_file())
        self.assertTrue((self.cache / "pools" / "noise.npy").is_file())


class RunTrainingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.settings = read_settings({"BENI_WAKE_WORD_HOME": str(self.root / "cache")}, self.root)
        self.downloaded = Downloaded(
            encoders=self.root / "encoders",
            fleurs={},
            piper={},
            musan=self.root / "musan",
            dns=self.root / "dns",
            sim_rir=self.root / "rirs.zip",
            silero_vad=self.root / "silero_vad.onnx",
            audioset_segments=self.root / "segments.csv",
        )
        self.dataset = self.settings.work_dir / "dataset"

    def run_training(self, exit_code: int = 0, write_model: bool = True) -> Path:
        calls: list[dict[str, Any]] = []

        def fake_run(command: list[str], **options: Any) -> subprocess.CompletedProcess[bytes]:
            calls.append({"command": command, **options})
            arguments = TrainArguments.from_json(Path(command[-1]).read_text(encoding="utf-8"))
            model = arguments.output / "he_beni.onnx"
            if write_model:
                model.parent.mkdir(parents=True, exist_ok=True)
                model.write_bytes(b"onnx")
                arguments.result.write_text(json.dumps({"model": str(model)}), encoding="utf-8")
            return subprocess.CompletedProcess(command, exit_code)

        with mock.patch("beni_wake_word.train_stage.subprocess.run", side_effect=fake_run):
            try:
                return run_training(self.settings, self.downloaded, self.dataset)
            finally:
                self.calls = calls

    def test_trains_in_a_process_of_its_own_with_the_trainers_environment(self) -> None:
        model = self.run_training()

        (call,) = self.calls
        self.assertEqual(call["command"][1:3], ["-I", "-W"])
        self.assertEqual(call["command"][-2], "beni_wake_word.train_stage")
        self.assertEqual(call["env"]["HOME"], str(self.settings.trainer_home))
        self.assertEqual(call["env"]["HF_HUB_OFFLINE"], "1")
        self.assertEqual(call["env"]["LIVEKIT_WAKEWORD_ENCODERS"], str(self.root / "encoders"))
        self.assertEqual(call["cwd"], self.settings.trainer_home)
        self.assertEqual(model, self.settings.work_dir / "trained" / "he_beni.onnx")

    def test_the_arguments_name_the_downloads_the_dataset_and_the_steps(self) -> None:
        self.run_training()

        (call,) = self.calls
        arguments = TrainArguments.from_json(Path(call["command"][-1]).read_text(encoding="utf-8"))
        self.assertEqual(
            (arguments.musan, arguments.dns, arguments.sim_rir, arguments.dataset, arguments.steps),
            (
                self.root / "musan",
                self.root / "dns",
                self.root / "rirs.zip",
                self.dataset,
                self.settings.steps,
            ),
        )

    def test_the_arguments_name_the_list_of_the_noise_and_the_trainers_cache(self) -> None:
        self.run_training()

        (call,) = self.calls
        arguments = TrainArguments.from_json(Path(call["command"][-1]).read_text(encoding="utf-8"))
        self.assertEqual(arguments.noise_filter, self.settings.noise_filter_path)
        self.assertEqual(arguments.trainer_cache, self.settings.trainer_cache)
        self.assertEqual(
            arguments.trainer_cache, self.settings.trainer_home / ".cache" / "livekit-wakeword"
        )

    def test_a_process_that_stops_is_an_error_with_its_exit_code(self) -> None:
        with self.assertRaisesRegex(RecipeError, "exit code 3"):
            self.run_training(exit_code=3, write_model=False)

    def test_a_process_that_ends_without_a_model_is_an_error(self) -> None:
        with self.assertRaisesRegex(RecipeError, "exit code 0"):
            self.run_training(exit_code=0, write_model=False)


if __name__ == "__main__":
    unittest.main()
