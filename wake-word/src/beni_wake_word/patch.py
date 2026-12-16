"""The one change that the recipe makes to livekit-wakeword's trainer, checked before it is made.

The trainer streams recordings of people from the Hugging Face Hub (LibriSpeech, FLEURS and Common
Voice) as the background speech of its batches, and again for the speech that calibrates its
threshold. The recipe trains on synthetic speech only, so it replaces both with folders of local
files. livekit-wakeword has no setting for that, and the supported path makes its speech on LiveKit
Cloud, which the recipe does not use. The change adds two environment variables to the copy of the
trainer that is installed in the recipe's own environment:

    BENI_WAKE_WORD_SPEECH_DIR       the folder of parquet shards of the background speech
    BENI_WAKE_WORD_CALIBRATION_DIR  the folder of parquet shards of the calibration speech

Without them, the trainer does what it did. The change is made to the installed copy only, never
to a copy of the vendor's source, and only to the exact version and the exact files described
below: anything else stops the run, since a patch to code that has moved is a guess.
"""

from __future__ import annotations

import hashlib
import importlib.metadata
import importlib.util
import shutil
from dataclasses import dataclass
from pathlib import Path

from beni_wake_word.errors import RecipeError
from beni_wake_word.files import replacing, sha256_file

EXPECTED_VERSION = "2.1.4"
PACKAGE = "livekit.wakeword_train"
SPEECH_DIR_VARIABLE = "BENI_WAKE_WORD_SPEECH_DIR"
CALIBRATION_DIR_VARIABLE = "BENI_WAKE_WORD_CALIBRATION_DIR"


class PatchError(RecipeError):
    """The installed trainer is not the one that the patch was written for."""


@dataclass(frozen=True)
class Replacement:
    old: str
    new: str


@dataclass(frozen=True)
class FilePatch:
    name: str
    original_sha256: str
    patched_sha256: str
    replacements: tuple[Replacement, ...]


@dataclass(frozen=True)
class Installed:
    """A file of the installed trainer, and the SHA-256 of what it holds."""

    path: Path
    sha256: str


DATA_PATCH = FilePatch(
    name="data.py",
    original_sha256="f551f3a40c465053fb493a5717f1d7070052134af2572755c0ce31695844e123",
    patched_sha256="b0d2107d49d847e9b11f39b2e3ec37e34ec8642c82e198b975a06330eed1a4aa",
    replacements=(
        Replacement(
            '    path = CACHE / "negative_speech_files.json"\n    if path.exists():\n',
            f'    local = os.environ.get("{SPEECH_DIR_VARIABLE}")  # beni-voice: local speech\n'
            "    if local:\n"
            '        return [("local", str(p)) for p in sorted(Path(local).glob("*.parquet"))]\n'
            '    path = CACHE / "negative_speech_files.json"\n    if path.exists():\n',
        ),
        Replacement(
            "                if (repo, f) not in opened:\n"
            '                    fh = fs.open(f"datasets/{repo}/{f}", "rb", block_size=2**20)\n'
            "                    pf = pq.ParquetFile(fh)\n"
            "                    md = pf.metadata\n"
            "                    if fh.size / md.num_row_groups > BULKY_ROW_GROUP"
            " and len(files) > 1:\n",
            "                if (repo, f) not in opened:\n"
            '                    if repo == "local":  # beni-voice: a shard on this Mac\n'
            '                        fh = open(f, "rb")\n'
            "                        pf = pq.ParquetFile(fh)\n"
            "                        size = os.fstat(fh.fileno()).st_size\n"
            "                    else:\n"
            '                        fh = fs.open(f"datasets/{repo}/{f}", "rb", block_size=2**20)\n'
            "                        pf = pq.ParquetFile(fh)\n"
            "                        size = fh.size\n"
            "                    md = pf.metadata\n"
            "                    if size / md.num_row_groups > BULKY_ROW_GROUP"
            " and len(files) > 1:\n",
        ),
    ),
)

LOOP_PATCH = FilePatch(
    name="loop.py",
    original_sha256="c2e2c261ca187a06fbc1da3b5f7c59505bb42aa2c830723789f56272f7997794",
    patched_sha256="8c1708d8a01b1734c9e5ba7b96525d927c92f030f46151189d45c36888e4fc7d",
    replacements=(
        Replacement(
            "def calibration_speech_files() -> list[tuple[str, str]]:\n"
            '    path = D.CACHE / "calibration_speech_files.json"\n',
            "def calibration_speech_files() -> list[tuple[str, str]]:\n"
            "    import os\n"
            "    from pathlib import Path\n"
            "\n"
            f'    local = os.environ.get("{CALIBRATION_DIR_VARIABLE}")'
            "  # beni-voice: local speech\n"
            "    if local:\n"
            '        return [("local", str(p)) for p in sorted(Path(local).glob("*.parquet"))]\n'
            '    path = D.CACHE / "calibration_speech_files.json"\n',
        ),
    ),
)

PATCHES = (DATA_PATCH, LOOP_PATCH)


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def apply_replacements(patch: FilePatch, text: str) -> str:
    """The patched text of a file, which must hold each anchor exactly once."""
    for replacement in patch.replacements:
        count = text.count(replacement.old)
        if count != 1:
            raise PatchError(
                f"{patch.name}: the text to patch is there {count} times, not once: "
                f"{replacement.old.strip().splitlines()[0]!r}"
            )
        text = text.replace(replacement.old, replacement.new)
    return text


def installed_version() -> str:
    try:
        return importlib.metadata.version("livekit-wakeword")
    except importlib.metadata.PackageNotFoundError:
        raise PatchError("livekit-wakeword is not installed in this environment") from None


def trainer_dir() -> Path:
    """The folder of the installed trainer, found without importing it, which loads torch."""
    spec = importlib.util.find_spec(PACKAGE)
    if spec is None or not spec.submodule_search_locations:
        raise PatchError(f"{PACKAGE} is not installed in this environment")
    return Path(next(iter(spec.submodule_search_locations)))


def patch_trainer(directory: Path | None = None, version: str | None = None) -> list[str]:
    """Patch the installed trainer, or find that it is patched already. Returns what was done.

    Fails, changing nothing, unless the version is the expected one and each file is the vendor's
    original or the patched one, byte for byte.
    """
    found = version if version is not None else installed_version()
    if found != EXPECTED_VERSION:
        raise PatchError(
            f"livekit-wakeword {found} is installed, and the patch is for {EXPECTED_VERSION}: "
            "run uv sync --locked in wake-word/, or write the patch again for the new version"
        )
    root = directory if directory is not None else trainer_dir()
    installed: list[tuple[FilePatch, Installed]] = []
    for patch in PATCHES:
        path = root / patch.name
        sha = sha256_file(path)
        if sha not in (patch.original_sha256, patch.patched_sha256):
            raise PatchError(
                f"{path} has the SHA-256 {sha}, which is neither the original of "
                f"livekit-wakeword {EXPECTED_VERSION} ({patch.original_sha256}) nor the patched "
                f"file ({patch.patched_sha256}): put the original back with "
                "uv sync --locked --reinstall-package livekit-wakeword in wake-word/"
            )
        installed.append((patch, Installed(path, sha)))
    done = []
    for patch, file in installed:
        if file.sha256 == patch.patched_sha256:
            done.append(f"{patch.name}: already patched")
            continue
        patched = apply_replacements(patch, file.path.read_text(encoding="utf-8"))
        if sha256_text(patched) != patch.patched_sha256:
            raise PatchError(f"{patch.name}: the patched text is not the one that the pin names")
        backup = file.path.with_name(file.path.name + ".orig")
        if not backup.exists():
            shutil.copy2(file.path, backup)
        with replacing(file.path) as partial:
            partial.write_text(patched, encoding="utf-8")
        done.append(f"{patch.name}: patched")
    return done
