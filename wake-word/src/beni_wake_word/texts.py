"""What the synthetic voices say: the wake phrase, near misses, sentences and Beni's own answers.

The wake word is "Hé Beni". The negatives are chosen so that the model learns where the phrase ends
and what is not it: names that sound close, Beni's name inside a sentence, and ordinary sentences.
Held-out texts (the test phrases, the near misses of the test and Beni's own answers) are never in
the training sets.
"""

from __future__ import annotations

import csv
import random
import re
from pathlib import Path

from beni_wake_word.languages import Lang

WAKE_WORD = "hé beni"

WAKE_TRAIN: dict[Lang, tuple[str, ...]] = {
    "fr": ("Hé Beni", "Hé Beni.", "Hé, Beni !", "Hé Béni", "Hé Beni ?", "Hé... Beni"),
    "en": ("Hé Beni", "Hey Beni", "Hé, Beni.", "Hey, Beni !", "Hé Béni"),
}
# The held-out voices say this phrase, in the paces and the punctuations of the measurement.
WAKE_TEST = "Hé Beni"
WAKE_TEST_PUNCTUATED = ("Hé Beni.", "Hé, Beni !", "Hé Beni ?")
WAKE_TEST_ENGLISH = "Hey Beni"

# Near misses, which are never a homophone of "Hé Beni" in French or in an English reading.
NEAR_MISSES_TRAIN: dict[Lang, tuple[str, ...]] = {
    "fr": (
        "Hé Benoît",
        "Hé Bernard",
        "Hé Betty",
        "Hé Bébé",
        "Hé Bruno",
        "Hé Penny",
        "Hé Lenny",
        "Hé Jimmy",
        "Hé Mimi",
        "Hé Nini",
        "Hé Denis",
        "Hé Manu",
        "Eh bien",
        "Eh bien merci",
        "Hé bien",
        "Hé Nina",
        "Hé Marie",
        "Hé Benji",
        "Hé Boni",
        "Hé Bambi",
        "Hé Bobby",
        "Hé Ben",
        "Hé Bénin",
        "Hé Henri",
        "Hé Sonia",
        "Oh bé non",
    ),
    "en": (
        "Hey Bernie",
        "Hey Betty",
        "Hey Penny",
        "Hey Jenny",
        "Hey Lenny",
        "Hey Danny",
        "Hey Bonnie",
        "Hey Bobby",
        "Hey Billy",
        "Hey Brandy",
        "Hey Benson",
        "Hey Bennett",
        "Hey buddy",
        "Hey baby",
        "Hey Ben",
        "Hey Annie",
        "Hey Sunny",
        "Hey Mickey",
        "Hey Bruno",
        "Hey there",
        "Hey you",
    ),
}
NEAR_MISSES_TEST: dict[Lang, tuple[str, ...]] = {
    "fr": (
        "Hé Bernadette",
        "Hé Bénédicte",
        "Hé Bertrand",
        "Hé Boris",
        "Hé Pauline",
        "Hé Mélanie",
        "Hé Lucie",
        "Eh bien alors",
        "Hé Bébert",
        "Hé Fanny",
        "Hé Jenni",
        "Hé Bonnie",
    ),
    "en": (
        "Hey Barney",
        "Hey Penelope",
        "Hey Teddy",
        "Hey Benedict",
        "Hey Bonita",
        "Hey Kenny",
        "Hey Johnny",
        "Hey Bernice",
        "Hey Jenna",
        "Hey Benji",
        "Hey Gordon",
        "Hey Betsy",
    ),
}

QUESTIONS: dict[Lang, tuple[str, ...]] = {
    "fr": (
        "Quel est mon prochain rendez-vous ?",
        "Quelle heure est-il ?",
        "Quel temps fait-il demain ?",
        "Est-ce que j'ai des mails importants ?",
        "Lis-moi mes messages non lus.",
        "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
        "Est-ce qu'on m'a mentionné dans le chat ?",
        "Résume le dernier mail de Claire.",
        "Combien de réunions j'ai cette semaine ?",
        "Peux-tu me dire ce qui est prévu demain matin ?",
        "Où en est le budget ?",
        "Qui m'a écrit ce matin ?",
        "Est-ce que Paul a répondu ?",
        "Quelle est la date de la démo ?",
        "Dis-moi ce que j'ai manqué.",
        "Est-ce que la salle est libre à quinze heures ?",
    ),
    "en": (
        "What is my next meeting?",
        "What time is it?",
        "What is the weather like tomorrow?",
        "Do I have any important emails?",
        "Read me my unread messages.",
        "What is on my calendar today?",
        "Was I mentioned in the chat?",
        "Summarize Claire's last email.",
        "How many meetings do I have this week?",
        "What is planned for tomorrow morning?",
        "Where are we on the budget?",
        "Who wrote to me this morning?",
        "Did Paul answer?",
        "When is the demo?",
        "Tell me what I missed.",
        "Is the room free at three in the afternoon?",
    ),
}

# Beni's name inside sentences, never preceded by "Hé" or "Hey": training negatives, so that Beni's
# own voices, which say its name in their answers, do not wake it. They are worded differently from
# the answers of OWN_ANSWERS, which the measurement keeps for itself.
BENI_NAME_SENTENCES: dict[Lang, tuple[str, ...]] = {
    "fr": (
        "Votre assistant s'appelle Beni.",
        "Bienvenue chez Beni.",
        "Beni ne peut pas encore envoyer de mail.",
        "Tout est prêt, Beni vous écoute.",
        "Le robot Beni est connecté.",
        "Beni, c'est le nom de votre assistant.",
        "Selon Beni, il fera beau demain.",
        "Beni est en ligne.",
        "Beni a trouvé trois messages non lus.",
        "Voici le résumé préparé par Beni.",
        "Beni vous prévient : la réunion commence.",
        "L'équipe a appelé son assistant Beni.",
        "Beni sait lire votre agenda.",
        "Dites bonjour à Beni.",
        "Beni se souvient de votre dernière question.",
        "Rien de nouveau pour Beni aujourd'hui.",
        "Au revoir de la part de Beni.",
        "Beni a terminé sa recherche.",
        "Le prénom Beni vient du Japon.",
        "Beni attend votre prochaine demande.",
        "Ce matin, Beni a lu vos mails.",
        "Beni vous conseille de prendre un parapluie.",
        "Nous avons nommé le robot Beni.",
        "Beni connaît votre emploi du temps.",
        "Et voilà, Beni a fini.",
        "Beni est prêt pour la démonstration.",
        "Avec Beni, tout est plus simple.",
        "Beni, le robot de l'équipe, est arrivé.",
        "Le nom de l'assistant est Beni.",
        "Beni répond toujours en trois phrases.",
    ),
    "en": (
        "Your assistant is called Beni.",
        "Welcome to Beni.",
        "Beni cannot send mail yet.",
        "Everything is ready, Beni is listening.",
        "The robot Beni is connected.",
        "Beni is the name of your assistant.",
        "According to Beni, tomorrow will be sunny.",
        "Beni is online.",
        "Beni found three unread messages.",
        "Here is the summary Beni prepared.",
        "Beni reminds you that the meeting starts.",
        "The team named its assistant Beni.",
        "Beni can read your calendar.",
        "Say hello to Beni.",
        "Beni remembers your last question.",
        "Nothing new for Beni today.",
        "Goodbye from Beni.",
        "Beni has finished the search.",
        "Beni is waiting for your next request.",
        "This morning Beni read your mail.",
        "Beni suggests you take an umbrella.",
        "We named the robot Beni.",
        "Beni knows your schedule.",
        "With Beni, everything is simpler.",
    ),
}

# Beni's own typical answers, each with whether it says Beni's name. Held out: never trained on.
OWN_ANSWERS: dict[Lang, tuple[tuple[str, bool], ...]] = {
    "fr": (
        ("Je suis Beni, votre assistant vocal.", True),
        ("Bonjour, je m'appelle Beni. Que puis-je faire pour vous ?", True),
        ("Moi, c'est Beni, l'assistant vocal de Twake.", True),
        ("Beni à votre service.", True),
        ("Ici Beni : vous avez trois mails non lus.", True),
        ("Beni peut consulter votre agenda, vos mails et vos messages du chat.", True),
        ("Je m'appelle Beni et je n'ai pas encore cette fonction.", True),
        ("Oui, c'est bien Beni qui vous répond.", True),
        ("Merci, Beni vous souhaite une excellente journée.", True),
        ("Je suis Beni. Je ne sais pas, mais je peux vérifier votre agenda.", True),
        (
            "Vous avez quatre rendez-vous aujourd'hui ; le prochain est le point équipe, "
            "à quatorze heures.",
            False,
        ),
        (
            "Le plus récent vient de Claire Martin, sur le budget ; vous avez cent mails non lus.",
            False,
        ),
        (
            "On vous a mentionné trois fois ; la dernière fois, c'est Paul, dans le salon "
            "Produit, à propos de la démo.",
            False,
        ),
        (
            "Vous avez douze messages non lus ; le dernier vient de Sophie, dans le salon Support.",
            False,
        ),
        ("Il est quatorze heures trente.", False),
        ("Il n'y a aucun rendez-vous demain matin.", False),
        ("Je ne peux pas encore envoyer de mail, désolé.", False),
        ("Eh bien, vous avez deux réunions cet après-midi.", False),
        ("Demain, vous avez un rendez-vous à neuf heures avec l'équipe produit.", False),
        ("Je ne sais pas, je préfère ne pas inventer.", False),
        ("Voilà, c'est fait.", False),
        ("Vous avez reçu un mail de Marc, à propos du contrat.", False),
        ("Hé oui, la réunion commence dans dix minutes.", False),
        ("Bien sûr, le prochain événement est le déjeuner d'équipe, à midi.", False),
    ),
    "en": (
        ("I am Beni, your voice assistant.", True),
        ("Hello, my name is Beni. How can I help you?", True),
        ("This is Beni, the Twake voice assistant.", True),
        ("Beni at your service.", True),
        ("Beni here: you have three unread emails.", True),
        ("Beni can read your calendar, your mail and your chat messages.", True),
        ("I'm Beni, and I can't do that yet.", True),
        ("Yes, it is Beni answering you.", True),
        (
            "You have four meetings today; the next one is the team meeting, at two in the "
            "afternoon.",
            False,
        ),
        (
            "The latest is from Claire Martin, about the budget; you have a hundred unread emails.",
            False,
        ),
        (
            "You were mentioned three times; the last time was Paul, in the Product room, "
            "about the demo.",
            False,
        ),
        ("You have twelve unread messages; the latest is from Sophie, in the Support room.", False),
        ("It is two thirty in the afternoon.", False),
        ("You have nothing on your calendar tomorrow morning.", False),
        ("I cannot send emails yet, sorry.", False),
        ("Hey, your meeting starts in ten minutes.", False),
        ("Well, you have two meetings this afternoon.", False),
        ("Tomorrow you have a nine o'clock meeting with the product team.", False),
        ("I do not know, and I would rather not make something up.", False),
        ("Done.", False),
        ("You received an email from Marc about the contract.", False),
        ("Sure, the next event is the team lunch, at noon.", False),
    ),
}

_NOT_ORDINARY = re.compile(r"\b(beni|béni|hé|hey|eh bien)\b", re.IGNORECASE)
SENTENCE_LENGTH = (25, 190)
# FLEURS tsv: the third column is the transcript as written, with its case and punctuation.
_TRANSCRIPT_COLUMN = 2


def load_sentences(tsv: Path, seed: int) -> list[str]:
    """The ordinary sentences of a FLEURS transcript file, without doubles, in a seeded order.

    A sentence is ordinary when it holds neither the wake word, nor "hé", "hey" or "eh bien", which
    the near misses use, and when it is neither too short nor too long to read in one breath.
    """
    seen: dict[str, None] = {}
    with tsv.open(encoding="utf-8", newline="") as handle:
        for row in csv.reader(handle, delimiter="\t"):
            if len(row) <= _TRANSCRIPT_COLUMN:
                continue
            text = row[_TRANSCRIPT_COLUMN].strip()
            low, high = SENTENCE_LENGTH
            if low <= len(text) <= high and not _NOT_ORDINARY.search(text):
                seen.setdefault(text, None)
    sentences = list(seen)
    random.Random(seed).shuffle(sentences)
    return sentences
