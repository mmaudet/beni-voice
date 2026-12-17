"""Downloads into a cache outside the repo: one folder for each, checked against a pinned SHA-256.

A second run finds the folders and downloads nothing. A file that does not match its pin is never
kept: it is deleted and the run stops, saying which one.
"""

from __future__ import annotations

import hashlib
import tarfile
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

from huggingface_hub import snapshot_download

from beni_wake_word import sources
from beni_wake_word.errors import RecipeError
from beni_wake_word.files import CHUNK_BYTES, format_bytes, matching_files, replacing, sha256_file
from beni_wake_word.languages import Lang
from beni_wake_word.sources import PinnedFile, Split

Log = Callable[[str], None]

USER_AGENT = "beni-voice-wake-word"
TIMEOUT_SECONDS = 60
HUB_WORKERS = 8


class DownloadError(RecipeError):
    """A download that failed or does not match its pin; the message says which one."""


def fetch_file(item: PinnedFile, downloads: Path, log: Log) -> Path:
    """Download the file into its own folder, unless it is there already with the pinned SHA-256."""
    target = downloads / item.folder / item.filename
    if (
        target.is_file()
        and target.stat().st_size == item.size
        and sha256_file(target) == item.sha256
    ):
        log(f"{item.folder}/{item.filename}: already downloaded and verified")
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    log(f"{item.folder}/{item.filename}: downloading {format_bytes(item.size)} from {item.url}")
    digest = hashlib.sha256()
    request = urllib.request.Request(item.url, headers={"User-Agent": USER_AGENT})
    with replacing(target) as partial:
        try:
            with (
                urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response,
                partial.open("wb") as out,
            ):
                while chunk := response.read(CHUNK_BYTES):
                    out.write(chunk)
                    digest.update(chunk)
        except (urllib.error.URLError, OSError) as error:
            raise DownloadError(f"{item.url} could not be downloaded: {error}") from error
        if digest.hexdigest() != item.sha256:
            raise DownloadError(
                f"{item.url} has the SHA-256 {digest.hexdigest()}, not the pinned {item.sha256}: "
                "it was deleted"
            )
    return target


def tree_digest(entries: Iterable[tuple[str, str]]) -> str:
    """The pin of a set of files: from (relative path, SHA-256) pairs, in the order of the paths."""
    lines = "".join(f"{sha}  {path}\n" for path, sha in sorted(entries))
    return hashlib.sha256(lines.encode("utf-8")).hexdigest()


def local_tree_digest(directory: Path, patterns: Iterable[str]) -> tuple[int, str]:
    """The number of matching files in `directory` and their pin."""
    files = matching_files(directory, patterns)
    return len(files), tree_digest((name, sha256_file(directory / name)) for name in files)


def fetch_tree(tree: sources.HubTree, downloads: Path, log: Log) -> Path:
    """Download the files of a Hub dataset, at their pinned revision, into a folder of their own."""
    directory = downloads / tree.folder
    if directory.is_dir():
        count, digest = local_tree_digest(directory, tree.patterns)
        if count == tree.files and digest == tree.digest:
            log(f"{tree.folder}: already downloaded and verified")
            return directory
    log(
        f"{tree.folder}: downloading {tree.files} files, {format_bytes(tree.size)}, "
        f"from huggingface.co/datasets/{tree.repo} at {tree.revision[:7]}"
    )
    directory.mkdir(parents=True, exist_ok=True)
    try:
        snapshot_download(
            tree.repo,
            repo_type="dataset",
            revision=tree.revision,
            allow_patterns=list(tree.patterns),
            local_dir=directory,
            max_workers=HUB_WORKERS,
        )
    except Exception as error:  # the Hub's library raises several kinds of error
        raise DownloadError(f"{tree.repo} could not be downloaded: {error}") from error
    count, digest = local_tree_digest(directory, tree.patterns)
    if count != tree.files or digest != tree.digest:
        raise DownloadError(
            f"{tree.folder}: {count} files with the pin {digest}, not the pinned "
            f"{tree.files} files with {tree.digest}: delete {directory} and run again"
        )
    return directory


def extract_encoders(archive: Path, destination: Path) -> Path:
    """Unpack the trainer's pretrained encoders; returns the folder of standard/ and micro/."""
    encoders = destination / "encoders"
    if (encoders / "standard" / "model.safetensors").is_file():
        return encoders
    destination.mkdir(parents=True, exist_ok=True)
    try:
        with tarfile.open(archive) as tar:
            tar.extractall(destination, filter="data")
    except tarfile.TarError as error:
        raise DownloadError(f"{archive} cannot be unpacked: {error}") from error
    if not (encoders / "standard" / "model.safetensors").is_file():
        raise DownloadError(f"{archive} holds no encoders/standard/model.safetensors")
    return encoders


@dataclass(frozen=True)
class PiperFiles:
    model: Path
    config: Path


@dataclass(frozen=True)
class Downloaded:
    """Where each download is: a file, or a folder for those that hold many."""

    encoders: Path
    fleurs: dict[tuple[Lang, Split], Path]
    piper: dict[str, PiperFiles]
    musan: Path
    dns: Path
    sim_rir: Path
    silero_vad: Path
    audioset_segments: Path


def fetch_all(downloads: Path, log: Log) -> Downloaded:
    """Everything the recipe needs from the network, each item once."""
    return Downloaded(
        encoders=extract_encoders(
            fetch_file(sources.ENCODERS, downloads, log),
            downloads / sources.ENCODERS.folder / "extracted",
        ),
        fleurs={key: fetch_file(pin, downloads, log) for key, pin in sources.FLEURS_TEXTS.items()},
        piper={
            spec.name: PiperFiles(
                model=fetch_file(spec.model_file, downloads, log),
                config=fetch_file(spec.config_file, downloads, log),
            )
            for spec in sources.PIPER_VOICES
        },
        musan=fetch_tree(sources.MUSAN_NOISE, downloads, log),
        dns=fetch_tree(sources.DNS_NOISE, downloads, log),
        sim_rir=fetch_file(sources.SIM_RIR, downloads, log),
        silero_vad=fetch_file(sources.SILERO_VAD, downloads, log),
        audioset_segments=fetch_file(sources.AUDIOSET_SEGMENTS, downloads, log),
    )
