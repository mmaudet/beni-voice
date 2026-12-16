"""What the recipe's stages share when they write, check and size files."""

from __future__ import annotations

import fnmatch
import hashlib
import os
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path

KIB = 1 << 10
MIB = 1 << 20
GIB = 1 << 30
CHUNK_BYTES = MIB


def format_bytes(size: int) -> str:
    """A size in binary units: KiB below a MiB, MiB below a GiB, then GiB."""
    if size >= GIB:
        return f"{size / GIB:.1f} GiB"
    if size >= MIB:
        return f"{size / MIB:.0f} MiB"
    return f"{max(size // KIB, 1)} KiB"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()


def folder_size(path: Path) -> int:
    """The bytes in the files under `path`, which counts for nothing when it is not there."""
    total = 0
    for folder, _names, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(folder, name)).st_size
            except OSError:
                continue  # a file that goes away while it is counted
    return total


def matching_files(directory: Path, patterns: Iterable[str]) -> list[str]:
    """The files under `directory` whose path matches a pattern, as the Hub's filters match them."""
    found = []
    for path in directory.rglob("*"):
        if path.is_file():
            relative = path.relative_to(directory).as_posix()
            if any(fnmatch.fnmatch(relative, pattern) for pattern in patterns):
                found.append(relative)
    return sorted(found)


@contextmanager
def replacing(target: Path) -> Iterator[Path]:
    """A path beside `target` to write to, which takes the place of `target` when the block ends.

    The file is whole or not there: a block that fails leaves `target` as it was, and no leftover.
    """
    partial = target.with_name(target.name + ".partial")
    try:
        yield partial
        os.replace(partial, target)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
