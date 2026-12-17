"""The languages of the recipe."""

import unittest

from beni_wake_word.languages import LANGUAGES, language_of


class LanguagesTest(unittest.TestCase):
    def test_the_recipe_speaks_french_first_and_english(self) -> None:
        self.assertEqual(LANGUAGES, ("fr", "en"))

    def test_finds_a_language_by_its_code_and_no_other(self) -> None:
        self.assertEqual(language_of("fr"), "fr")
        self.assertEqual(language_of("en"), "en")
        self.assertIsNone(language_of("de"))
        self.assertIsNone(language_of("FR"))
        self.assertIsNone(language_of(""))


if __name__ == "__main__":
    unittest.main()
