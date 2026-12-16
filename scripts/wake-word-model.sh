#!/usr/bin/env bash
# Trains the "Hé Beni" wake word model on this Mac, from the voices of macOS `say` and Piper, and
# measures it on held-out voices. The recipe is the uv project in wake-word/: this script sets up
# its Python environment from the lock file, then runs it.
#
# Usage: scripts/wake-word-model.sh [--help]      (or: npm run wake-word-model)
#
# The four BENI_WAKE_WORD_* settings, the model's path and the reduced runs that only check the
# pipeline are listed by --help.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

die() {
  printf 'wake-word-model: %s\n' "$*" >&2
  exit 1
}

command -v uv >/dev/null || die "missing prerequisite: uv (brew install uv)"
[ "$(uname -s)-$(uname -m)" = "Darwin-arm64" ] ||
  die "the recipe needs a Mac with Apple silicon: macOS say makes the voices, and the GPU trains"

exec uv run --locked --no-dev --project "$ROOT/wake-word" \
  python -I -m beni_wake_word --repo-root "$ROOT" "$@"
