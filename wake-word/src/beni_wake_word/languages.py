"""The languages of the recipe: the wake word is French first, and English too."""

from __future__ import annotations

from typing import Literal, get_args

Lang = Literal["fr", "en"]
LANGUAGES: tuple[Lang, ...] = get_args(Lang)


def language_of(code: str) -> Lang | None:
    """The language of the recipe that `code` names, such as "fr" for "fr", or None."""
    return next((lang for lang in LANGUAGES if lang == code), None)
