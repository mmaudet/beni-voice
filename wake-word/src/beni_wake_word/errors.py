"""The one kind of error that the recipe expects: a message for the person who runs it."""


class RecipeError(RuntimeError):
    """A stage that cannot go on. The message says what is wrong and what to do about it."""
