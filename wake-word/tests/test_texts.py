"""The texts: the sentences that voices say, and the rules that keep the tests honest."""

import re
import tempfile
import unittest
from pathlib import Path

from beni_wake_word import texts as bank
from beni_wake_word.languages import LANGUAGES

PHRASE_WITH_NAME = re.compile(r"\b(h[ée]|hey|eh)[ ,.!?…]*b[ée]ni\b", re.IGNORECASE)


def write_tsv(folder: str, rows: list[str]) -> Path:
    path = Path(folder) / "train.tsv"
    lines = [
        f"{i}\tfile{i}.wav\t{text}\t{text.lower()}\t100\tFEMALE" for i, text in enumerate(rows)
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


class LoadSentencesTest(unittest.TestCase):
    def load(self, rows: list[str], seed: int = 1) -> list[str]:
        with tempfile.TemporaryDirectory() as folder:
            return bank.load_sentences(write_tsv(folder, rows), seed)

    def test_keeps_ordinary_sentences_once_each(self) -> None:
        sentence = "Il a traversé la ville avant la tombée de la nuit."

        self.assertEqual(self.load([sentence, sentence, sentence]), [sentence])

    def test_leaves_out_the_sentences_that_hold_the_wake_word_or_its_near_misses(self) -> None:
        rows = [
            "Hé Beni, quelle heure est-il maintenant à Paris ?",
            "Eh bien, je pense que nous pouvons commencer la réunion.",
            "Hey, you should come and see what we have found here.",
            "Beni a rangé tous les documents dans le bon dossier.",
            "La rivière traverse la vallée avant de rejoindre la mer.",
        ]

        self.assertEqual(
            self.load(rows), ["La rivière traverse la vallée avant de rejoindre la mer."]
        )

    def test_leaves_out_what_is_too_short_or_too_long_to_say_in_one_breath(self) -> None:
        rows = ["Trop court.", "mot " * 80, "Une phrase de la bonne longueur pour les essais."]

        self.assertEqual(self.load(rows), ["Une phrase de la bonne longueur pour les essais."])

    def test_the_order_is_shuffled_by_the_seed_and_the_same_for_the_same_seed(self) -> None:
        rows = [
            f"Voici la phrase ordinaire numéro {i}, pour compter les essais." for i in range(40)
        ]

        self.assertEqual(self.load(rows, 1), self.load(rows, 1))
        self.assertNotEqual(self.load(rows, 1), self.load(rows, 2))
        self.assertEqual(sorted(self.load(rows, 1)), sorted(rows))


class TextBankTest(unittest.TestCase):
    def test_no_near_miss_or_name_sentence_says_the_wake_phrase(self) -> None:
        sentences = [
            *bank.NEAR_MISSES_TRAIN["fr"],
            *bank.NEAR_MISSES_TRAIN["en"],
            *bank.NEAR_MISSES_TEST["fr"],
            *bank.NEAR_MISSES_TEST["en"],
            *bank.BENI_NAME_SENTENCES["fr"],
            *bank.BENI_NAME_SENTENCES["en"],
        ]

        for sentence in sentences:
            self.assertIsNone(PHRASE_WITH_NAME.search(sentence), sentence)

    def test_the_sentences_with_the_name_all_hold_it(self) -> None:
        for lang in LANGUAGES:
            for sentence in bank.BENI_NAME_SENTENCES[lang]:
                self.assertIn("beni", sentence.lower(), sentence)

    def test_the_held_out_texts_are_not_the_training_texts(self) -> None:
        for lang in LANGUAGES:
            train = {text.lower() for text in bank.NEAR_MISSES_TRAIN[lang]}
            test = {text.lower() for text in bank.NEAR_MISSES_TEST[lang]}
            names = {text.lower() for text in bank.BENI_NAME_SENTENCES[lang]}
            own = {text.lower() for text, _ in bank.OWN_ANSWERS[lang]}

            self.assertFalse(train & test, lang)
            self.assertFalse(names & own, lang)

    def test_own_answers_say_whether_they_name_beni(self) -> None:
        for lang in LANGUAGES:
            answers = bank.OWN_ANSWERS[lang]
            for text, has_beni in answers:
                self.assertEqual(has_beni, "beni" in text.lower(), text)
            self.assertTrue(any(has for _, has in answers))
            self.assertTrue(any(not has for _, has in answers))

    def test_the_wake_word_is_the_trainer_phrase_in_lower_case(self) -> None:
        self.assertEqual(bank.WAKE_WORD, "hé beni")
        for phrases in bank.WAKE_TRAIN.values():
            for phrase in phrases:
                self.assertRegex(phrase.lower(), r"b[eé]ni", phrase)


if __name__ == "__main__":
    unittest.main()
