"""`python -m beni_wake_word`. The guard keeps spawned worker processes from running it again."""

from beni_wake_word.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
